// Token exchange, refresh and the refreshing token source (src/oauth/tokens.ts), against a
// private fake token endpoint (test/fakes/fake-oauth.ts) on an injected fetch and a shared
// test clock, with the in-memory store that mirrors the D1 store's rules (I9).
import { beforeEach, describe, expect, it } from "vitest";
import { createFakeOAuth, type FakeOAuth } from "../../fakes/fake-oauth.js";
import { fetchOf, memoryTokenStore, oauthControl, recordingFetch } from "../../fakes/oauth-helpers.js";
import { challengeOf, randomToken } from "../../../src/oauth/pkce.js";
import { DROPBOX_SCOPE, GOOGLE_SCOPE, redirectUri, tokenEndpoint, type OAuthClient } from "../../../src/oauth/providers.js";
import {
  MAX_LIFETIME_SECONDS,
  MAX_REFRESH_LIFETIME_SECONDS,
  REFRESH_SKEW_MS,
  TOKEN_TIMEOUT_MS,
  accessTokens,
  exchangeCode,
  refreshTokens,
  staticTokens,
  tokenOrigin,
  type StoredTokens,
} from "../../../src/oauth/tokens.js";
import {
  AuthExpired,
  Fatal,
  RateLimited,
  Transient,
  isConnectFatal,
} from "../../../src/providers/types.js";

const ORIGIN = "https://sync.example.com";
const GOOGLE: OAuthClient = { provider: "gdrive", clientId: "g-client-id", clientSecret: "g-secret-Zq81" };
const MICROSOFT: OAuthClient = {
  provider: "onedrive",
  clientId: "m-client-id",
  clientSecret: "m-secret-Pw77",
  tenant: "consumers",
};
const GRAPH_SCOPE = "https://graph.microsoft.com/Files.ReadWrite https://graph.microsoft.com/User.Read";
const HOUR = 3600 * 1000;

let clock: number;
let fake: FakeOAuth;
let ctl: ReturnType<typeof oauthControl>;
const now = () => clock;

beforeEach(() => {
  clock = 1_800_000_000_000;
  fake = createFakeOAuth({ now });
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

function expectNoSecret(e: unknown, secrets: (string | null | undefined)[]): void {
  const text = textOf(e);
  expect(text).not.toBe("");
  for (const s of secrets) if (s) expect(text).not.toContain(s);
}

/** The scope the fake registers for a provider when a test names none (what each one answers). */
const DEFAULT_GRANTED: Record<OAuthClient["provider"], string> = {
  gdrive: GOOGLE_SCOPE,
  onedrive: GRAPH_SCOPE,
  dropbox: DROPBOX_SCOPE,
  // Never used: a pCloud client never reaches `connect` (it has no scopes and its own exchange).
  pcloud: "",
};

/** Registers a code with the fake and redeems it: what a (re)connect stores. */
async function connect(client: OAuthClient, scope = DEFAULT_GRANTED[client.provider]) {
  const verifier = randomToken();
  const code = `code-${crypto.randomUUID()}`;
  const redirect = redirectUri(ORIGIN, client.provider);
  await ctl.code({
    code,
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    redirectUri: redirect,
    challenge: await challengeOf(verifier),
    scope,
  });
  const set = await exchangeCode(client, { code, verifier, redirectUri: redirect }, { fetch: fetchOf(fake), now });
  if (set.refreshToken === null) throw new Error("the fake issued no refresh token");
  return { ...set, refreshToken: set.refreshToken };
}

async function storedOf(set: { accessToken: string; refreshToken: string; expiresAt: number }, origin = set.refreshToken) {
  const stored: StoredTokens = {
    accessToken: set.accessToken,
    refreshToken: set.refreshToken,
    expiresAt: set.expiresAt,
    origin: await tokenOrigin(origin),
  };
  return stored;
}

const formOf = async (r: Request) => new URLSearchParams(await r.clone().text());

/** A token endpoint that issues `at-short-<n>` with `expires_in: lifetimeSec`; `count()` is how many it issued. */
function issuing(lifetimeSec: number): { fetch: typeof fetch; count: () => number } {
  let n = 0;
  const f = (async () => {
    n++;
    const body = { access_token: `at-short-${n}`, token_type: "Bearer", expires_in: lifetimeSec };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fetch: f, count: () => n };
}

describe("exchangeCode and refreshTokens", () => {
  it("exchangeCode sends the verifier and secret as a form and returns the tokens", async () => {
    for (const client of [GOOGLE, MICROSOFT]) {
      const verifier = randomToken();
      const code = `code-${crypto.randomUUID()}`;
      const redirect = redirectUri(ORIGIN, client.provider);
      await ctl.code({
        code,
        clientId: client.clientId,
        clientSecret: client.clientSecret,
        redirectUri: redirect,
        challenge: await challengeOf(verifier),
        scope: client === GOOGLE ? GOOGLE_SCOPE : GRAPH_SCOPE,
      });
      const rec = recordingFetch(fake);
      const set = await exchangeCode(client, { code, verifier, redirectUri: redirect }, { fetch: rec.fetch, now });

      expect(rec.requests).toHaveLength(1);
      const req = rec.requests[0]!;
      expect(req.method).toBe("POST");
      expect(req.url).toBe(tokenEndpoint(client));
      expect(req.redirect).toBe("manual");
      expect(req.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
      expect(req.headers.get("authorization")).toBeNull();
      const form = await formOf(req);
      expect(form.get("grant_type")).toBe("authorization_code");
      expect(form.get("code")).toBe(code);
      expect(form.get("code_verifier")).toBe(verifier);
      expect(form.get("redirect_uri")).toBe(redirect);
      expect(form.get("client_id")).toBe(client.clientId);
      expect(form.get("client_secret")).toBe(client.clientSecret);
      expect(form.get("scope")).toBe(client === GOOGLE ? null : "Files.ReadWrite offline_access");

      expect(set.accessToken).toMatch(/^at-\d+$/);
      expect(set.refreshToken).toMatch(/^rt-/);
      expect(set.expiresAt).toBe(clock + HOUR);
      expect(set.scope).toBe(client === GOOGLE ? GOOGLE_SCOPE : GRAPH_SCOPE);
      expect(fake.isLive(set.accessToken)).toBe(true);
    }
  });

  it("exchangeCode with a wrong verifier → Fatal; the error text holds no code, secret or token", async () => {
    const verifier = randomToken();
    const code = `code-${crypto.randomUUID()}`;
    const redirect = redirectUri(ORIGIN, "gdrive");
    await ctl.code({ code, clientId: GOOGLE.clientId, clientSecret: GOOGLE.clientSecret, redirectUri: redirect, challenge: await challengeOf(verifier) });
    const wrong = randomToken();
    const e = await caught(exchangeCode(GOOGLE, { code, verifier: wrong, redirectUri: redirect }, { fetch: fetchOf(fake), now }));
    expect(e).toBeInstanceOf(Fatal);
    expect(e).not.toBeInstanceOf(AuthExpired);
    expect((e as Fatal).status).toBe(400);
    expect((e as Fatal).code).toBe("invalid_grant");
    expect((e as Fatal).message).toBe("gdrive token request failed: HTTP 400 (invalid_grant)");
    expectNoSecret(e, [code, verifier, wrong, GOOGLE.clientSecret, redirect]);

    // The code was single use: the right verifier now fails too.
    const again = await caught(exchangeCode(GOOGLE, { code, verifier, redirectUri: redirect }, { fetch: fetchOf(fake), now }));
    expect(again).toBeInstanceOf(Fatal);
    expect((await ctl.dump()).grants).toHaveLength(0);

    // A wrong client secret: Fatal invalid_client, without the secret.
    const code2 = `code-${crypto.randomUUID()}`;
    await ctl.code({ code: code2, clientId: GOOGLE.clientId, clientSecret: GOOGLE.clientSecret, redirectUri: redirect, challenge: await challengeOf(verifier) });
    const bad = { ...GOOGLE, clientSecret: "not-the-secret-91" };
    const e2 = await caught(exchangeCode(bad, { code: code2, verifier, redirectUri: redirect }, { fetch: fetchOf(fake), now }));
    expect(e2).toBeInstanceOf(Fatal);
    expect((e2 as Fatal).code).toBe("invalid_client");
    expectNoSecret(e2, [code2, verifier, bad.clientSecret, GOOGLE.clientSecret]);
  });

  it("exchangeCode: a wrong redirect URI is refused; 429 → RateLimited; a network failure → Transient; a non-token body → Fatal", async () => {
    const verifier = randomToken();
    const code = `code-${crypto.randomUUID()}`;
    const redirect = redirectUri(ORIGIN, "gdrive");
    await ctl.code({ code, clientId: GOOGLE.clientId, clientSecret: GOOGLE.clientSecret, redirectUri: redirect, challenge: await challengeOf(verifier) });
    const other = redirectUri("https://other.example.com", "gdrive");
    const e = await caught(exchangeCode(GOOGLE, { code, verifier, redirectUri: other }, { fetch: fetchOf(fake), now }));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("redirect_uri_mismatch");

    await ctl.fault({ method: "POST", pathPrefix: "/token", status: 429, count: 1, retryAfter: 3 });
    const limited = await caught(exchangeCode(GOOGLE, { code, verifier, redirectUri: redirect }, { fetch: fetchOf(fake), now }));
    expect(limited).toBeInstanceOf(RateLimited);
    expect((limited as RateLimited).retryAfterMs).toBe(3000);

    await ctl.fault({ method: "POST", pathPrefix: "/token", status: 0, count: 1 });
    const down = await caught(exchangeCode(GOOGLE, { code, verifier, redirectUri: redirect }, { fetch: fetchOf(fake), now }));
    expect(down).toBeInstanceOf(Transient);
    expect((down as Transient).message).toBe("gdrive token request failed: network error");

    const html = (async () => new Response("<html>login</html>", { status: 200 })) as unknown as typeof fetch;
    const notToken = await caught(exchangeCode(GOOGLE, { code, verifier, redirectUri: redirect }, { fetch: html, now }));
    expect(notToken).toBeInstanceOf(Fatal);
    const redirected = (async () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } })) as unknown as typeof fetch;
    expect(await caught(exchangeCode(GOOGLE, { code, verifier, redirectUri: redirect }, { fetch: redirected, now }))).toBeInstanceOf(Fatal);
  });

  it("the token exchange and the refresh are POSTs sent with no cache mode: Cloudflare's cache never keeps a POST, and no-store would only add headers (review 2026-12-01, I1)", async () => {
    const asked: { method: string; cache: string | undefined }[] = [];
    const inner = fetchOf(fake);
    const watching = ((input: RequestInfo | URL, init?: RequestInit) => {
      asked.push({ method: init?.method ?? (input instanceof Request ? input.method : "GET"), cache: init?.cache ?? (input instanceof Request ? input.cache : undefined) });
      return inner(input, init);
    }) as typeof fetch;
    const verifier = randomToken();
    const code = `code-${crypto.randomUUID()}`;
    const redirect = redirectUri(ORIGIN, "gdrive");
    await ctl.code({ code, clientId: GOOGLE.clientId, clientSecret: GOOGLE.clientSecret, redirectUri: redirect, challenge: await challengeOf(verifier), scope: GOOGLE_SCOPE });
    const set = await exchangeCode(GOOGLE, { code, verifier, redirectUri: redirect }, { fetch: watching, now });
    await refreshTokens(GOOGLE, set.refreshToken!, { fetch: watching, now });
    expect(asked).toEqual([
      { method: "POST", cache: undefined },
      { method: "POST", cache: undefined },
    ]);
  });

  it("refreshTokens: invalid_grant and invalid_client are AuthExpired with fixed codes; the body is read bounded", async () => {
    const set = await connect(GOOGLE);
    const ok = await refreshTokens(GOOGLE, set.refreshToken, { fetch: fetchOf(fake), now });
    expect(ok.refreshToken).toBeNull(); // Google never rotates
    expect(ok.accessToken).not.toBe(set.accessToken);

    const badClient = await caught(refreshTokens({ ...GOOGLE, clientSecret: "wrong-9" }, set.refreshToken, { fetch: fetchOf(fake), now }));
    expect(badClient).toBeInstanceOf(AuthExpired);
    expect((badClient as AuthExpired).code).toBe("invalid_client");
    expectNoSecret(badClient, [set.refreshToken, "wrong-9", GOOGLE.clientSecret]);

    await ctl.revoke(set.refreshToken);
    const revoked = await caught(refreshTokens(GOOGLE, set.refreshToken, { fetch: fetchOf(fake), now }));
    expect(revoked).toBeInstanceOf(AuthExpired);
    expect((revoked as AuthExpired).code).toBe("invalid_grant");
    expectNoSecret(revoked, [set.refreshToken, GOOGLE.clientSecret]);

    // A huge error body is not read whole: the error keeps the status only.
    const huge = (async () =>
      new Response(`{"error":"invalid_grant","pad":"${"x".repeat(200 * 1024)}"}`, { status: 400 })) as unknown as typeof fetch;
    const e = await caught(refreshTokens(GOOGLE, set.refreshToken, { fetch: huge, now }));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBeNull();
  });
});

describe("token responses", () => {
  const answering = (body: Record<string, unknown>) =>
    (async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

  it("expires_in: a digit string is accepted; a fraction is floored and a huge value capped at 24 h", async () => {
    const at = { access_token: "at-x", token_type: "Bearer" };
    const asString = await refreshTokens(GOOGLE, "rt-x", { fetch: answering({ ...at, expires_in: "1800" }), now });
    expect(asString.expiresAt).toBe(clock + 1800 * 1000);
    const fraction = await refreshTokens(GOOGLE, "rt-x", { fetch: answering({ ...at, expires_in: 3599.7 }), now });
    expect(fraction.expiresAt).toBe(clock + 3599 * 1000);
    for (const huge of [1e12, 1e300, Number.MAX_SAFE_INTEGER]) {
      const capped = await refreshTokens(GOOGLE, "rt-x", { fetch: answering({ ...at, expires_in: huge }), now });
      expect(capped.expiresAt).toBe(clock + MAX_LIFETIME_SECONDS * 1000);
      expect(Number.isSafeInteger(capped.expiresAt)).toBe(true);
    }
    expect(MAX_LIFETIME_SECONDS).toBe(24 * 3600);
    for (const bad of [0.5, 0, -10, "1.5", "", null, Number.POSITIVE_INFINITY]) {
      const e = await caught(refreshTokens(GOOGLE, "rt-x", { fetch: answering({ ...at, expires_in: bad }), now }));
      expect(e, String(bad)).toBeInstanceOf(Fatal);
    }
  });

  it("the lifetime counts from the request: a slow answer does not extend it", async () => {
    const sent = clock;
    const slow = (async () => {
      clock += 10_000; // the answer takes 10 s
      return new Response(JSON.stringify({ access_token: "at-slow", token_type: "Bearer", expires_in: 300 }), { status: 200 });
    }) as unknown as typeof fetch;
    const set = await refreshTokens(GOOGLE, "rt-slow", { fetch: slow, now });
    expect(set.expiresAt).toBe(sent + 300 * 1000);
  });

  it("a non-bearer token_type is refused; bearer is accepted in any case", async () => {
    const base = { access_token: "at-y", expires_in: 3600 };
    const mac = await caught(refreshTokens(GOOGLE, "rt-y", { fetch: answering({ ...base, token_type: "mac" }), now }));
    expect(mac).toBeInstanceOf(Fatal);
    expect((mac as Fatal).message).toBe("gdrive token refresh failed: the response is not a token response");
    expectNoSecret(mac, ["at-y", "rt-y", GOOGLE.clientSecret]);
    expect(await caught(exchangeCode(GOOGLE, { code: "c", verifier: "v", redirectUri: "https://x/" }, { fetch: answering({ ...base, token_type: 7 }), now }))).toBeInstanceOf(Fatal);
    expect((await refreshTokens(GOOGLE, "rt-y", { fetch: answering({ ...base, token_type: "bearer" }), now })).accessToken).toBe("at-y");
    expect((await refreshTokens(GOOGLE, "rt-y", { fetch: answering(base), now })).accessToken).toBe("at-y");
  });

  it("reads refresh_token_expires_in: 604800 → refreshExpiresAt = now + 604800000", async () => {
    const at = { access_token: "at-r", token_type: "Bearer", expires_in: 3600 };
    const refreshed = await refreshTokens(GOOGLE, "rt-r", { fetch: answering({ ...at, refresh_token_expires_in: 604800 }), now });
    expect(refreshed.refreshExpiresAt).toBe(clock + 604_800_000);
    const exchanged = await exchangeCode(
      GOOGLE,
      { code: "c", verifier: "v", redirectUri: "https://x/" },
      { fetch: answering({ ...at, refresh_token: "rt-new", refresh_token_expires_in: 604800 }), now },
    );
    expect(exchanged.refreshExpiresAt).toBe(clock + 604_800_000);
    // A fraction is floored; the longest value believed is MAX_REFRESH_LIFETIME_SECONDS.
    const fraction = await refreshTokens(GOOGLE, "rt-r", { fetch: answering({ ...at, refresh_token_expires_in: 86_400.9 }), now });
    expect(fraction.refreshExpiresAt).toBe(clock + 86_400_000);
    const longest = await refreshTokens(GOOGLE, "rt-r", {
      fetch: answering({ ...at, refresh_token_expires_in: MAX_REFRESH_LIFETIME_SECONDS }),
      now,
    });
    expect(longest.refreshExpiresAt).toBe(clock + MAX_REFRESH_LIFETIME_SECONDS * 1000);
    expect(MAX_REFRESH_LIFETIME_SECONDS).toBe(400 * 86_400);
    // Without the field the key is absent.
    expect("refreshExpiresAt" in (await refreshTokens(GOOGLE, "rt-r", { fetch: answering(at), now }))).toBe(false);
  });

  it("refresh_token_expires_in: a digit string is read", async () => {
    const at = { access_token: "at-s", token_type: "Bearer", expires_in: 3600 };
    const set = await refreshTokens(GOOGLE, "rt-s", { fetch: answering({ ...at, refresh_token_expires_in: "604800" }), now });
    expect(set.refreshExpiresAt).toBe(clock + 604_800_000);
  });

  it("refresh_token_expires_in: 0, -1, 1e12, 'x', true are ignored and the response still parses", async () => {
    const at = { access_token: "at-i", token_type: "Bearer", expires_in: 3600 };
    for (const bad of [0, -1, 1e12, "x", true, 0.5, "1.5", "", null, {}, Number.POSITIVE_INFINITY, MAX_REFRESH_LIFETIME_SECONDS + 1]) {
      const set = await refreshTokens(GOOGLE, "rt-i", { fetch: answering({ ...at, refresh_token_expires_in: bad }), now });
      expect(set.accessToken, String(bad)).toBe("at-i");
      expect(set.expiresAt, String(bad)).toBe(clock + HOUR);
      expect("refreshExpiresAt" in set, String(bad)).toBe(false);
    }
  });
});

describe("token request timeout (C2 L-4)", () => {
  /** A fetch that never answers: it rejects with `reason()` only once its signal aborts. */
  const silent = (reason: () => unknown) =>
    ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) {
          reject(new Error("the token request carries no signal"));
          return;
        }
        signal.addEventListener("abort", () => reject(reason()), { once: true });
      })) as typeof fetch;

  /** An answer with `status` whose body sends `head` and then never continues (it ignores any abort). */
  const stalledAnswer = (status: number, head: string) =>
    (async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(head));
        },
      });
      return new Response(body, { status, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

  it("a token request that does not answer in time fails Transient 'timed out'", async () => {
    // Told by the request's own signal, not by the error's name: an AbortError and a plain Error
    // (whose text quotes the refresh token) read the same, and neither becomes the cause; a fetch
    // that ignores the signal and never settles times out too.
    const never = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const fetches = [
      silent(() => new DOMException("The operation was aborted.", "AbortError")),
      silent(() => new Error("socket hang up rt-secret-1")),
      never,
    ];
    for (const f of fetches) {
      const e = await caught(refreshTokens(GOOGLE, "rt-secret-1", { fetch: f, now, timeoutMs: 20 }));
      expect(e).toBeInstanceOf(Transient);
      expect((e as Transient).message).toBe("gdrive token refresh failed: timed out");
      expect((e as Transient).cause).toBeUndefined();
      expectNoSecret(e, ["rt-secret-1", GOOGLE.clientSecret]);
    }
    const exchange = await caught(
      exchangeCode(GOOGLE, { code: "code-z", verifier: "v-z", redirectUri: "https://x/" }, { fetch: silent(() => new Error("x")), now, timeoutMs: 20 }),
    );
    expect(exchange).toBeInstanceOf(Transient);
    expect((exchange as Transient).message).toBe("gdrive token request failed: timed out");
    expectNoSecret(exchange, ["code-z", "v-z", GOOGLE.clientSecret]);
  });

  it("a token request that fails before the timeout is still 'network error'", async () => {
    expect(TOKEN_TIMEOUT_MS).toBe(30_000);
    const signals: (AbortSignal | null | undefined)[] = [];
    // Even an error named like an abort is a network error while the signal has not aborted.
    for (const thrown of [new TypeError("fetch failed"), new DOMException("aborted", "AbortError"), "a string"]) {
      const failing = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        signals.push(init?.signal);
        throw thrown;
      }) as typeof fetch;
      const e = await caught(refreshTokens(GOOGLE, "rt-z", { fetch: failing, now }));
      expect(e).toBeInstanceOf(Transient);
      expect((e as Transient).message).toBe("gdrive token refresh failed: network error");
    }
    expect(signals).toHaveLength(3);
    for (const s of signals) {
      expect(s).toBeInstanceOf(AbortSignal);
      expect(s!.aborted).toBe(false);
    }

    // A body that breaks off before the timeout: still a network error.
    const broken = (async () => {
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(new TextEncoder().encode('{"access_token":'));
            return;
          }
          controller.error(new TypeError("Network connection lost"));
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const cut = await caught(refreshTokens(GOOGLE, "rt-z", { fetch: broken, now }));
    expect(cut).toBeInstanceOf(Transient);
    expect((cut as Transient).message).toBe("gdrive token refresh failed: network error");
  });

  it("a token answer whose body stalls past the timeout fails 'timed out'", async () => {
    // The body never continues and ignores the abort: the timeout must hold on its own.
    const stalled = stalledAnswer(200, '{"access_token":"at-stall",');
    const e = await caught(refreshTokens(GOOGLE, "rt-stall", { fetch: stalled, now, timeoutMs: 20 }));
    expect(e).toBeInstanceOf(Transient);
    expect((e as Transient).message).toBe("gdrive token refresh failed: timed out");
    expect((e as Transient).cause).toBeUndefined();
    expectNoSecret(e, ["at-stall", "rt-stall", GOOGLE.clientSecret]);
  });

  it("a refusal whose body stalls past the timeout is Transient 'timed out' and marks nothing", async () => {
    const stalled400 = stalledAnswer(400, '{"error":"invalid_');
    const e = await caught(refreshTokens(GOOGLE, "rt-400", { fetch: stalled400, now, timeoutMs: 20 }));
    expect(e).toBeInstanceOf(Transient);
    expect((e as Transient).message).toBe("gdrive token refresh failed: timed out");
    expect((e as Transient).cause).toBeUndefined();
    expectNoSecret(e, ["rt-400", GOOGLE.clientSecret]);

    const store = memoryTokenStore(null, "rt-400");
    const tokens = accessTokens(GOOGLE, "rt-400", store, { fetch: stalled400, now, timeoutMs: 20 });
    const viaSource = await caught(tokens.get());
    expect(viaSource).toBeInstanceOf(Transient);
    expect((viaSource as Transient).message).toBe("gdrive token refresh failed: timed out");
    expect(isConnectFatal(viaSource)).toBe(false);
    expect(store.marks).toHaveLength(0);
    expect(store.reconnect).toBeNull();
  });

  it("a token refresh that times out: concurrent get() calls share one rejection, nothing is marked, the next get() refreshes once", async () => {
    const ep = issuing(3600);
    let calls = 0;
    // The first request never answers and ignores its signal; the next one is answered.
    const f = ((input: RequestInfo | URL, init?: RequestInit) => {
      calls++;
      return calls === 1 ? new Promise<Response>(() => {}) : ep.fetch(input, init);
    }) as typeof fetch;
    const store = memoryTokenStore(null, "rt-config-t");
    const tokens = accessTokens(GOOGLE, "rt-config-t", store, { fetch: f, now, timeoutMs: 20 });
    const [a, b] = await Promise.all([caught(tokens.get()), caught(tokens.get())]);
    expect(a).toBeInstanceOf(Transient);
    expect((a as Transient).message).toBe("gdrive token refresh failed: timed out");
    expect(b).toBe(a);
    expect(calls).toBe(1);
    expect(store.marks).toHaveLength(0);
    expect(store.reconnect).toBeNull();

    expect(await tokens.get()).toBe("at-short-1");
    expect(calls).toBe(2);
    expect(ep.count()).toBe(1);
    expect(store.saves).toHaveLength(1);
  });
});

describe("accessTokens", () => {
  it("get() reuses a stored token, refreshes within the skew, and saves a rotated refresh token", async () => {
    const set = await connect(MICROSOFT);
    const store = memoryTokenStore(await storedOf(set), set.refreshToken);
    const rec = recordingFetch(fake);
    const tokens = accessTokens(MICROSOFT, set.refreshToken, store, { fetch: rec.fetch, now });

    expect(await tokens.get()).toBe(set.accessToken);
    expect(rec.requests).toHaveLength(0);
    expect(store.loads).toBe(1);
    expect(await tokens.get()).toBe(set.accessToken);
    expect(store.loads).toBe(1); // held: no reload while more than the skew is left

    clock = set.expiresAt - REFRESH_SKEW_MS + 1;
    const second = await tokens.get();
    expect(second).not.toBe(set.accessToken);
    expect(fake.isLive(second)).toBe(true);
    expect(rec.requests).toHaveLength(1);
    expect((await formOf(rec.requests[0]!)).get("refresh_token")).toBe(set.refreshToken);
    const rotated = store.value!.refreshToken!;
    expect(rotated).not.toBe(set.refreshToken);
    expect((await ctl.dump()).grants[0]!.refreshTokens).toContain(rotated);
    expect(store.value).toEqual({
      accessToken: second,
      refreshToken: rotated,
      expiresAt: clock + HOUR,
      origin: await tokenOrigin(set.refreshToken),
    });
    expect(await tokens.get()).toBe(second);
    expect(rec.requests).toHaveLength(1);

    // The next refresh uses the rotated token, not the config's.
    clock += HOUR;
    const third = await tokens.get();
    expect(third).not.toBe(second);
    expect(rec.requests).toHaveLength(2);
    expect((await formOf(rec.requests[1]!)).get("refresh_token")).toBe(rotated);
  });

  it("get() keeps the old refresh token when the response has none", async () => {
    const set = await connect(GOOGLE);
    const store = memoryTokenStore({ ...(await storedOf(set)), expiresAt: clock - 1 }, set.refreshToken);
    const tokens = accessTokens(GOOGLE, set.refreshToken, store, { fetch: fetchOf(fake), now });
    clock += 1000;
    const t = await tokens.get();
    expect(t).not.toBe(set.accessToken);
    expect(store.value).toEqual({
      accessToken: t,
      refreshToken: set.refreshToken,
      expiresAt: clock + HOUR,
      origin: await tokenOrigin(set.refreshToken),
    });
  });

  it("renew: a response with the field saves it (Google through the control call, Microsoft through the option)", async () => {
    const set = await connect(GOOGLE);
    expect("refreshExpiresAt" in set).toBe(false); // the fake sends no field by default
    await ctl.refreshLifetime({ clientId: GOOGLE.clientId, refreshLifetimeSec: 604800 });
    const store = memoryTokenStore({ ...(await storedOf(set)), expiresAt: clock - 1 }, set.refreshToken);
    const tokens = accessTokens(GOOGLE, set.refreshToken, store, { fetch: fetchOf(fake), now });
    clock += 1000;
    await tokens.get();
    expect(store.saves).toHaveLength(1);
    expect(store.saves[0]!.refreshExpiresAt).toBe(clock + 604_800_000);
    expect(store.saves[0]!.refreshToken).toBe(set.refreshToken);
    // The stored set mirrors the sealed value, which never carries the expiry (a column does).
    expect(store.value).not.toHaveProperty("refreshExpiresAt");

    // Microsoft rotates the refresh token on every refresh; with the field, the field wins.
    fake = createFakeOAuth({ now, refreshLifetimeSec: 7_776_000 });
    ctl = oauthControl(fake);
    const ms = await connect(MICROSOFT);
    expect(ms.refreshExpiresAt).toBe(clock + 7_776_000_000); // a code exchange carries it too
    const msStore = memoryTokenStore({ ...(await storedOf(ms)), expiresAt: clock - 1 }, ms.refreshToken);
    const msTokens = accessTokens(MICROSOFT, ms.refreshToken, msStore, { fetch: fetchOf(fake), now });
    clock += 1000;
    await msTokens.get();
    expect(msStore.saves[0]!.refreshToken).not.toBe(ms.refreshToken);
    expect(msStore.saves[0]!.refreshExpiresAt).toBe(clock + 7_776_000_000);
  });

  it("renew: a rotated refresh token with no field saves refreshExpiresAt null", async () => {
    const set = await connect(MICROSOFT);
    const store = memoryTokenStore({ ...(await storedOf(set)), expiresAt: clock - 1 }, set.refreshToken);
    const tokens = accessTokens(MICROSOFT, set.refreshToken, store, { fetch: fetchOf(fake), now });
    clock += 1000;
    await tokens.get();
    expect(store.saves).toHaveLength(1);
    expect(store.saves[0]!.refreshToken).not.toBe(set.refreshToken);
    expect(store.saves[0]).toHaveProperty("refreshExpiresAt", null);
    expect(store.value).not.toHaveProperty("refreshExpiresAt");
  });

  it("renew: neither (no field, the refresh token not rotated) → the key is absent", async () => {
    const set = await connect(GOOGLE);
    const store = memoryTokenStore({ ...(await storedOf(set)), expiresAt: clock - 1 }, set.refreshToken);
    const tokens = accessTokens(GOOGLE, set.refreshToken, store, { fetch: fetchOf(fake), now });
    clock += 1000;
    await tokens.get();
    expect(store.saves).toHaveLength(1);
    expect(store.saves[0]).not.toHaveProperty("refreshExpiresAt");
    // A response that repeats the refresh token it was sent is not a rotation either.
    const echoing = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const sent = new URLSearchParams(String(init?.body)).get("refresh_token");
      const body = { access_token: "at-echo", token_type: "Bearer", expires_in: 3600, refresh_token: sent };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const echoStore = memoryTokenStore({ ...(await storedOf(set)), expiresAt: clock - 1 }, set.refreshToken);
    await accessTokens(GOOGLE, set.refreshToken, echoStore, { fetch: echoing, now }).get();
    expect(echoStore.saves).toHaveLength(1);
    expect(echoStore.saves[0]!.refreshToken).toBe(set.refreshToken);
    expect(echoStore.saves[0]).not.toHaveProperty("refreshExpiresAt");
  });

  it("ten concurrent get() calls make one refresh", async () => {
    const set = await connect(MICROSOFT);
    const store = memoryTokenStore(null, set.refreshToken);
    const tokens = accessTokens(MICROSOFT, set.refreshToken, store, { fetch: fetchOf(fake), now });
    const before = (await ctl.dump()).requests.refresh_token;
    const all = await Promise.all(Array.from({ length: 10 }, () => tokens.get()));
    expect(new Set(all).size).toBe(1);
    expect((await ctl.dump()).requests.refresh_token - before).toBe(1);
    expect(store.loads).toBe(1);
    expect(store.saves).toHaveLength(1);
    expect(store.value!.accessToken).toBe(all[0]);
  });

  it("reject(token) forces one refresh; rejecting the same token twice does not refresh twice", async () => {
    const set = await connect(GOOGLE);
    const store = memoryTokenStore(await storedOf(set), set.refreshToken);
    const tokens = accessTokens(GOOGLE, set.refreshToken, store, { fetch: fetchOf(fake), now });
    const count = async () => (await ctl.dump()).requests.refresh_token;

    expect(await tokens.get()).toBe(set.accessToken);
    clock += 1000;
    tokens.reject(set.accessToken);
    const second = await tokens.get();
    expect(second).not.toBe(set.accessToken); // the rejected token in the store is not reused
    expect(await count()).toBe(1);

    tokens.reject(set.accessToken); // a late 401 for the old token
    expect(await tokens.get()).toBe(second);
    expect(await count()).toBe(1);

    clock += 1000;
    tokens.reject(second);
    tokens.reject(second);
    const [a, b] = await Promise.all([tokens.get(), tokens.get()]);
    expect(a).toBe(b);
    expect(a).not.toBe(second);
    expect(await count()).toBe(2);
  });

  it("invalid_grant → AuthExpired, markReconnect('revoked'); invalid_client → markReconnect('client_rejected')", async () => {
    const set = await connect(GOOGLE);
    await ctl.revoke(set.refreshToken);
    const store = memoryTokenStore({ ...(await storedOf(set)), expiresAt: clock }, set.refreshToken);
    const tokens = accessTokens(GOOGLE, set.refreshToken, store, { fetch: fetchOf(fake), now });

    const e = await caught(tokens.get());
    expect(e).toBeInstanceOf(AuthExpired);
    expect(isConnectFatal(e)).toBe(true);
    expect((e as AuthExpired).code).toBe("AuthFailed");
    expect((e as AuthExpired).message).toBe("gdrive authorization expired — reconnect the remote");
    expectNoSecret(e, [set.refreshToken, set.accessToken, GOOGLE.clientSecret]);
    expect(store.marks).toEqual([{ why: "revoked", rejected: set.refreshToken, flagged: true }]);
    expect(store.reconnect).toBe("revoked");

    // The same object again, without another request or mark.
    const before = (await ctl.dump()).requests.refresh_token;
    expect(await caught(tokens.get())).toBe(e);
    expect((await ctl.dump()).requests.refresh_token).toBe(before);
    expect(store.marks).toHaveLength(1);

    // A client the endpoint refuses (a rotated or deleted secret).
    const ms = await connect(MICROSOFT);
    const store2 = memoryTokenStore({ ...(await storedOf(ms)), expiresAt: clock }, ms.refreshToken);
    const wrongSecret = { ...MICROSOFT, clientSecret: "rotated-away-3" };
    const e2 = await caught(accessTokens(wrongSecret, ms.refreshToken, store2, { fetch: fetchOf(fake), now }).get());
    expect(isConnectFatal(e2)).toBe(true);
    expect((e2 as AuthExpired).message).toBe("onedrive authorization expired — reconnect the remote");
    expectNoSecret(e2, [ms.refreshToken, wrongSecret.clientSecret, MICROSOFT.clientSecret]);
    expect(store2.marks).toEqual([{ why: "client_rejected", rejected: ms.refreshToken, flagged: true }]);
    expect(store2.reconnect).toBe("client_rejected");
  });

  it("a markReconnect that throws (the remote was deleted) does not hide the auth error", async () => {
    const set = await connect(GOOGLE);
    await ctl.revoke(set.refreshToken);
    const store = memoryTokenStore(null, set.refreshToken);
    store.failMarks = true;
    const e = await caught(accessTokens(GOOGLE, set.refreshToken, store, { fetch: fetchOf(fake), now }).get());
    expect(isConnectFatal(e)).toBe(true);
    expect((e as AuthExpired).code).toBe("AuthFailed");
  });

  it("a 503 from the token endpoint → Transient and nothing is marked", async () => {
    const set = await connect(GOOGLE);
    const store = memoryTokenStore({ ...(await storedOf(set)), expiresAt: clock }, set.refreshToken);
    const tokens = accessTokens(GOOGLE, set.refreshToken, store, { fetch: fetchOf(fake), now });
    await ctl.fault({ method: "POST", pathPrefix: "/token", status: 503, count: 1, retryAfter: 7 });

    const e = await caught(tokens.get());
    expect(e).toBeInstanceOf(Transient);
    expect(isConnectFatal(e)).toBe(false);
    expect((e as Transient).retryAfterMs).toBe(7000);
    expect(store.marks).toHaveLength(0);
    expect(store.reconnect).toBeNull();

    // Not latched: the next call refreshes.
    clock += 1000;
    const t = await tokens.get();
    expect(fake.isLive(t)).toBe(true);
  });

  it("get() reloads the store before refreshing: a token another instance saved is used and no refresh is sent", async () => {
    const set = await connect(MICROSOFT);
    const store = memoryTokenStore(await storedOf(set), set.refreshToken);
    const a = accessTokens(MICROSOFT, set.refreshToken, store, { fetch: fetchOf(fake), now });
    const b = accessTokens(MICROSOFT, set.refreshToken, store, { fetch: fetchOf(fake), now });
    expect(await a.get()).toBe(set.accessToken);

    clock = set.expiresAt - REFRESH_SKEW_MS + 1000;
    const fromB = await b.get(); // b refreshes and saves
    expect((await ctl.dump()).requests.refresh_token).toBe(1);
    expect(store.value!.accessToken).toBe(fromB);

    expect(await a.get()).toBe(fromB); // a reloads instead of refreshing
    expect((await ctl.dump()).requests.refresh_token).toBe(1);
    expect(store.saves).toHaveLength(1);
  });

  it("invalid_grant while the store already holds a newer refresh token (a reconnect landed) marks nothing", async () => {
    const old = await connect(GOOGLE);
    const fresh = await connect(GOOGLE); // the reconnect's grant
    await ctl.revoke(old.refreshToken);
    const store = memoryTokenStore({ ...(await storedOf(old)), expiresAt: clock }, old.refreshToken);
    const reconnected = await storedOf(fresh);
    // The reconnect lands while the refresh with the old token is on the wire.
    const racing = (async (input: RequestInfo | URL, init?: RequestInit) => {
      store.force(reconnected);
      return fake.handle(new Request(input, init));
    }) as typeof fetch;
    const e = await caught(accessTokens(GOOGLE, old.refreshToken, store, { fetch: racing, now }).get());

    expect(isConnectFatal(e)).toBe(true);
    expect(store.marks).toEqual([{ why: "revoked", rejected: old.refreshToken, flagged: false }]);
    expect(store.reconnect).toBeNull();
    expect(store.value).toEqual(reconnected);
  });

  it("after a reconnect, the config's refresh token wins over a stale write with a later expiry", async () => {
    const old = await connect(MICROSOFT);
    const fresh = await connect(MICROSOFT);
    // An instance that still had the old config saved after the reconnect: a later expiry, the
    // old chain, an access token now inside the skew.
    clock += 2 * HOUR;
    const stale: StoredTokens = { ...(await storedOf(old)), expiresAt: clock + REFRESH_SKEW_MS - 1 };
    const store = memoryTokenStore(stale, fresh.refreshToken);
    await ctl.revoke(old.refreshToken); // the old chain no longer works
    const rec = recordingFetch(fake);
    const tokens = accessTokens(MICROSOFT, fresh.refreshToken, store, { fetch: rec.fetch, now });

    const t = await tokens.get();
    expect(fake.isLive(t)).toBe(true);
    expect(rec.requests).toHaveLength(1);
    expect((await formOf(rec.requests[0]!)).get("refresh_token")).toBe(fresh.refreshToken);
    expect(store.marks).toHaveLength(0);
    expect(store.value!.accessToken).toBe(t);
    expect(store.value!.origin).toBe(await tokenOrigin(fresh.refreshToken));
  });

  it("interaction_required and consent_required read as revoked; unauthorized_client as client_rejected", async () => {
    const cases = [
      { error: "interaction_required", why: "revoked" },
      { error: "consent_required", why: "revoked" },
      { error: "unauthorized_client", why: "client_rejected" },
    ] as const;
    for (const { error, why } of cases) {
      const set = await connect(GOOGLE);
      const store = memoryTokenStore({ ...(await storedOf(set)), expiresAt: clock }, set.refreshToken);
      await ctl.fault({ method: "POST", pathPrefix: "/token", status: 400, count: 1, error });
      const e = await caught(accessTokens(GOOGLE, set.refreshToken, store, { fetch: fetchOf(fake), now }).get());
      expect(isConnectFatal(e), error).toBe(true);
      expect((e as AuthExpired).code).toBe("AuthFailed");
      expect(store.marks, error).toEqual([{ why, rejected: set.refreshToken, flagged: true }]);
      expect(store.reconnect).toBe(why);
    }
  });

  it("408, and temporarily_unavailable or server_error in a 4xx, are Transient: nothing is marked or latched", async () => {
    const set = await connect(GOOGLE);
    const store = memoryTokenStore({ ...(await storedOf(set)), expiresAt: clock }, set.refreshToken);
    const tokens = accessTokens(GOOGLE, set.refreshToken, store, { fetch: fetchOf(fake), now });
    const faults = [
      { status: 408, code: null },
      { status: 400, code: "temporarily_unavailable" },
      { status: 400, code: "server_error" },
    ];
    for (const f of faults) {
      await ctl.fault({ method: "POST", pathPrefix: "/token", status: f.status, count: 1, ...(f.code === null ? {} : { error: f.code }) });
      const e = await caught(tokens.get());
      expect(e, String(f.code)).toBeInstanceOf(Transient);
      expect(isConnectFatal(e)).toBe(false);
      expect((e as Transient).status).toBe(f.status);
      if (f.code !== null) expect((e as Transient).code).toBe(f.code);
    }
    expect(store.marks).toHaveLength(0);
    clock += 1000;
    expect(fake.isLive(await tokens.get())).toBe(true);

    // The same mapping on a code exchange.
    await ctl.fault({ method: "POST", pathPrefix: "/token", status: 400, count: 1, error: "temporarily_unavailable" });
    const ex = await caught(exchangeCode(GOOGLE, { code: "c", verifier: randomToken(), redirectUri: redirectUri(ORIGIN, "gdrive") }, { fetch: fetchOf(fake), now }));
    expect(ex).toBeInstanceOf(Transient);
  });

  it("an instance with the old config meets a reconnect's row: the stored refresh token is tried once, nothing is marked", async () => {
    const old = await connect(MICROSOFT);
    const fresh = await connect(MICROSOFT); // the reconnect's grant
    await ctl.revoke(old.refreshToken);
    const store = memoryTokenStore({ ...(await storedOf(fresh)), expiresAt: clock }, fresh.refreshToken);
    const rec = recordingFetch(fake);
    const tokens = accessTokens(MICROSOFT, old.refreshToken, store, { fetch: rec.fetch, now });
    clock += 1000;

    const t = await tokens.get();
    expect(fake.isLive(t)).toBe(true);
    expect(rec.requests).toHaveLength(2);
    expect((await formOf(rec.requests[0]!)).get("refresh_token")).toBe(old.refreshToken);
    expect((await formOf(rec.requests[1]!)).get("refresh_token")).toBe(fresh.refreshToken);
    expect(store.marks).toHaveLength(0);
    expect(store.reconnect).toBeNull();
    // Saved under the chain the working token belongs to.
    expect(store.value!.origin).toBe(await tokenOrigin(fresh.refreshToken));
    const rotated = store.value!.refreshToken!;
    expect(rotated).not.toBe(fresh.refreshToken);

    // The next refresh skips the refused config token: one request, with the stored chain's token.
    clock += HOUR;
    const t2 = await tokens.get();
    expect(t2).not.toBe(t);
    expect(rec.requests).toHaveLength(3);
    expect((await formOf(rec.requests[2]!)).get("refresh_token")).toBe(rotated);
  });

  it("a new config meeting a stale write whose chain is refused too: both are tried once, and the stored one is marked", async () => {
    const old = await connect(MICROSOFT);
    const fresh = await connect(MICROSOFT);
    await ctl.revoke(old.refreshToken);
    await ctl.revoke(fresh.refreshToken);
    clock += 2 * HOUR;
    const stale: StoredTokens = { ...(await storedOf(old)), expiresAt: clock + REFRESH_SKEW_MS - 1 };
    const store = memoryTokenStore(stale, fresh.refreshToken);
    const rec = recordingFetch(fake);
    const tokens = accessTokens(MICROSOFT, fresh.refreshToken, store, { fetch: rec.fetch, now });

    const e = await caught(tokens.get());
    expect(isConnectFatal(e)).toBe(true);
    expect(rec.requests).toHaveLength(2);
    expect((await formOf(rec.requests[0]!)).get("refresh_token")).toBe(fresh.refreshToken);
    expect((await formOf(rec.requests[1]!)).get("refresh_token")).toBe(old.refreshToken);
    expect(store.marks).toEqual([{ why: "revoked", rejected: old.refreshToken, flagged: true }]);
    expect(store.reconnect).toBe("revoked");
    expectNoSecret(e, [old.refreshToken, fresh.refreshToken, MICROSOFT.clientSecret]);

    expect(await caught(tokens.get())).toBe(e); // latched: no request, no mark
    expect(rec.requests).toHaveLength(2);
    expect(store.marks).toHaveLength(1);
  });

  it("invalid_client is not retried with the other chain's token, and a stored set of another chain is not marked", async () => {
    const old = await connect(MICROSOFT);
    const fresh = await connect(MICROSOFT);
    const store = memoryTokenStore({ ...(await storedOf(old)), expiresAt: clock }, fresh.refreshToken);
    const rec = recordingFetch(fake);
    const wrongSecret = { ...MICROSOFT, clientSecret: "rotated-away-5" };
    const tokens = accessTokens(wrongSecret, fresh.refreshToken, store, { fetch: rec.fetch, now });

    const e = await caught(tokens.get());
    expect(isConnectFatal(e)).toBe(true);
    expect(rec.requests).toHaveLength(1);
    // (Final review A M1) The stored set descends from another refresh token: no mark.
    expect(store.marks).toEqual([]);
    expect(store.reconnect).toBeNull();

    // The whole instance is latched: the stored chain's token is not sent either.
    expect(await caught(tokens.get())).toBe(e);
    expect(rec.requests).toHaveLength(1);
    expect(store.marks).toEqual([]);

    // The stored set of this instance's own chain is marked, against the stored refresh token.
    const own = memoryTokenStore({ ...(await storedOf(fresh)), expiresAt: clock }, fresh.refreshToken);
    const e2 = await caught(accessTokens(wrongSecret, fresh.refreshToken, own, { fetch: fetchOf(fake), now }).get());
    expect(isConnectFatal(e2)).toBe(true);
    expect(own.marks).toEqual([{ why: "client_rejected", rejected: fresh.refreshToken, flagged: true }]);
    expect(own.reconnect).toBe("client_rejected");
  });

  it("(final review A M1) an instance with the old secret meets a reconnect's row: invalid_client marks nothing, and a later save clears a flag", async () => {
    // The reconnect replaced the client secret and the token row; a step built before it still
    // holds the old config (old secret, old refresh token) and must refresh.
    const old = await connect(MICROSOFT);
    const fresh = await connect(MICROSOFT);
    const store = memoryTokenStore({ ...(await storedOf(fresh)), expiresAt: clock }, fresh.refreshToken);
    const oldSecret = { ...MICROSOFT, clientSecret: "replaced-by-the-reconnect" };
    const e = await caught(accessTokens(oldSecret, old.refreshToken, store, { fetch: fetchOf(fake), now }).get());
    expect(isConnectFatal(e)).toBe(true);
    expect(store.marks).toEqual([]);
    expect(store.reconnect).toBeNull();

    // A flag set anyway (e.g. by an early 401 on a far expiry) is cleared by the next refresh
    // that works, even when its token expires earlier than the flagged one.
    store.value = { ...store.value!, expiresAt: clock + 10 * HOUR, accessToken: "at-rejected-early" };
    store.reconnect = "revoked";
    const tokens = accessTokens(MICROSOFT, fresh.refreshToken, store, { fetch: fetchOf(fake), now });
    tokens.reject("at-rejected-early");
    const t = await tokens.get();
    expect(fake.isLive(t)).toBe(true);
    expect(store.value!.accessToken).toBe(t);
    expect(store.reconnect).toBeNull();
  });

  it("a failing save does not escape get(): the fresh token is held and returned", async () => {
    const set = await connect(GOOGLE);
    const store = memoryTokenStore({ ...(await storedOf(set)), expiresAt: clock }, set.refreshToken);
    let saves = 0;
    store.save = async () => {
      saves++;
      throw new Error("D1_ERROR: database is locked");
    };
    const tokens = accessTokens(GOOGLE, set.refreshToken, store, { fetch: fetchOf(fake), now });
    clock += 1000;
    const t = await tokens.get();
    expect(fake.isLive(t)).toBe(true);
    expect(saves).toBe(1);
    expect(await tokens.get()).toBe(t);
    expect((await ctl.dump()).requests.refresh_token).toBe(1);
  });

  it("unauthorized_client on the config token of an old-config instance: the stored token is tried, works, and nothing is marked", async () => {
    const old = await connect(GOOGLE);
    const fresh = await connect(GOOGLE); // the reconnect's grant
    const store = memoryTokenStore({ ...(await storedOf(fresh)), expiresAt: clock }, fresh.refreshToken);
    const rec = recordingFetch(fake);
    const tokens = accessTokens(GOOGLE, old.refreshToken, store, { fetch: rec.fetch, now });
    // Google's answer for a refresh token issued to another client: about that token only.
    await ctl.fault({ method: "POST", pathPrefix: "/token", status: 401, count: 1, error: "unauthorized_client" });
    clock += 1000;

    const t = await tokens.get();
    expect(fake.isLive(t)).toBe(true);
    expect(rec.requests).toHaveLength(2);
    expect((await formOf(rec.requests[0]!)).get("refresh_token")).toBe(old.refreshToken);
    expect((await formOf(rec.requests[1]!)).get("refresh_token")).toBe(fresh.refreshToken);
    expect(store.marks).toHaveLength(0);
    expect(store.reconnect).toBeNull();
    expect(store.value!.origin).toBe(await tokenOrigin(fresh.refreshToken));
  });

  it("busy codes in a 4xx carry Retry-After", async () => {
    const set = await connect(GOOGLE);
    const store = memoryTokenStore({ ...(await storedOf(set)), expiresAt: clock }, set.refreshToken);
    const tokens = accessTokens(GOOGLE, set.refreshToken, store, { fetch: fetchOf(fake), now });
    for (const [error, retryAfter] of [["temporarily_unavailable", 9], ["server_error", 2]] as const) {
      await ctl.fault({ method: "POST", pathPrefix: "/token", status: 400, count: 1, error, retryAfter });
      const e = await caught(tokens.get());
      expect(e, error).toBeInstanceOf(Transient);
      expect((e as Transient).code).toBe(error);
      expect((e as Transient).retryAfterMs).toBe(retryAfter * 1000);
    }
    expect(store.marks).toHaveLength(0);
  });

  it("a mark whose write failed is tried once more on the next call, and only once", async () => {
    const set = await connect(GOOGLE);
    await ctl.revoke(set.refreshToken);
    const store = memoryTokenStore({ ...(await storedOf(set)), expiresAt: clock }, set.refreshToken);
    const markReconnect = store.markReconnect;
    let attempts = 0;
    store.markReconnect = async (why, rejected) => {
      attempts++;
      return markReconnect(why, rejected);
    };
    const tokens = accessTokens(GOOGLE, set.refreshToken, store, { fetch: fetchOf(fake), now });

    store.failMarks = true; // D1 busy
    const e = await caught(tokens.get());
    expect(isConnectFatal(e)).toBe(true);
    expect(attempts).toBe(1);
    expect(store.reconnect).toBeNull();

    store.failMarks = false;
    expect(await caught(tokens.get())).toBe(e);
    expect(attempts).toBe(2);
    expect(store.marks).toEqual([{ why: "revoked", rejected: set.refreshToken, flagged: true }]);
    expect(store.reconnect).toBe("revoked");

    expect(await caught(tokens.get())).toBe(e);
    expect(attempts).toBe(2); // done: no further writes

    // A retry that fails too is not retried again (a deleted remote stays an FK error).
    const set2 = await connect(GOOGLE);
    await ctl.revoke(set2.refreshToken);
    const store2 = memoryTokenStore({ ...(await storedOf(set2)), expiresAt: clock }, set2.refreshToken);
    store2.failMarks = true;
    const markReconnect2 = store2.markReconnect;
    let attempts2 = 0;
    store2.markReconnect = async (why, rejected) => {
      attempts2++;
      return markReconnect2(why, rejected);
    };
    const tokens2 = accessTokens(GOOGLE, set2.refreshToken, store2, { fetch: fetchOf(fake), now });
    const e2 = await caught(tokens2.get());
    expect(await caught(tokens2.get())).toBe(e2);
    expect(await caught(tokens2.get())).toBe(e2);
    expect(attempts2).toBe(2);
  });

  it("a five-minute token is refreshed once, then reused by later requests of the same instance", async () => {
    const ep = issuing(300);
    const store = memoryTokenStore(null, "rt-config-5");
    const tokens = accessTokens(GOOGLE, "rt-config-5", store, { fetch: ep.fetch, now });
    const first = await tokens.get();
    expect(ep.count()).toBe(1);
    expect(await tokens.get()).toBe(first);
    clock += 2 * 60 * 1000; // three minutes left: more than half of five
    expect(await tokens.get()).toBe(first);
    expect(ep.count()).toBe(1);
    expect(store.loads).toBe(1);
    expect(store.saves).toHaveLength(1);
  });

  it("a 60-second token is reused until half its lifetime is left", async () => {
    const ep = issuing(60);
    const store = memoryTokenStore(null, "rt-config-60");
    const tokens = accessTokens(GOOGLE, "rt-config-60", store, { fetch: ep.fetch, now });
    const first = await tokens.get();
    clock += 29_999; // 30.001 s left
    expect(await tokens.get()).toBe(first);
    expect(ep.count()).toBe(1);
    clock += 1; // 30 s left: no more than half
    const second = await tokens.get();
    expect(second).not.toBe(first);
    expect(ep.count()).toBe(2);
    expect(await tokens.get()).toBe(second);
    expect(ep.count()).toBe(2);
  });

  it("a token loaded from the store keeps the five-minute margin", async () => {
    const ep = issuing(300);
    const origin = await tokenOrigin("rt-config-s");
    // Four minutes left: a five-minute token this instance refreshed would still be used, but the
    // store keeps no lifetime, so a loaded one is refreshed.
    const store = memoryTokenStore(
      { accessToken: "at-stored", refreshToken: "rt-config-s", expiresAt: clock + 4 * 60 * 1000, origin },
      "rt-config-s",
    );
    const tokens = accessTokens(GOOGLE, "rt-config-s", store, { fetch: ep.fetch, now });
    expect(await tokens.get()).not.toBe("at-stored");
    expect(ep.count()).toBe(1);

    // Control: more than five minutes left is used without a request, and held with that margin.
    const store2 = memoryTokenStore(
      { accessToken: "at-stored-2", refreshToken: "rt-config-s", expiresAt: clock + REFRESH_SKEW_MS + 1, origin },
      "rt-config-s",
    );
    const tokens2 = accessTokens(GOOGLE, "rt-config-s", store2, { fetch: ep.fetch, now });
    expect(await tokens2.get()).toBe("at-stored-2");
    expect(ep.count()).toBe(1);
    clock += 1; // exactly the margin left
    expect(await tokens2.get()).not.toBe("at-stored-2");
    expect(ep.count()).toBe(2);
  });

  it("staticTokens returns its token and ignores reject", async () => {
    const s = staticTokens("at-fixed");
    expect(await s.get()).toBe("at-fixed");
    s.reject("at-fixed");
    expect(await s.get()).toBe("at-fixed");
  });
});

describe("Dropbox (the third provider)", () => {
  const DROPBOX: OAuthClient = { provider: "dropbox", clientId: "dbx-app-key", clientSecret: "dbx-app-secret-Kp52" };
  /** What the fake registers as granted: the asked scopes plus one more (extra scopes in the answer are allowed). */
  const GRANTED = `${DROPBOX_SCOPE} files.metadata.write`;
  const DROPBOX_HOSTS = new Set(["api.dropboxapi.com"]);
  const hostsOf = (requests: Request[]) => requests.map((r) => new URL(r.url).hostname);

  it("exchangeCode posts the verifier, secret and redirect URI, and no scope, to api.dropboxapi.com only", async () => {
    const verifier = randomToken();
    const code = `code-${crypto.randomUUID()}`;
    const redirect = redirectUri(ORIGIN, "dropbox");
    await ctl.code({
      code,
      clientId: DROPBOX.clientId,
      clientSecret: DROPBOX.clientSecret,
      redirectUri: redirect,
      challenge: await challengeOf(verifier),
      scope: GRANTED,
      account: "dbid:fake-account-1",
    });
    const rec = recordingFetch(fake);
    const set = await exchangeCode(DROPBOX, { code, verifier, redirectUri: redirect }, { fetch: rec.fetch, now });

    expect(rec.requests).toHaveLength(1);
    expect(hostsOf(rec.requests).every((h) => DROPBOX_HOSTS.has(h))).toBe(true);
    const req = rec.requests[0]!;
    expect(req.url).toBe("https://api.dropboxapi.com/oauth2/token");
    expect(req.url).toBe(tokenEndpoint(DROPBOX));
    expect(req.method).toBe("POST");
    expect(req.redirect).toBe("manual");
    expect(req.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(req.headers.get("authorization")).toBeNull();
    const form = await formOf(req);
    expect([...form.keys()].sort()).toEqual(["client_id", "client_secret", "code", "code_verifier", "grant_type", "redirect_uri"]);
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code")).toBe(code);
    expect(form.get("code_verifier")).toBe(verifier);
    expect(form.get("redirect_uri")).toBe(redirect);
    expect(form.get("client_id")).toBe(DROPBOX.clientId);
    expect(form.get("client_secret")).toBe(DROPBOX.clientSecret);

    // The fake answers token_type "bearer" in lower case: accepted.
    expect(set.accessToken).toMatch(/^at-\d+$/);
    expect(set.refreshToken).toMatch(/^rt-/);
    expect(set.expiresAt).toBe(clock + 4 * HOUR); // expires_in 14400
    expect(set.scope).toBe(GRANTED);
    expect(set.refreshExpiresAt).toBeUndefined();
    expect(fake.isLive(set.accessToken)).toBe(true);
  });

  it("refreshTokens sends no scope, gets no new refresh token and never a refresh expiry", async () => {
    const set = await connect(DROPBOX, GRANTED);
    // Even with a refresh lifetime configured for this client, Dropbox's answer carries none.
    await ctl.refreshLifetime({ clientId: DROPBOX.clientId, refreshLifetimeSec: 604_800 });
    const rec = recordingFetch(fake);
    const fresh = await refreshTokens(DROPBOX, set.refreshToken, { fetch: rec.fetch, now });
    expect(hostsOf(rec.requests)).toEqual(["api.dropboxapi.com"]);
    const form = await formOf(rec.requests[0]!);
    expect([...form.keys()].sort()).toEqual(["client_id", "client_secret", "grant_type", "refresh_token"]);
    expect(form.get("scope")).toBeNull();
    expect(form.get("refresh_token")).toBe(set.refreshToken);
    expect(fresh.refreshToken).toBeNull();
    expect(fresh.refreshExpiresAt).toBeUndefined();
    // No scope was asked on the refresh, so Dropbox answers none.
    expect(fresh.scope).toBeUndefined();
    expect(fresh.accessToken).not.toBe(set.accessToken);
    expect(fresh.expiresAt).toBe(clock + 4 * HOUR);
  });

  it("accessTokens: a refresh keeps the stored refresh token and saves no refreshExpiresAt", async () => {
    const set = await connect(DROPBOX, GRANTED);
    await ctl.refreshLifetime({ clientId: DROPBOX.clientId, refreshLifetimeSec: 604_800 });
    const store = memoryTokenStore({ ...(await storedOf(set)), expiresAt: clock - 1 }, set.refreshToken);
    const rec = recordingFetch(fake);
    const tokens = accessTokens(DROPBOX, set.refreshToken, store, { fetch: rec.fetch, now });
    const t = await tokens.get();
    expect(t).not.toBe(set.accessToken);
    expect(hostsOf(rec.requests)).toEqual(["api.dropboxapi.com"]);
    expect(store.saves).toHaveLength(1);
    expect("refreshExpiresAt" in store.saves[0]!).toBe(false);
    expect(store.value).toEqual({
      accessToken: t,
      refreshToken: set.refreshToken,
      expiresAt: clock + 4 * HOUR,
      origin: await tokenOrigin(set.refreshToken),
    });
  });

  it("invalid_grant on refresh → AuthExpired and the reconnect mark; a wrong app secret → invalid_client (400) and client_rejected", async () => {
    const set = await connect(DROPBOX, GRANTED);
    await ctl.revoke(set.refreshToken);
    const revoked = await caught(refreshTokens(DROPBOX, set.refreshToken, { fetch: fetchOf(fake), now }));
    expect(revoked).toBeInstanceOf(AuthExpired);
    expect((revoked as AuthExpired).code).toBe("invalid_grant");
    expect((revoked as AuthExpired).message).toBe("dropbox token refresh failed: HTTP 400 (invalid_grant)");
    expectNoSecret(revoked, [set.refreshToken, DROPBOX.clientSecret]);

    const store = memoryTokenStore({ ...(await storedOf(set)), expiresAt: clock }, set.refreshToken);
    const e = await caught(accessTokens(DROPBOX, set.refreshToken, store, { fetch: fetchOf(fake), now }).get());
    expect(isConnectFatal(e)).toBe(true);
    expect((e as AuthExpired).code).toBe("AuthFailed");
    expect((e as AuthExpired).message).toBe("dropbox authorization expired — reconnect the remote");
    expectNoSecret(e, [set.refreshToken, set.accessToken, DROPBOX.clientSecret]);
    expect(store.marks).toEqual([{ why: "revoked", rejected: set.refreshToken, flagged: true }]);
    expect(store.reconnect).toBe("revoked");

    const other = await connect(DROPBOX, GRANTED);
    const wrong = { ...DROPBOX, clientSecret: "rotated-away-8" };
    // The fake answers as Dropbox is reported to: `{"error": "invalid_client: Invalid client_id
    // or client_secret"}`. The leading code is read; the description never reaches a message.
    const badClient = await caught(refreshTokens(wrong, other.refreshToken, { fetch: fetchOf(fake), now }));
    expect(badClient).toBeInstanceOf(AuthExpired);
    expect((badClient as AuthExpired).status).toBe(400);
    expect((badClient as AuthExpired).code).toBe("invalid_client");
    expect((badClient as AuthExpired).message).toBe("dropbox token refresh failed: HTTP 400 (invalid_client)");
    expectNoSecret(badClient, [other.refreshToken, wrong.clientSecret, DROPBOX.clientSecret, "Invalid client_id", "client_secret"]);
    const store2 = memoryTokenStore({ ...(await storedOf(other)), expiresAt: clock }, other.refreshToken);
    const e2 = await caught(accessTokens(wrong, other.refreshToken, store2, { fetch: fetchOf(fake), now }).get());
    expect(isConnectFatal(e2)).toBe(true);
    expect((e2 as AuthExpired).message).toBe("dropbox authorization expired — reconnect the remote");
    expectNoSecret(e2, [other.refreshToken, wrong.clientSecret, "Invalid client_id", "client_secret"]);
    expect(store2.marks).toEqual([{ why: "client_rejected", rejected: other.refreshToken, flagged: true }]);
    expect(store2.reconnect).toBe("client_rejected");

    // A code exchange with a wrong app secret: Fatal invalid_client (what Task 7 logs), no description.
    const verifier = randomToken();
    const code = `code-${crypto.randomUUID()}`;
    const redirect = redirectUri(ORIGIN, "dropbox");
    await ctl.code({ code, clientId: DROPBOX.clientId, clientSecret: DROPBOX.clientSecret, redirectUri: redirect, challenge: await challengeOf(verifier) });
    const e3 = await caught(exchangeCode(wrong, { code, verifier, redirectUri: redirect }, { fetch: fetchOf(fake), now }));
    expect(e3).toBeInstanceOf(Fatal);
    expect(e3).not.toBeInstanceOf(AuthExpired);
    expect((e3 as Fatal).code).toBe("invalid_client");
    expect((e3 as Fatal).message).toBe("dropbox token request failed: HTTP 400 (invalid_client)");
    expectNoSecret(e3, [code, verifier, wrong.clientSecret, "Invalid client_id", "client_secret"]);
  });

  it("the error code: a code, or the code before ': ' (the text dropped); Google's and Microsoft's answers read as before", async () => {
    const answering = (body: unknown) =>
      (async () => new Response(JSON.stringify(body), { status: 400, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    const codeOf = async (client: OAuthClient, body: unknown) => {
      const e = await caught(refreshTokens(client, "rt-x", { fetch: answering(body), now }));
      expect(e instanceof Fatal || e instanceof AuthExpired).toBe(true);
      expectNoSecret(e, ["description-text-91", "Invalid client_id"]);
      return { code: (e as Fatal | AuthExpired).code, revokedOrClient: e instanceof AuthExpired };
    };
    // Google's and Microsoft's shapes (the description in error_description, never read).
    for (const client of [GOOGLE, MICROSOFT]) {
      expect(await codeOf(client, { error: "invalid_grant", error_description: "description-text-91" })).toEqual({ code: "invalid_grant", revokedOrClient: true });
      expect(await codeOf(client, { error: "invalid_client", error_description: "description-text-91" })).toEqual({ code: "invalid_client", revokedOrClient: true });
      expect(await codeOf(client, { error: "interaction_required", error_description: "AADSTS50076: description-text-91" })).toEqual({
        code: "invalid_grant",
        revokedOrClient: true,
      });
      expect(await codeOf(client, { error: "invalid_scope" })).toEqual({ code: "invalid_scope", revokedOrClient: false });
    }
    // Dropbox's reported shape: the leading code.
    expect(await codeOf(DROPBOX, { error: "invalid_client: Invalid client_id or client_secret" })).toEqual({ code: "invalid_client", revokedOrClient: true });
    // Free text without a code head stays code-less: "other" in Task 7's log line.
    for (const error of ["free text with spaces", "two words: description-text-91", `${"x".repeat(65)}: description-text-91`, ": description-text-91", "invalid_client:no-space", 7]) {
      expect(await codeOf(DROPBOX, { error }), String(error)).toEqual({ code: null, revokedOrClient: false });
    }
  });

  it("a provider outside the type is Fatal in clientForm too, before any request", () => {
    const unknown = { provider: "box-x7", clientId: "c", clientSecret: "s" } as unknown as OAuthClient;
    const rec = recordingFetch(fake);
    // Neither function is async: the switch throws synchronously.
    expect(() => exchangeCode(unknown, { code: "k", verifier: "v", redirectUri: "https://sync.example.com/cb" }, { fetch: rec.fetch, now })).toThrow(Fatal);
    expect(() => exchangeCode(unknown, { code: "k", verifier: "v", redirectUri: "https://sync.example.com/cb" }, { fetch: rec.fetch, now })).toThrow(
      "oauth: unknown provider",
    );
    expect(() => refreshTokens(unknown, "rt-x", { fetch: rec.fetch, now })).toThrow("oauth: unknown provider");
    expect(rec.requests).toHaveLength(0);
  });

  it("(pCloud) clientForm, exchangeCode and refreshTokens throw Fatal for a pCloud client before any request: its token is never sent as a refresh token", () => {
    const PCLOUD: OAuthClient = { provider: "pcloud", clientId: "pc-client-id-7", clientSecret: "pc-client-secret-K2" };
    const rec = recordingFetch(fake);
    const exchange = () => exchangeCode(PCLOUD, { code: "pc-code-1", verifier: "v", redirectUri: "https://sync.example.com/api/oauth/callback/pcloud" }, { fetch: rec.fetch, now });
    const refresh = () => refreshTokens(PCLOUD, "pc-fixed-token-1", { fetch: rec.fetch, now });
    for (const f of [exchange, refresh]) {
      // Like the unknown provider above: the switch throws synchronously, so nothing is sent.
      expect(f).toThrow(Fatal);
      expect(f).toThrow("pcloud tokens are not requested through this form");
      try {
        f();
      } catch (e) {
        expectNoSecret(e, [PCLOUD.clientSecret, "pc-code-1", "pc-fixed-token-1"]);
      }
    }
    expect(rec.requests).toHaveLength(0);
  });

  it("an exchange refused by the endpoint is Fatal with the sanitised code only (a refused secret with the verifier, a wrong redirect URI)", async () => {
    const refusing = createFakeOAuth({ now, pkceWithSecret: "refused" });
    const ctl2 = oauthControl(refusing);
    const verifier = randomToken();
    const redirect = redirectUri(ORIGIN, "dropbox");
    const code = `code-${crypto.randomUUID()}`;
    await ctl2.code({ code, clientId: DROPBOX.clientId, clientSecret: DROPBOX.clientSecret, redirectUri: redirect, challenge: await challengeOf(verifier) });
    const e = await caught(exchangeCode(DROPBOX, { code, verifier, redirectUri: redirect }, { fetch: fetchOf(refusing), now }));
    expect(e).toBeInstanceOf(Fatal);
    expect(e).not.toBeInstanceOf(AuthExpired);
    expect((e as Fatal).status).toBe(400);
    expect((e as Fatal).code).toBe("invalid_request");
    expect((e as Fatal).message).toBe("dropbox token request failed: HTTP 400 (invalid_request)");
    expectNoSecret(e, [code, verifier, DROPBOX.clientSecret, redirect]);

    const code2 = `code-${crypto.randomUUID()}`;
    await ctl.code({ code: code2, clientId: DROPBOX.clientId, clientSecret: DROPBOX.clientSecret, redirectUri: redirect, challenge: await challengeOf(verifier) });
    const other = redirectUri("https://other.example.com", "dropbox");
    const e2 = await caught(exchangeCode(DROPBOX, { code: code2, verifier, redirectUri: other }, { fetch: fetchOf(fake), now }));
    expect(e2).toBeInstanceOf(Fatal);
    expect((e2 as Fatal).code).toBe("invalid_grant");
    expectNoSecret(e2, [code2, verifier, DROPBOX.clientSecret]);
  });
});
