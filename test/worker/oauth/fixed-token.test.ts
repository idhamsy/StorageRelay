// The fixed token source of a pCloud remote (src/oauth/fixed-token.ts; pCloud plan R3, Task 2),
// with the in-memory store that mirrors the D1 store's rules (test/fakes/oauth-helpers.ts).
import { describe, expect, it } from "vitest";
import { memoryTokenStore } from "../../fakes/oauth-helpers.js";
import { PCLOUD_AUTH_EXPIRED, fixedAccessTokens } from "../../../src/oauth/fixed-token.js";
import { tokenOrigin, type StoredTokens } from "../../../src/oauth/tokens.js";
import { AuthExpired, isConnectFatal } from "../../../src/providers/types.js";

const TEN_YEARS = 10 * 365 * 86_400_000;

/** A pCloud remote's sealed set (R3): the token in both slots, an expiry ten years on. */
async function pcloudSet(token: string): Promise<StoredTokens> {
  return { accessToken: token, refreshToken: token, expiresAt: 1_800_000_000_000 + TEN_YEARS, origin: await tokenOrigin(token) };
}

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

describe("fixedAccessTokens (R3)", () => {
  it("get() answers the config's token without touching the store, as often as asked", async () => {
    const store = memoryTokenStore(await pcloudSet("pc-token-A"));
    const tokens = fixedAccessTokens("pc-token-A", store);
    for (let i = 0; i < 3; i++) expect(await tokens.get()).toBe("pc-token-A");
    expect(store.loads).toBe(0);
    expect(store.marks).toEqual([]);
    expect(store.saves).toEqual([]);
  });

  it("reject, then a newer token in the store (a reconnect landed meanwhile): that one is used, after one load, and nothing is marked", async () => {
    const store = memoryTokenStore(await pcloudSet("pc-token-A"));
    const tokens = fixedAccessTokens("pc-token-A", store);
    expect(await tokens.get()).toBe("pc-token-A");
    store.force(await pcloudSet("pc-token-B"));
    tokens.reject("pc-token-A");
    expect(await tokens.get()).toBe("pc-token-B");
    expect(await tokens.get()).toBe("pc-token-B");
    expect(store.loads).toBe(1);
    expect(store.marks).toEqual([]);
    expect(store.reconnect).toBeNull();
    expect(store.saves).toEqual([]);
  });

  it("reject with nothing newer stored: the remote is marked once with the refused token, and two callers get the same connect-fatal error object", async () => {
    const store = memoryTokenStore(await pcloudSet("pc-token-A"));
    const tokens = fixedAccessTokens("pc-token-A", store);
    tokens.reject("pc-token-A");
    const [e1, e2] = await Promise.all([caught(tokens.get()), caught(tokens.get())]);
    expect(e1).toBeInstanceOf(AuthExpired);
    expect(isConnectFatal(e1)).toBe(true);
    expect((e1 as AuthExpired).code).toBe("AuthFailed");
    expect((e1 as AuthExpired).message).toBe(PCLOUD_AUTH_EXPIRED);
    expect(PCLOUD_AUTH_EXPIRED).toBe("pcloud authorization expired — reconnect the remote");
    expect(e2).toBe(e1);
    expect(store.loads).toBe(1);
    expect(store.marks).toEqual([{ why: "revoked", rejected: "pc-token-A", flagged: true }]);
    expect(store.reconnect).toBe("revoked");
    // Every later call: the same object, no load, no mark.
    expect(await caught(tokens.get())).toBe(e1);
    expect(store.loads).toBe(1);
    expect(store.marks).toHaveLength(1);
    // The error holds no token.
    expect(`${String(e1)} ${JSON.stringify(e1)}`).not.toContain("pc-token-A");
  });

  it("a second reject of the same token marks once", async () => {
    const store = memoryTokenStore(await pcloudSet("pc-token-A"));
    const tokens = fixedAccessTokens("pc-token-A", store);
    tokens.reject("pc-token-A");
    const first = await caught(tokens.get());
    tokens.reject("pc-token-A");
    expect(await caught(tokens.get())).toBe(first);
    expect(store.marks).toHaveLength(1);
    expect(store.loads).toBe(1);
  });

  it("a token found in the store and refused too: marked with that token, once", async () => {
    const store = memoryTokenStore(await pcloudSet("pc-token-A"));
    const tokens = fixedAccessTokens("pc-token-A", store);
    store.force(await pcloudSet("pc-token-B"));
    tokens.reject("pc-token-A");
    expect(await tokens.get()).toBe("pc-token-B");
    tokens.reject("pc-token-B");
    const e = await caught(tokens.get());
    expect(isConnectFatal(e)).toBe(true);
    expect(store.loads).toBe(2);
    expect(store.marks).toEqual([{ why: "revoked", rejected: "pc-token-B", flagged: true }]);
  });

  it("a reject of a token the instance does not hold changes nothing", async () => {
    const store = memoryTokenStore(await pcloudSet("pc-token-A"));
    const tokens = fixedAccessTokens("pc-token-A", store);
    tokens.reject("pc-token-old");
    tokens.reject("");
    expect(await tokens.get()).toBe("pc-token-A");
    expect(store.loads).toBe(0);
  });

  it("a mark that fails is swallowed (the auth error is thrown), and tried once more on the next call only", async () => {
    const store = memoryTokenStore(await pcloudSet("pc-token-A"));
    const tokens = fixedAccessTokens("pc-token-A", store);
    store.failMarks = true;
    tokens.reject("pc-token-A");
    const e = await caught(tokens.get());
    expect(isConnectFatal(e)).toBe(true);
    expect(store.marks).toEqual([]);
    expect(store.reconnect).toBeNull();

    store.failMarks = false;
    expect(await caught(tokens.get())).toBe(e);
    expect(store.marks).toEqual([{ why: "revoked", rejected: "pc-token-A", flagged: true }]);
    expect(store.reconnect).toBe("revoked");
    expect(await caught(tokens.get())).toBe(e);
    expect(store.marks).toHaveLength(1);

    // A mark that fails twice is not tried a third time.
    const store2 = memoryTokenStore(await pcloudSet("pc-token-C"));
    const tokens2 = fixedAccessTokens("pc-token-C", store2);
    store2.failMarks = true;
    tokens2.reject("pc-token-C");
    const e2 = await caught(tokens2.get());
    expect(await caught(tokens2.get())).toBe(e2);
    store2.failMarks = false;
    expect(await caught(tokens2.get())).toBe(e2);
    expect(store2.marks).toEqual([]);
  });

  it("a mark after a reconnect's write flags nothing (the store compares the token it holds)", async () => {
    // The store's own rule, as the token source relies on it: a set written by a reconnect
    // between the load and the mark holds another token, so the mark of the refused one misses.
    const store = memoryTokenStore(await pcloudSet("pc-token-A"));
    const loadOnce = store.load.bind(store);
    store.load = async () => {
      const got = await loadOnce();
      store.force(await pcloudSet("pc-token-D"));
      return got;
    };
    const tokens = fixedAccessTokens("pc-token-A", store);
    tokens.reject("pc-token-A");
    expect(isConnectFatal(await caught(tokens.get()))).toBe(true);
    expect(store.marks).toEqual([{ why: "revoked", rejected: "pc-token-A", flagged: false }]);
    expect(store.reconnect).toBeNull();
  });

  it("a store that cannot be read is not an auth error: the next call loads again", async () => {
    const store = memoryTokenStore(await pcloudSet("pc-token-A"));
    const loadOnce = store.load.bind(store);
    let failing = true;
    store.load = async () => {
      if (failing) throw new Error("D1_ERROR: busy");
      return loadOnce();
    };
    const tokens = fixedAccessTokens("pc-token-A", store);
    tokens.reject("pc-token-A");
    const e = await caught(tokens.get());
    expect(isConnectFatal(e)).toBe(false);
    expect(store.marks).toEqual([]);
    failing = false;
    store.force(await pcloudSet("pc-token-E"));
    expect(await tokens.get()).toBe("pc-token-E");
  });

  it("nothing stored: the config's refused token is marked (the store flags a remote with no token row)", async () => {
    const store = memoryTokenStore(null, "pc-token-A");
    const tokens = fixedAccessTokens("pc-token-A", store);
    tokens.reject("pc-token-A");
    expect(isConnectFatal(await caught(tokens.get()))).toBe(true);
    expect(store.marks).toEqual([{ why: "revoked", rejected: "pc-token-A", flagged: true }]);
  });
});
