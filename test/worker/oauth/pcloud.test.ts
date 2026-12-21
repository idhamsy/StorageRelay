// pCloud's region rule and code exchange (src/oauth/pcloud.ts; pCloud plan R1, R2, Task 2), against
// a private fake token endpoint (test/fakes/fake-oauth.ts) on an injected fetch, and against
// crafted answers for the rows the fake does not make.
import { beforeEach, describe, expect, it } from "vitest";
import { createFakeOAuth, type FakeOAuth } from "../../fakes/fake-oauth.js";
import { fetchOf, oauthControl } from "../../fakes/oauth-helpers.js";
import { PCLOUD_API_ORIGIN, exchangePcloudCode, pcloudRegionOf, type PcloudRegion } from "../../../src/oauth/pcloud.js";
import { TOKEN_RESPONSE_LIMIT } from "../../../src/oauth/tokens.js";
import { Fatal, RateLimited, Transient, type ProviderError } from "../../../src/providers/types.js";

/** An error class, for a table of rows (the constructors' parameters differ). */
type ErrorClass = new (...args: never[]) => ProviderError;

const CLIENT = { clientId: "pc-client-id-7", clientSecret: "pc-client-secret-K2" };
const HOSTS: Record<PcloudRegion, string> = { us: "api.pcloud.com", eu: "eapi.pcloud.com" };

let fake: FakeOAuth;
let ctl: ReturnType<typeof oauthControl>;

beforeEach(() => {
  fake = createFakeOAuth();
  ctl = oauthControl(fake);
});

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

/** Every text an error and its causes could show: messages, String(), own enumerable fields. */
function textOf(e: unknown): string {
  const parts: string[] = [];
  let cur: unknown = e;
  while (cur instanceof Error) {
    parts.push(String(cur), cur.message, JSON.stringify(cur));
    cur = cur.cause;
  }
  return parts.join("\n");
}

function expectNoSecret(e: unknown, secrets: string[]): void {
  const text = textOf(e);
  expect(text).not.toBe("");
  for (const s of secrets) expect(text).not.toContain(s);
}

interface Seen {
  url: string;
  method: string;
  cache: string | undefined;
  redirect: string | undefined;
  headers: Headers;
  body: string;
}

/** A fetch that records what the module handed it (the init as given: `cache` stays undefined when unset), then asks `inner`. */
function watching(inner: typeof fetch): { fetch: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const f = ((input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({
      url: input instanceof Request ? input.url : String(input),
      method: init?.method ?? (input instanceof Request ? input.method : "GET"),
      cache: init?.cache ?? undefined,
      redirect: init?.redirect,
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
    });
    return inner(input, init);
  }) as typeof fetch;
  return { fetch: f, seen };
}

/** A fetch that answers every request with `body` (HTTP `status`, `headers`). */
const answering = (body: string | null, status = 200, headers: Record<string, string> = {}) =>
  (async () => new Response(body, { status, headers: { "content-type": "application/json", ...headers } })) as unknown as typeof fetch;

/** A pCloud token answer as Gate 0 printed it, with `id` written verbatim after `"userid": `. */
const answerWith = (id: string, extra = "") =>
  `{\n\t"result": 0,\n\t"userid": ${id},\n\t"locationid": 1,\n\t"token_type": "bearer",\n\t"access_token": "tok-1"${extra}\n}`;

describe("pcloudRegionOf (R1)", () => {
  it("both absent → us; each one present must name a region; the two must agree; nothing else", () => {
    const rows: [string | undefined, string | undefined, PcloudRegion | null][] = [
      [undefined, undefined, "us"],
      ["api.pcloud.com", "1", "us"],
      ["eapi.pcloud.com", "2", "eu"],
      ["api.pcloud.com", undefined, "us"],
      ["eapi.pcloud.com", undefined, "eu"],
      [undefined, "1", "us"],
      [undefined, "2", "eu"],
      // A host and an id that disagree.
      ["api.pcloud.com", "2", null],
      ["eapi.pcloud.com", "1", null],
      // Exact and lower case; no other host, no port, no suffix, no trailing dot.
      ["API.PCLOUD.COM", undefined, null],
      ["API.PCLOUD.COM", "1", null],
      ["api.pcloud.com.evil.example", undefined, null],
      ["api.pcloud.com.evil.example", "1", null],
      ["eapi.pcloud.com:8443", "2", null],
      ["evil.example", undefined, null],
      ["api.pcloud.com.", undefined, null],
      ["my.pcloud.com", undefined, null],
      ["", undefined, null],
      [" api.pcloud.com", "1", null],
      // Exact digits only.
      [undefined, "3", null],
      [undefined, "01", null],
      [undefined, "0", null],
      [undefined, "1.0", null],
      [undefined, "+1", null],
      [undefined, " 1", null],
      [undefined, "", null],
      ["api.pcloud.com", "3", null],
      ["eapi.pcloud.com", "02", null],
      ["evil.example", "1", null],
    ];
    for (const [hostname, locationid, want] of rows) {
      expect(pcloudRegionOf(hostname, locationid), `${JSON.stringify(hostname)} ${JSON.stringify(locationid)}`).toBe(want);
    }
  });

  it("the two origins are constants, and nothing of the prototype is a region", () => {
    expect(PCLOUD_API_ORIGIN).toEqual({ us: "https://api.pcloud.com", eu: "https://eapi.pcloud.com" });
    expect(Object.isFrozen(PCLOUD_API_ORIGIN)).toBe(true);
    for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(pcloudRegionOf(name, undefined), name).toBeNull();
      expect(pcloudRegionOf(undefined, name), name).toBeNull();
    }
  });
});

describe("exchangePcloudCode (R2)", () => {
  it("POSTs exactly client_id, client_secret and code as a form to the region's host only, with no cache mode; the answer gives the token and the exact userid", async () => {
    for (const region of ["us", "eu"] as const) {
      const code = `code-${region}-${crypto.randomUUID()}`;
      await ctl.pcloudCode({ code, clientId: CLIENT.clientId, clientSecret: CLIENT.clientSecret, region, userid: "98765432109876543210" });
      const w = watching(fetchOf(fake));
      const got = await exchangePcloudCode(CLIENT, region, code, { fetch: w.fetch });

      expect(got.userId).toBe("98765432109876543210");
      expect(got.accessToken).toMatch(/^pc-\d+-[0-9a-f]{32}$/);
      expect(w.seen).toHaveLength(1);
      const req = w.seen[0]!;
      const url = new URL(req.url);
      expect(url.hostname).toBe(HOSTS[region]);
      expect(`${url.origin}${url.pathname}`).toBe(`${PCLOUD_API_ORIGIN[region]}/oauth2_token`);
      expect(url.search).toBe("");
      expect(req.method).toBe("POST");
      // A POST passes uncachedFetch unchanged: no cache mode (tokens.test.ts makes the same assertion for the other types).
      expect(req.cache).toBeUndefined();
      expect(req.redirect).toBe("manual");
      expect(req.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
      expect(req.headers.get("authorization")).toBeNull();
      const form = new URLSearchParams(req.body);
      expect([...form.keys()].sort()).toEqual(["client_id", "client_secret", "code"]);
      expect(form.get("client_id")).toBe(CLIENT.clientId);
      expect(form.get("client_secret")).toBe(CLIENT.clientSecret);
      expect(form.get("code")).toBe(code);
      // The secret and the code are in the body, never in the URL.
      expect(req.url).not.toContain(CLIENT.clientSecret);
      expect(req.url).not.toContain(code);
    }
    const dump = await ctl.dump();
    expect(dump.pcloud.tokens.map((t) => t.region)).toEqual(["us", "eu"]);
    expect(dump.pcloud.requests).toBe(2);
  });

  it("a code of one region sent to the other is refused (2074), and only that region's host was asked", async () => {
    await ctl.pcloudCode({ code: "eu-code", clientId: CLIENT.clientId, clientSecret: CLIENT.clientSecret, region: "eu" });
    const w = watching(fetchOf(fake));
    const e = await caught(exchangePcloudCode(CLIENT, "us", "eu-code", { fetch: w.fetch }));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("r2074");
    expect(w.seen.map((s) => new URL(s.url).hostname)).toEqual(["api.pcloud.com"]);
  });

  it("a 20-digit userid is kept exactly, whatever JavaScript numbers can hold", async () => {
    for (const userid of ["18446744073709551617", "99999999999999999999", "9007199254740993", "1"]) {
      const code = `code-${crypto.randomUUID()}`;
      await ctl.pcloudCode({ code, clientId: CLIENT.clientId, clientSecret: CLIENT.clientSecret, region: "us", userid });
      expect((await exchangePcloudCode(CLIENT, "us", code, { fetch: fetchOf(fake) })).userId, userid).toBe(userid);
    }
    // The fake's default userid has 20 digits.
    const code = `code-${crypto.randomUUID()}`;
    await ctl.pcloudCode({ code, clientId: CLIENT.clientId, clientSecret: CLIENT.clientSecret, region: "eu" });
    expect((await exchangePcloudCode(CLIENT, "eu", code, { fetch: fetchOf(fake) })).userId).toMatch(/^[1-9][0-9]{19}$/);
  });

  it("uid is read only when userid is absent: the docs' shape connects, neither key is Fatal, a bad userid is not saved by a uid", async () => {
    const code = `code-${crypto.randomUUID()}`;
    await ctl.pcloudCode({ code, clientId: CLIENT.clientId, clientSecret: CLIENT.clientSecret, region: "us", userid: "12345678901234567890", idKey: "uid" });
    expect((await exchangePcloudCode(CLIENT, "us", code, { fetch: fetchOf(fake) })).userId).toBe("12345678901234567890");

    const neither = `{\n\t"result": 0,\n\t"locationid": 1,\n\t"token_type": "bearer",\n\t"access_token": "tok-1"\n}`;
    const e = await caught(exchangePcloudCode(CLIENT, "us", "c", { fetch: answering(neither) }));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).message).toBe("pcloud token request failed: the response is not a token response");
    expectNoSecret(e, ["tok-1", CLIENT.clientSecret]);

    // Both keys: userid wins, so a bad userid is Fatal even beside a good uid.
    const both = answerWith("0", `,\n\t"uid": 42`);
    expect(await caught(exchangePcloudCode(CLIENT, "us", "c", { fetch: answering(both) }))).toBeInstanceOf(Fatal);
    const bothGood = answerWith("12345678901234567890", `,\n\t"uid": 42`);
    expect((await exchangePcloudCode(CLIENT, "us", "c", { fetch: answering(bothGood) })).userId).toBe("12345678901234567890");
  });

  it("the userid must be a positive whole number; text that looks like the key inside a string value fools nothing", async () => {
    for (const id of ["0", "-5", "1.5", "1e3", "12.0", '"abc"', '""', '"01"', "null", "true", "[1]", "{}"]) {
      const e = await caught(exchangePcloudCode(CLIENT, "us", "c", { fetch: answering(answerWith(id)) }));
      expect(e, id).toBeInstanceOf(Fatal);
      expect((e as Fatal).message, id).toBe("pcloud token request failed: the response is not a token response");
    }
    // A userid already sent as digits in a string is the same id.
    expect((await exchangePcloudCode(CLIENT, "us", "c", { fetch: answering(answerWith('"12345678901234567890"')) })).userId).toBe(
      "12345678901234567890",
    );
    const q = String.fromCodePoint(0x22);
    const bs = String.fromCodePoint(0x5c);
    // A string value holding `"userid": 1` (its quotes escaped), and a key ending in `userid`.
    const hostile = [
      "{",
      `"note": "x${bs}${q}userid${bs}${q}: 1, ${bs}${q}uid${bs}${q}: 2",`,
      `"a${bs}${q}userid": 7,`,
      '"result": 0, "userid": 12345678901234567891, "token_type": "Bearer", "access_token": "tok-2"',
      "}",
    ].join("");
    const got = await exchangePcloudCode(CLIENT, "us", "c", { fetch: answering(hostile) });
    expect(got).toEqual({ accessToken: "tok-2", userId: "12345678901234567891" });
    // A key written with an escape is not read as the id: the number stays a number, refused.
    const escapedKey = `{"result": 0, "user${bs}u0069d": 12345678901234567890, "token_type": "bearer", "access_token": "tok-3"}`;
    expect(await caught(exchangePcloudCode(CLIENT, "us", "c", { fetch: answering(escapedKey) }))).toBeInstanceOf(Fatal);
  });

  it("result 0 needs a non-empty access_token and token_type bearer in any case", async () => {
    const base = { result: 0, userid: 5, locationid: 1 };
    expect((await exchangePcloudCode(CLIENT, "us", "c", { fetch: answering(JSON.stringify({ ...base, token_type: "BeArEr", access_token: "t" })) })).accessToken).toBe("t");
    for (const bad of [
      { ...base, token_type: "bearer" },
      { ...base, token_type: "bearer", access_token: "" },
      { ...base, token_type: "bearer", access_token: 7 },
      { ...base, access_token: "t" },
      { ...base, token_type: "mac", access_token: "t" },
      { ...base, token_type: 1, access_token: "t" },
      { userid: 5, token_type: "bearer", access_token: "t" },
      { result: "0", userid: 5, token_type: "bearer", access_token: "t" },
      { result: 0.5, userid: 5, token_type: "bearer", access_token: "t" },
    ]) {
      const e = await caught(exchangePcloudCode(CLIENT, "us", "c", { fetch: answering(JSON.stringify(bad)) }));
      expect(e, JSON.stringify(bad)).toBeInstanceOf(Fatal);
      expect((e as Fatal).message).toBe("pcloud token request failed: the response is not a token response");
    }
    for (const body of ["<html>login</html>", "", "[]", "null", "0", '"x"', "{"]) {
      expect(await caught(exchangePcloudCode(CLIENT, "us", "c", { fetch: answering(body) })), body).toBeInstanceOf(Fatal);
    }
  });

  it("a wrong secret is Fatal r2093 with HTTP 200; a used code is Fatal r2074 with HTTP 200 (Gate 0 steps 1x and 1u); neither holds a secret or a code", async () => {
    const code = `code-${crypto.randomUUID()}`;
    await ctl.pcloudCode({ code, clientId: CLIENT.clientId, clientSecret: CLIENT.clientSecret, region: "us" });
    const wrong = { ...CLIENT, clientSecret: "not-the-secret-91" };
    const e1 = await caught(exchangePcloudCode(wrong, "us", code, { fetch: fetchOf(fake) }));
    expect(e1).toBeInstanceOf(Fatal);
    expect(e1).not.toBeInstanceOf(Transient);
    expect((e1 as Fatal).code).toBe("r2093");
    expect((e1 as Fatal).status).toBe(200);
    expect((e1 as Fatal).message).toBe("pcloud token request failed: HTTP 200 (r2093)");
    expectNoSecret(e1, [code, wrong.clientSecret, CLIENT.clientSecret, "Invalid"]);

    // The secret was checked first, so the code still works; then it is used.
    const token = await exchangePcloudCode(CLIENT, "us", code, { fetch: fetchOf(fake) });
    const e2 = await caught(exchangePcloudCode(CLIENT, "us", code, { fetch: fetchOf(fake) }));
    expect(e2).toBeInstanceOf(Fatal);
    expect((e2 as Fatal).code).toBe("r2074");
    expect((e2 as Fatal).status).toBe(200);
    expect((e2 as Fatal).message).toBe("pcloud token request failed: HTTP 200 (r2074)");
    expectNoSecret(e2, [code, CLIENT.clientSecret, token.accessToken, "Expired"]);
    // A code never issued takes the same refusal.
    expect(((await caught(exchangePcloudCode(CLIENT, "us", "never-issued", { fetch: fetchOf(fake) }))) as Fatal).code).toBe("r2074");
  });

  it("result 4000-4999 → RateLimited, 5000-5999 → Transient, any other non-zero → Fatal r<result> with the HTTP status; the error text is never read", async () => {
    const rows: [number, ErrorClass][] = [
      [4000, RateLimited],
      [4999, RateLimited],
      [5000, Transient],
      [5999, Transient],
      [1000, Fatal],
      [2000, Fatal],
      [2094, Fatal],
      [3999, Fatal],
      [6000, Fatal],
      [1, Fatal],
    ];
    for (const [result, kind] of rows) {
      const body = `{\n\t"result": ${result},\n\t"error": "secret-looking text Zq81"\n}`;
      const e = await caught(exchangePcloudCode(CLIENT, "eu", "c", { fetch: answering(body, 200, { "x-error": String(result) }) }));
      expect(e, String(result)).toBeInstanceOf(kind);
      if (kind === Fatal) {
        expect(e).not.toBeInstanceOf(Transient);
        expect(e).not.toBeInstanceOf(RateLimited);
      }
      expect((e as ProviderError).code).toBe(`r${result}`);
      expect((e as ProviderError).status).toBe(200);
      expect((e as ProviderError).message).toBe(`pcloud token request failed: HTTP 200 (r${result})`);
      expectNoSecret(e, ["Zq81", "secret-looking"]);
    }
  });

  it("HTTP 429 → RateLimited (Retry-After kept); 408 and 5xx → Transient; a 3xx or another 4xx → Fatal; the body of those is not read", async () => {
    // Through the fake's faults: 429 and 503.
    await ctl.fault({ method: "POST", pathPrefix: "/oauth2_token", status: 429, count: 1, retryAfter: 3 });
    const limited = await caught(exchangePcloudCode(CLIENT, "us", "c", { fetch: fetchOf(fake) }));
    expect(limited).toBeInstanceOf(RateLimited);
    expect((limited as RateLimited).retryAfterMs).toBe(3000);
    expect((limited as RateLimited).status).toBe(429);
    await ctl.fault({ method: "POST", pathPrefix: "/oauth2_token", status: 503, count: 1 });
    const busy = await caught(exchangePcloudCode(CLIENT, "eu", "c", { fetch: fetchOf(fake) }));
    expect(busy).toBeInstanceOf(Transient);
    expect((busy as Transient).message).toBe("pcloud token request failed: HTTP 503");

    for (const status of [408, 500, 502, 504, 509]) {
      const e = await caught(exchangePcloudCode(CLIENT, "us", "c", { fetch: answering('{"result": 0}', status) }));
      expect(e, String(status)).toBeInstanceOf(Transient);
      expect((e as Transient).status).toBe(status);
    }
    for (const status of [301, 302, 400, 401, 403, 404]) {
      const e = await caught(exchangePcloudCode(CLIENT, "us", "c", { fetch: answering(answerWith("5"), status, { location: "https://evil.example/" }) }));
      expect(e, String(status)).toBeInstanceOf(Fatal);
      expect(e).not.toBeInstanceOf(Transient);
      expect((e as Fatal).status).toBe(status);
      expect((e as Fatal).message).toBe(`pcloud token request failed: HTTP ${status}`);
    }
  });

  it("a network failure and a timeout are Transient without a cause; a body over the limit is Fatal", async () => {
    await ctl.fault({ method: "POST", pathPrefix: "/oauth2_token", status: 0, count: 1 });
    const down = await caught(exchangePcloudCode(CLIENT, "us", "c", { fetch: fetchOf(fake) }));
    expect(down).toBeInstanceOf(Transient);
    expect((down as Transient).message).toBe("pcloud token request failed: network error");
    expect((down as Transient).cause).toBeUndefined();

    const throwing = (() => {
      throw new TypeError(`fetch failed for ${CLIENT.clientSecret}`);
    }) as unknown as typeof fetch;
    const sync = await caught(exchangePcloudCode(CLIENT, "us", "c", { fetch: throwing }));
    expect(sync).toBeInstanceOf(Transient);
    expectNoSecret(sync, [CLIENT.clientSecret]);

    const never = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const stalled = await caught(exchangePcloudCode(CLIENT, "us", "c", { fetch: never, timeoutMs: 20 }));
    expect(stalled).toBeInstanceOf(Transient);
    expect((stalled as Transient).message).toBe("pcloud token request failed: timed out");

    // An answer whose body never ends: the same timeout.
    const endless = (async () =>
      new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    const slowBody = await caught(exchangePcloudCode(CLIENT, "us", "c", { fetch: endless, timeoutMs: 20 }));
    expect(slowBody).toBeInstanceOf(Transient);
    expect((slowBody as Transient).message).toBe("pcloud token request failed: timed out");

    const huge = answerWith("5", `,\n\t"pad": "${"x".repeat(TOKEN_RESPONSE_LIMIT + 10)}"`);
    const tooBig = await caught(exchangePcloudCode(CLIENT, "us", "c", { fetch: answering(huge) }));
    expect(tooBig).toBeInstanceOf(Fatal);
    expect((tooBig as Fatal).message).toBe("pcloud token request response is too large");
  });

  it("a region that is not one of the two is Fatal before any request", async () => {
    const w = watching(fetchOf(fake));
    for (const region of ["ca", "", "constructor", "__proto__", "US", "api.pcloud.com"]) {
      const e = await caught(exchangePcloudCode(CLIENT, region as PcloudRegion, "c", { fetch: w.fetch }));
      expect(e, region).toBeInstanceOf(Fatal);
      expect((e as Fatal).message).toBe("pcloud: the region is not valid");
    }
    expect(w.seen).toHaveLength(0);
  });
});
