import { env, exports } from "cloudflare:workers";
import { deriveSubkeys, toBase64 } from "@storagerelay/crypto";
import { describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/env.js";
import { app } from "../../src/index.js";
import { VERSION } from "../../src/version.js";
import { IDENTITY_AUD, IDENTITY_FIELDS, signedInContext } from "./access-context.js";
import { accessToken, authedRequest } from "./access-token.js";

function envWith(overrides: Partial<Record<keyof Env, string | undefined>>): Env {
  const out: Record<string, unknown> = { ...env };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete out[k];
    else out[k] = v;
  }
  return out as unknown as Env;
}

describe("GET /api/settings", () => {
  it("returns the master key fingerprint, Access status, version, format version and chunk size", async () => {
    const res = await exports.default.fetch(await authedRequest("https://app.example.com/api/settings"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { fingerprint } = await deriveSubkeys(Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff));
    expect(await res.json()).toEqual({
      fingerprint,
      accessConfigured: true,
      version: VERSION,
      formatVersion: 1,
      chunkSize: 1048576,
      identity: { mode: "access", email: "alice@example.com", teamDomain: "access.fake.test" },
      allowedEmailSet: true,
    });
  });

  it("the body holds no address other than the visitor's own (identity.email)", async () => {
    const res = await exports.default.fetch(await authedRequest("https://app.example.com/api/settings"));
    expect(res.status).toBe(200);
    const body = await res.json<Record<string, unknown>>();
    expect(body.identity).toMatchObject({ mode: "access", email: "alice@example.com" });
    delete body.identity;
    const rest = JSON.stringify(body);
    expect(rest).not.toContain("@");
    expect(rest).not.toContain(env.ALLOWED_EMAILS!);
  });

  it("a value with two addresses: /api/settings is 503 setup_required, and names no address", async () => {
    const res = await app.fetch(
      await authedRequest("https://app.example.com/api/settings"),
      envWith({ ALLOWED_EMAILS: "alice@example.com, bob@example.com" }),
    );
    expect(res.status).toBe(503);
    const body = await res.text();
    expect(JSON.parse(body)).toEqual({ error: { code: "setup_required", message: expect.any(String) } });
    expect(body).not.toContain("@");
  });

  it("shows the verified Access email and the team domain, never the token", async () => {
    // The test user in another spelling: identity is the token's email as written, not normalised.
    const token = await accessToken({ email: "Alice@Example.COM" });
    const res = await exports.default.fetch(
      new Request("https://app.example.com/api/settings", { headers: { "Cf-Access-Jwt-Assertion": token } }),
    );
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(JSON.parse(body).identity).toEqual({ mode: "access", email: "Alice@Example.COM", teamDomain: "access.fake.test" });
    expect(body).not.toContain(token);
    expect(body).not.toContain(token.split(".")[2]!);
    expect(body).not.toContain(env.ACCESS_AUD!);
  });

  it("the identity comes from the verified token only: forged identity headers and cookies are ignored", async () => {
    const token = await accessToken();
    const res = await exports.default.fetch(
      new Request("https://app.example.com/api/settings", {
        headers: {
          "Cf-Access-Jwt-Assertion": token,
          "Cf-Access-Authenticated-User-Email": "eve@evil.example",
          "X-Email": "eve@evil.example",
          "X-Team": "evil.cloudflareaccess.com",
          "X-Forwarded-Email": "eve@evil.example",
          Cookie: "CF_Authorization=not-a-token; email=eve@evil.example",
        },
      }),
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text).identity).toEqual({ mode: "access", email: "alice@example.com", teamDomain: "access.fake.test" });
    expect(text).not.toContain("eve@evil.example");
    expect(text).not.toContain("evil.cloudflareaccess.com");
  });

  it("forged identity headers without a valid token get no identity at all (401)", async () => {
    const res = await exports.default.fetch(
      new Request("https://app.example.com/api/settings", {
        headers: { "Cf-Access-Authenticated-User-Email": "eve@evil.example", "X-Email": "eve@evil.example" },
      }),
    );
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain("eve@evil.example");
  });

  it("the team domain is shown as the Worker uses it (trimmed, lowercase)", async () => {
    const res = await app.fetch(
      await authedRequest("https://app.example.com/api/settings"),
      envWith({ ACCESS_TEAM_DOMAIN: "  Access.Fake.Test " }),
    );
    expect(res.status).toBe(200);
    expect((await res.json<{ identity: unknown }>()).identity).toEqual({
      mode: "access",
      email: "alice@example.com",
      teamDomain: "access.fake.test",
    });
  });

  it("in platform mode the identity has no team domain, accessConfigured is false, and no other identity field shows", async () => {
    const res = await app.fetch(
      new Request("https://app.example.com/api/settings"),
      envWith({ ACCESS_TEAM_DOMAIN: undefined, ACCESS_AUD: undefined }),
      signedInContext("Alice@Example.COM").ctx,
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({
      accessConfigured: false,
      identity: { mode: "access", email: "Alice@Example.COM", teamDomain: null },
      allowedEmailSet: true,
    });
    expect(Object.keys((JSON.parse(text) as { identity: object }).identity).sort()).toEqual(["email", "mode", "teamDomain"]);
    for (const value of [IDENTITY_AUD, IDENTITY_FIELDS.account_id, IDENTITY_FIELDS.user_uuid, IDENTITY_FIELDS.idp.id, IDENTITY_FIELDS.ip]) {
      expect(text).not.toContain(value);
    }
  });

  it("never contains MASTER_KEY or APP_SECRET", async () => {
    const res = await exports.default.fetch(await authedRequest("https://app.example.com/api/settings"));
    const body = await res.text();
    expect(env.MASTER_KEY.length).toBeGreaterThan(0);
    expect(env.APP_SECRET.length).toBeGreaterThan(0);
    expect(body).not.toContain(env.MASTER_KEY);
    expect(body).not.toContain(env.APP_SECRET);
    expect(body).not.toMatch(/MASTER_KEY|APP_SECRET/);
  });

  it("requires Cloudflare Access", async () => {
    const res = await exports.default.fetch(new Request("https://app.example.com/api/settings"));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: "access_denied", message: expect.any(String) } });
  });

  it("a malformed APP_SECRET → 503 setup_required without echoing it", async () => {
    const badSecret = toBase64(new Uint8Array(31).fill(0x07));
    const res = await app.fetch(
      await authedRequest("https://app.example.com/api/settings"),
      envWith({ APP_SECRET: badSecret }),
    );
    expect(res.status).toBe(503);
    const body = await res.text();
    expect(body).not.toContain(badSecret);
    expect(JSON.parse(body)).toEqual({
      error: { code: "setup_required", message: "APP_SECRET must be base64 of 32 bytes" },
    });
  });

  it("accessConfigured is false when only the dev bypass lets the request in", async () => {
    const req = new Request("http://localhost:8787/api/settings", { headers: { "cf-connecting-ip": "127.0.0.1" } });
    // The bypass logs a one-time warning; keep it out of the test output.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let res: Response;
    try {
      res = await app.fetch(
        req,
        envWith({ DEV_BYPASS_ACCESS: "true", ACCESS_TEAM_DOMAIN: undefined, ACCESS_AUD: undefined, ALLOWED_EMAILS: undefined }),
      );
    } finally {
      warn.mockRestore();
    }
    expect(res.status).toBe(200);
    const body = await res.json<Record<string, unknown>>();
    expect(body).toMatchObject({ accessConfigured: false, identity: { mode: "dev" }, allowedEmailSet: false });
    // The bypass has no verified identity: no email (not even the internal actor), no domain.
    expect(body.identity).toEqual({ mode: "dev" });
  });

  it("the dev bypass reports development mode even when Access is configured", async () => {
    const req = new Request("http://localhost:8787/api/settings", { headers: { "cf-connecting-ip": "127.0.0.1" } });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let res: Response;
    try {
      res = await app.fetch(req, envWith({ DEV_BYPASS_ACCESS: "true" }));
    } finally {
      warn.mockRestore();
    }
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ accessConfigured: true, identity: { mode: "dev" }, allowedEmailSet: true });
    expect(text).not.toContain("dev@localhost");
    expect(text).not.toContain("access.fake.test");
  });
});
