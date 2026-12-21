/**
 * Test helpers for the OAuth token source: an in-memory TokenStore with the same rules as the
 * D1-backed one (Task 9 on top of src/db/oauth.ts), and an injected fetch for a private fake.
 *
 * Store rules mirrored from `putOAuthToken` / `markReconnect`:
 * - `save` replaces the stored set only when nothing is stored, the row is flagged, or the new one
 *   expires later (strictly); a winning write clears the reconnect flag. `force` (a reconnect)
 *   always replaces.
 * - `markReconnect` flags only while the stored refresh token is still the rejected one, or,
 *   with nothing stored, when the rejected one is the config's (`configRefreshToken`).
 * - `value` mirrors the sealed set of the D1 store, which never carries `refreshExpiresAt` (that
 *   lives in its own column, migration 0015): a save keeps the four sealed fields only. `saves`
 *   records every set as the token source passed it, `refreshExpiresAt` included.
 */
import type { FakeServer } from "./common.js";
import type { StoredTokens, TokenStore } from "../../src/oauth/tokens.js";

export type ReconnectWhy = "revoked" | "client_rejected";

export interface MemoryTokenStore extends TokenStore {
  value: StoredTokens | null;
  reconnect: ReconnectWhy | null;
  loads: number;
  saves: StoredTokens[];
  marks: { why: ReconnectWhy; rejected: string; flagged: boolean }[];
  /** A reconnect's write: replaces whatever is stored and clears the flag. */
  force(t: StoredTokens): void;
  /** Makes the next `markReconnect` throw, as D1 does for a deleted remote (foreign key). */
  failMarks: boolean;
}

/** The four fields the D1 store seals (`sealTokens`): never `refreshExpiresAt`. */
const sealedPart = (t: StoredTokens): StoredTokens => ({
  accessToken: t.accessToken,
  refreshToken: t.refreshToken,
  expiresAt: t.expiresAt,
  origin: t.origin,
});

export function memoryTokenStore(initial: StoredTokens | null = null, configRefreshToken?: string): MemoryTokenStore {
  const s: MemoryTokenStore = {
    value: initial === null ? null : sealedPart(initial),
    reconnect: null,
    loads: 0,
    saves: [],
    marks: [],
    failMarks: false,
    async load() {
      s.loads++;
      return s.value === null ? null : { ...s.value };
    },
    async save(t) {
      s.saves.push({ ...t });
      // As putOAuthToken: a later expiry wins, and so does any save onto a flagged row.
      if (s.value === null || s.reconnect !== null || t.expiresAt > s.value.expiresAt) {
        s.value = sealedPart(t);
        s.reconnect = null;
      }
    },
    async markReconnect(why, rejected) {
      if (s.failMarks) throw new Error("D1_ERROR: FOREIGN KEY constraint failed: SQLITE_CONSTRAINT");
      const flagged =
        s.value !== null
          ? s.value.refreshToken === rejected
          : configRefreshToken === undefined || configRefreshToken === rejected;
      if (flagged) s.reconnect = why;
      s.marks.push({ why, rejected, flagged });
    },
    force(t) {
      s.value = sealedPart(t);
      s.reconnect = null;
    },
  };
  return s;
}

/** A fetch that serves every request from `fake` (private instance, this isolate). */
export const fetchOf = (fake: FakeServer) =>
  ((input: RequestInfo | URL, init?: RequestInit) => fake.handle(new Request(input, init))) as typeof fetch;

/** Like `fetchOf`, also keeping a clone of every request for inspection. */
export function recordingFetch(fake: FakeServer): { fetch: typeof fetch; requests: Request[] } {
  const requests: Request[] = [];
  const f = ((input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    requests.push(req.clone());
    return fake.handle(req);
  }) as typeof fetch;
  return { fetch: f, requests };
}

/** `GET /__dump` of the fake OAuth server. */
export interface OAuthDump {
  codes: number;
  grants: { clientId: string; account: string; scope: string | null; revoked: boolean; refreshTokens: string[] }[];
  requests: { authorization_code: number; refresh_token: number };
  /** pCloud's codes, tokens and `/oauth2_token` requests (test/fakes/fake-oauth.ts). */
  pcloud: { codes: number; tokens: { clientId: string; region: "us" | "eu"; userid: string }[]; requests: number };
}

const jsonPost = (body: unknown): RequestInit => ({
  method: "POST",
  body: JSON.stringify(body),
  headers: { "content-type": "application/json" },
});

/** Control calls on a fake OAuth server (any origin: control paths are host-independent). */
export function oauthControl(fake: FakeServer, origin = "https://oauth2.googleapis.com") {
  const post = async (path: string, body: unknown) => {
    const r = await fake.handle(new Request(`${origin}${path}`, jsonPost(body)));
    const status = r.status;
    await r.body?.cancel();
    if (status !== 204) throw new Error(`fake-oauth ${path} answered ${status}`);
  };
  return {
    code: (b: {
      code: string;
      clientId: string;
      clientSecret: string;
      redirectUri: string;
      challenge: string;
      scope?: string;
      account?: string;
    }) => post("/__code", b),
    /** A pCloud code of `region` (`userid`: digits, default 20 of them; `idKey` "uid": the docs' key). */
    pcloudCode: (b: {
      code: string;
      clientId: string;
      clientSecret: string;
      region: "us" | "eu";
      userid?: string;
      idKey?: "userid" | "uid";
    }) => post("/__pcloud_code", b),
    revoke: (refreshToken: string) => post("/__revoke", { refreshToken }),
    expire: (accessToken: string) => post("/__expire", { accessToken }),
    /** `refresh_token_expires_in` from now on: for `clientId`, or (no clientId) the instance's; null: not sent. */
    refreshLifetime: (b: { clientId?: string; refreshLifetimeSec: number | null }) => post("/__refresh_lifetime", b),
    fault: (spec: Record<string, unknown>) => post("/__fault", spec),
    reset: (body: Record<string, unknown> = { all: true }) => post("/__reset", body),
    dump: async (): Promise<OAuthDump> => (await fake.handle(new Request(`${origin}/__dump`))).json<OAuthDump>(),
  };
}
