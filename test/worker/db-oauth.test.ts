// src/db/oauth.ts: the OAuth state, token and export-size queries of migration 0009, the
// export sizes' seen_at (migration 0012), the kept sign-ins (`retry:` rows of oauth_states) and
// the scheduler's sweep.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  dropOAuthRetries,
  EXPORT_SIZE_KEEP_MS,
  EXPORT_SIZE_TOUCH_MS,
  getExportSize,
  getOAuthToken,
  listAccessStates,
  markReconnect,
  OAUTH_RETRY_TTL_MS,
  OAUTH_STATE_TTL_MS,
  putExportSize,
  putOAuthRetry,
  putOAuthState,
  putOAuthToken,
  reconnectStates,
  retryKey,
  sweepOAuth,
  takeOAuthRetry,
  takeOAuthState,
  type AccessState,
  type OAuthStateRow,
} from "../../src/db/oauth.js";
import { accessExpiresAt, blocksRuns, needsReconnect, WARN_WITHIN_MS } from "../../src/oauth/expiry.js";
import { stateHash } from "../../src/oauth/pkce.js";
import { hookedDb } from "./d1-hooks.js";

const db = env.DB;

let seq = 0;
const unique = (label: string) => `oa-${label}-${Date.now()}-${++seq}`;

/** An OAuth remote row; nothing reads its config here. */
async function createRemote(type: "gdrive" | "onedrive" = "gdrive"): Promise<string> {
  const id = unique("remote");
  await db
    .prepare(
      `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
       VALUES (?1, ?1, ?2, 'sealed-config', 'seed', 1, 1)`,
    )
    .bind(id, type)
    .run();
  return id;
}

// A state key is always 64 characters (the hex SHA-256 of the state): `takeOAuthState` takes
// nothing else, so a made-up key is padded to that length (with a non-digit, so two keys stay distinct).
const state = (expiresAt: number, over: Partial<OAuthStateRow> = {}): OAuthStateRow => ({
  stateHash: unique("state").padEnd(64, "x"),
  provider: "gdrive",
  actor: "alice@example.com",
  draftSealed: "v1.sealed-draft",
  expiresAt,
  ...over,
});

const DAY = 86_400_000;
/** A fixed "now" for the export-size and sweep tests (ms). */
const NOW = 1_900_000_000_000;

const seenAt = async (remoteId: string, fileId: string): Promise<number | undefined> =>
  (
    await db
      .prepare("SELECT seen_at FROM gdoc_export_sizes WHERE remote_id = ? AND file_id = ?")
      .bind(remoteId, fileId)
      .first<{ seen_at: number }>()
  )?.seen_at;

const stateExists = async (stateHash: string): Promise<boolean> =>
  (await db.prepare("SELECT 1 AS x FROM oauth_states WHERE state_hash = ?").bind(stateHash).first()) !== null;

/** An actor of its own, so no other test's kept sign-ins are counted or deleted. */
const actorOf = (label: string) => `${unique(label)}@example.com`;

/** A kept sign-in of `actor`: the token's hash (64 hex characters) and its row, keyed `retryKey(hash)`. */
async function keptRow(actor: string, expiresAt: number): Promise<{ tokenHash: string; row: OAuthStateRow }> {
  const tokenHash = await stateHash(unique("token"));
  return { tokenHash, row: { stateHash: retryKey(tokenHash), provider: "gdrive", actor, draftSealed: "v1.sealed-kept", expiresAt } };
}

/** Inserts `r` as it is, created at `now` (several kept rows of one actor, which putOAuthRetry never leaves). */
const insertRow = (r: OAuthStateRow, now: number) =>
  db
    .prepare("INSERT INTO oauth_states (state_hash, provider, actor, draft_sealed, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(r.stateHash, r.provider, r.actor, r.draftSealed, now, r.expiresAt)
    .run();

describe("oauth_states", () => {
  it("takeOAuthState returns the row once, then null", async () => {
    const now = 1_000_000;
    const row = state(now + OAUTH_STATE_TTL_MS, { provider: "onedrive", actor: "bob@example.com" });
    await putOAuthState(db, row, now);
    expect(await db.prepare("SELECT created_at FROM oauth_states WHERE state_hash = ?").bind(row.stateHash).first()).toEqual({
      created_at: now,
    });

    expect(await takeOAuthState(db, unique("unknown"), now + 1)).toBeNull();
    expect(await takeOAuthState(db, row.stateHash, now + OAUTH_STATE_TTL_MS - 1)).toEqual(row);
    expect(await takeOAuthState(db, row.stateHash, now + OAUTH_STATE_TTL_MS - 1)).toBeNull();
    expect(await stateExists(row.stateHash)).toBe(false);
  });

  it("takeOAuthState returns null for an expired row and deletes it", async () => {
    const now = 2_000_000;
    const row = state(now + OAUTH_STATE_TTL_MS);
    await putOAuthState(db, row, now);
    // Expired exactly at expiresAt.
    expect(await takeOAuthState(db, row.stateHash, now + OAUTH_STATE_TTL_MS)).toBeNull();
    expect(await stateExists(row.stateHash)).toBe(false);
    expect(await takeOAuthState(db, row.stateHash, now)).toBeNull();
  });

  it("putOAuthState drops expired rows", async () => {
    const now = 3_000_000;
    const early = state(now + 1_000);
    const late = state(now + OAUTH_STATE_TTL_MS);
    await putOAuthState(db, early, now);
    await putOAuthState(db, late, now);
    expect(await stateExists(early.stateHash)).toBe(true);

    const next = state(now + 1_000 + OAUTH_STATE_TTL_MS);
    await putOAuthState(db, next, now + 1_000);
    expect(await stateExists(early.stateHash)).toBe(false);
    expect(await stateExists(late.stateHash)).toBe(true);
    expect(await stateExists(next.stateHash)).toBe(true);
    expect(await takeOAuthState(db, late.stateHash, now + 1_000)).toEqual(late);
  });
});

describe("kept sign-ins", () => {
  it("retryKey is 'retry:' and the 64 hex characters of the token's hash, never a state key; 15 minutes", async () => {
    const h = await stateHash("any token");
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(retryKey(h)).toBe(`retry:${h}`);
    expect(retryKey(h)).toHaveLength(70);
    expect(OAUTH_RETRY_TTL_MS).toBe(15 * 60 * 1000);
  });

  it("putOAuthRetry with a key that is not a retryKey throws RangeError and writes nothing", async () => {
    const now = 20_000_000;
    // An expired row: the batch's first statement would delete it, so it proves nothing ran.
    const expired = state(now - 1);
    await insertRow(expired, now - OAUTH_STATE_TTL_MS);
    const actor = actorOf("bad-key");
    const h = await stateHash(unique("bad"));
    let queries = 0;
    const counted = hookedDb(db, {
      before: () => {
        queries++;
      },
      beforeBatch: () => {
        queries++;
      },
    });
    for (const key of [h, "retry:", `retry:${h.slice(1)}`, `retry:${h.toUpperCase()}`, `${retryKey(h)}0`, `x${retryKey(h)}`, unique("plain")]) {
      const row: OAuthStateRow = { stateHash: key, provider: "gdrive", actor, draftSealed: "v1.sealed-kept", expiresAt: now + OAUTH_RETRY_TTL_MS };
      await expect(putOAuthRetry(counted, row, now), key).rejects.toThrow(RangeError);
      expect(await stateExists(key), key).toBe(false);
    }
    expect(queries).toBe(0);
    expect(await stateExists(expired.stateHash)).toBe(true);
    await db.prepare("DELETE FROM oauth_states WHERE state_hash = ?").bind(expired.stateHash).run();
  });

  it("takeOAuthRetry returns the row once, then null; another actor gets null and the row stays; an expired row is null and gone", async () => {
    const now = 21_000_000;
    const a = actorOf("take-a");
    const b = actorOf("take-b");
    const k = await keptRow(a, now + OAUTH_RETRY_TTL_MS);
    await putOAuthRetry(db, k.row, now);
    expect(
      await db.prepare("SELECT provider, actor, draft_sealed, created_at, expires_at FROM oauth_states WHERE state_hash = ?").bind(k.row.stateHash).first(),
    ).toEqual({ provider: "gdrive", actor: a, draft_sealed: "v1.sealed-kept", created_at: now, expires_at: now + OAUTH_RETRY_TTL_MS });

    // Another actor: nothing taken, nothing deleted.
    expect(await takeOAuthRetry(db, k.tokenHash, b, now + 1)).toBeNull();
    expect(await stateExists(k.row.stateHash)).toBe(true);

    expect(await takeOAuthRetry(db, k.tokenHash, a, now + OAUTH_RETRY_TTL_MS - 1)).toEqual(k.row);
    expect(await takeOAuthRetry(db, k.tokenHash, a, now + OAUTH_RETRY_TTL_MS - 1)).toBeNull();
    expect(await stateExists(k.row.stateHash)).toBe(false);

    // Expired exactly at expiresAt: null, and the row is gone.
    const old = await keptRow(a, now + OAUTH_RETRY_TTL_MS);
    await putOAuthRetry(db, old.row, now);
    expect(await takeOAuthRetry(db, old.tokenHash, a, now + OAUTH_RETRY_TTL_MS)).toBeNull();
    expect(await stateExists(old.row.stateHash)).toBe(false);
  });

  it("putOAuthRetry deletes the actor's older kept row and the expired rows; another actor's kept row and the actor's state row stay", async () => {
    const now = 22_000_000;
    const a = actorOf("one-a");
    const b = actorOf("one-b");
    const a1 = await keptRow(a, now + OAUTH_RETRY_TTL_MS);
    const b1 = await keptRow(b, now + OAUTH_RETRY_TTL_MS);
    const aState = state(now + OAUTH_STATE_TTL_MS, { actor: a });
    const expiring = state(now + 1, { actor: b });
    await putOAuthRetry(db, a1.row, now);
    await putOAuthRetry(db, b1.row, now);
    await putOAuthState(db, aState, now);
    await putOAuthState(db, expiring, now);

    const a2 = await keptRow(a, now + 1 + OAUTH_RETRY_TTL_MS);
    await putOAuthRetry(db, a2.row, now + 1);
    expect(await stateExists(a1.row.stateHash)).toBe(false);
    expect(await stateExists(a2.row.stateHash)).toBe(true);
    expect(await stateExists(b1.row.stateHash)).toBe(true);
    expect(await stateExists(aState.stateHash)).toBe(true);
    expect(await stateExists(expiring.stateHash)).toBe(false);
    expect(
      (await db.prepare("SELECT COUNT(*) AS n FROM oauth_states WHERE actor = ? AND substr(state_hash, 1, 6) = 'retry:'").bind(a).first<{ n: number }>())!.n,
    ).toBe(1);
  });

  it("a kept row is never taken as a state, and a state is never taken as a kept row", async () => {
    const now = 23_000_000;
    const a = actorOf("cross");
    const k = await keptRow(a, now + OAUTH_RETRY_TTL_MS);
    await putOAuthRetry(db, k.row, now);
    // Its full key (70 characters: refused by `length(state_hash) = 64`), and the bare hash (no such row).
    expect(await takeOAuthState(db, retryKey(k.tokenHash), now + 1)).toBeNull();
    expect(await takeOAuthState(db, k.tokenHash, now + 1)).toBeNull();
    expect(await stateExists(k.row.stateHash)).toBe(true);

    // A live state's hash presented as a token's hash.
    const s = state(now + OAUTH_STATE_TTL_MS, { stateHash: await stateHash(unique("live")), actor: a });
    await putOAuthState(db, s, now);
    expect(await takeOAuthRetry(db, s.stateHash, a, now + 1)).toBeNull();
    expect(await stateExists(s.stateHash)).toBe(true);

    // Both are still there for their own function.
    expect(await takeOAuthRetry(db, k.tokenHash, a, now + 1)).toEqual(k.row);
    expect(await takeOAuthState(db, s.stateHash, now + 1)).toEqual(s);
  });

  it("dropOAuthRetries deletes the actor's kept rows (all, or the one named) and returns how many went; states and other actors' rows stay", async () => {
    const now = 24_000_000;
    const a = actorOf("drop-a");
    const b = actorOf("drop-b");
    const k1 = await keptRow(a, now + OAUTH_RETRY_TTL_MS);
    const k2 = await keptRow(a, now + OAUTH_RETRY_TTL_MS);
    const k3 = await keptRow(a, now + OAUTH_RETRY_TTL_MS);
    const kb = await keptRow(b, now + OAUTH_RETRY_TTL_MS);
    for (const r of [k1.row, k2.row, k3.row, kb.row]) await insertRow(r, now);
    const aState = state(now + OAUTH_STATE_TTL_MS, { stateHash: await stateHash(unique("drop-state")), actor: a });
    await putOAuthState(db, aState, now);

    // One, by its token's hash.
    expect(await dropOAuthRetries(db, a, k1.tokenHash)).toBe(1);
    expect(await stateExists(k1.row.stateHash)).toBe(false);
    expect(await stateExists(k2.row.stateHash)).toBe(true);
    expect(await dropOAuthRetries(db, a, k1.tokenHash)).toBe(0);
    // Another actor cannot drop it; a state's hash names no kept row.
    expect(await dropOAuthRetries(db, b, k2.tokenHash)).toBe(0);
    expect(await stateExists(k2.row.stateHash)).toBe(true);
    expect(await dropOAuthRetries(db, a, aState.stateHash)).toBe(0);
    expect(await stateExists(aState.stateHash)).toBe(true);

    // All of the actor's.
    expect(await dropOAuthRetries(db, a)).toBe(2);
    expect(await stateExists(k2.row.stateHash)).toBe(false);
    expect(await stateExists(k3.row.stateHash)).toBe(false);
    expect(await stateExists(aState.stateHash)).toBe(true);
    expect(await stateExists(kb.row.stateHash)).toBe(true);
    expect(await dropOAuthRetries(db, a)).toBe(0);
  });
});

describe("oauth_tokens", () => {
  it("putOAuthToken keeps the row that expires later unless forced or flagged, and clears reconnect", async () => {
    const remoteId = await createRemote();
    expect(await getOAuthToken(db, remoteId)).toBeNull();

    await putOAuthToken(db, remoteId, "tok-1", 2_000, 100);
    expect(await getOAuthToken(db, remoteId)).toEqual({ tokenSealed: "tok-1", expiresAt: 2_000, reconnect: null });

    // An earlier or equal expiry loses: another isolate stored a newer token meanwhile.
    await putOAuthToken(db, remoteId, "tok-0", 1_500, 200);
    await putOAuthToken(db, remoteId, "tok-same", 2_000, 200);
    expect(await getOAuthToken(db, remoteId)).toEqual({ tokenSealed: "tok-1", expiresAt: 2_000, reconnect: null });

    await putOAuthToken(db, remoteId, "tok-2", 3_000, 300);
    expect(await getOAuthToken(db, remoteId)).toEqual({ tokenSealed: "tok-2", expiresAt: 3_000, reconnect: null });

    expect(await markReconnect(db, remoteId, "revoked", "tok-2", 400)).toBe(true);
    expect(await getOAuthToken(db, remoteId)).toEqual({ tokenSealed: "tok-2", expiresAt: 3_000, reconnect: "revoked" });
    expect((await reconnectStates(db)).get(remoteId)).toBe("revoked");

    // (Final review A M1) A save onto a flagged row wins whatever its expiry: a refresh that
    // worked clears the stale flag (Microsoft lifetimes vary, so its expiry may be earlier).
    await putOAuthToken(db, remoteId, "tok-old", 2_500, 500);
    expect(await getOAuthToken(db, remoteId)).toEqual({ tokenSealed: "tok-old", expiresAt: 2_500, reconnect: null });
    expect((await reconnectStates(db)).has(remoteId)).toBe(false);
    // Unflagged again, an earlier expiry loses as before.
    await putOAuthToken(db, remoteId, "tok-older", 2_400, 550);
    expect(await getOAuthToken(db, remoteId)).toEqual({ tokenSealed: "tok-old", expiresAt: 2_500, reconnect: null });

    // A reconnect replaces always, even with an earlier expiry, and clears the flag.
    expect(await markReconnect(db, remoteId, "revoked", "tok-old", 580)).toBe(true);
    await putOAuthToken(db, remoteId, "tok-reconnect", 1_000, 600, { force: true });
    expect(await getOAuthToken(db, remoteId)).toEqual({ tokenSealed: "tok-reconnect", expiresAt: 1_000, reconnect: null });
    expect((await reconnectStates(db)).has(remoteId)).toBe(false);

    // A winning write without force clears the flag too.
    expect(await markReconnect(db, remoteId, "client_rejected", "tok-reconnect", 700)).toBe(true);
    await putOAuthToken(db, remoteId, "tok-3", 5_000, 800);
    expect(await getOAuthToken(db, remoteId)).toEqual({ tokenSealed: "tok-3", expiresAt: 5_000, reconnect: null });

    // The row belongs to the remote: deleting the remote deletes it.
    await db.prepare("DELETE FROM remotes WHERE id = ?").bind(remoteId).run();
    expect(await getOAuthToken(db, remoteId)).toBeNull();
  });

  it("markReconnect on a remote without a token row creates one with a NULL token that reads as expired", async () => {
    const remoteId = await createRemote("onedrive");
    const now = 10_000;
    expect(await markReconnect(db, remoteId, "client_rejected", null, now)).toBe(true);
    const row = await getOAuthToken(db, remoteId);
    expect(row).toEqual({ tokenSealed: null, expiresAt: 0, reconnect: "client_rejected" });
    expect(row!.expiresAt).toBeLessThanOrEqual(now);
    expect((await reconnectStates(db)).get(remoteId)).toBe("client_rejected");

    // Still no token: the flag can change.
    expect(await markReconnect(db, remoteId, "revoked", null, now + 1)).toBe(true);
    expect((await getOAuthToken(db, remoteId))!.reconnect).toBe("revoked");

    // A token stored afterwards replaces the flag-only row, whatever its expiry.
    await putOAuthToken(db, remoteId, "tok-new", 1, now + 2);
    expect(await getOAuthToken(db, remoteId)).toEqual({ tokenSealed: "tok-new", expiresAt: 1, reconnect: null });

    // Naming a token when the remote has no row at all changes nothing.
    const other = await createRemote();
    expect(await markReconnect(db, other, "revoked", "tok-x", now)).toBe(false);
    expect(await getOAuthToken(db, other)).toBeNull();
  });

  it("markReconnect does nothing when a newer token was stored meanwhile", async () => {
    const remoteId = await createRemote();
    await putOAuthToken(db, remoteId, "tok-a", 2_000, 100); // this isolate refreshes with tok-a…
    await putOAuthToken(db, remoteId, "tok-b", 3_000, 200); // …while another stores tok-b
    expect(await markReconnect(db, remoteId, "revoked", "tok-a", 300)).toBe(false);
    // null means "no token": the stored tok-b is not flagged either.
    expect(await markReconnect(db, remoteId, "revoked", null, 300)).toBe(false);
    expect(await getOAuthToken(db, remoteId)).toEqual({ tokenSealed: "tok-b", expiresAt: 3_000, reconnect: null });
    expect((await reconnectStates(db)).has(remoteId)).toBe(false);
  });
});

describe("oauth_tokens: the refresh token's expiry, the token generation and the flag's time (migration 0015)", () => {
  /** The three columns of migration 0015, and the flag. */
  const expiryRow = (remoteId: string) =>
    db
      .prepare("SELECT refresh_expires_at, connected_at, reconnect, reconnect_at FROM oauth_tokens WHERE remote_id = ?")
      .bind(remoteId)
      .first<{ refresh_expires_at: number | null; connected_at: number | null; reconnect: string | null; reconnect_at: number | null }>();

  it("force writes refresh_expires_at and connected_at = now", async () => {
    const remoteId = await createRemote();
    await putOAuthToken(db, remoteId, "tok-c", 5_000, 1_000, { force: true, refreshExpiresAt: 900_000 });
    expect(await expiryRow(remoteId)).toEqual({ refresh_expires_at: 900_000, connected_at: 1_000, reconnect: null, reconnect_at: null });
    // A second connect replaces both, whatever was stored.
    await putOAuthToken(db, remoteId, "tok-c2", 4_000, 2_000, { force: true, refreshExpiresAt: 800_000 });
    expect(await expiryRow(remoteId)).toEqual({ refresh_expires_at: 800_000, connected_at: 2_000, reconnect: null, reconnect_at: null });
  });

  it("force with no value writes NULL", async () => {
    const remoteId = await createRemote();
    await putOAuthToken(db, remoteId, "tok-c", 5_000, 1_000, { force: true, refreshExpiresAt: 900_000 });
    await putOAuthToken(db, remoteId, "tok-n", 6_000, 2_000, { force: true, refreshExpiresAt: null });
    expect(await expiryRow(remoteId)).toEqual({ refresh_expires_at: null, connected_at: 2_000, reconnect: null, reconnect_at: null });
    await putOAuthToken(db, remoteId, "tok-c3", 6_000, 2_500, { force: true, refreshExpiresAt: 900_000 });
    await putOAuthToken(db, remoteId, "tok-u", 7_000, 3_000, { force: true });
    expect(await expiryRow(remoteId)).toEqual({ refresh_expires_at: null, connected_at: 3_000, reconnect: null, reconnect_at: null });
  });

  it("a refresh with a value replaces it and keeps connected_at", async () => {
    const remoteId = await createRemote();
    await putOAuthToken(db, remoteId, "tok-c", 5_000, 1_000, { force: true, refreshExpiresAt: 900_000 });
    await putOAuthToken(db, remoteId, "tok-r", 6_000, 2_000, { refreshExpiresAt: 950_000 });
    expect(await expiryRow(remoteId)).toEqual({ refresh_expires_at: 950_000, connected_at: 1_000, reconnect: null, reconnect_at: null });
    // A refresh that loses (an earlier access-token expiry) changes nothing, the expiry included.
    await putOAuthToken(db, remoteId, "tok-lost", 5_500, 2_100, { refreshExpiresAt: 990_000 });
    expect(await getOAuthToken(db, remoteId)).toEqual({ tokenSealed: "tok-r", expiresAt: 6_000, reconnect: null });
    expect((await expiryRow(remoteId))!.refresh_expires_at).toBe(950_000);
  });

  it("a refresh that wins but reports an earlier expiry keeps the stored one (another chain's report, email notifications Task 6)", async () => {
    const remoteId = await createRemote();
    // A reconnect at 2_000 reports 1_200_000; a Workflow instance still on the old config then
    // refreshes the old chain, whose own expiry (1_000_000) counts from the earlier consent.
    await putOAuthToken(db, remoteId, "tok-new", 5_000, 2_000, { force: true, refreshExpiresAt: 1_200_000 });
    await putOAuthToken(db, remoteId, "tok-old-chain", 6_000, 3_000, { refreshExpiresAt: 1_000_000 });
    expect(await getOAuthToken(db, remoteId)).toEqual({ tokenSealed: "tok-old-chain", expiresAt: 6_000, reconnect: null });
    expect(await expiryRow(remoteId)).toEqual({ refresh_expires_at: 1_200_000, connected_at: 2_000, reconnect: null, reconnect_at: null });
    // The same or a later report replaces it; null still clears it (a rotated token, R9).
    await putOAuthToken(db, remoteId, "tok-r", 7_000, 4_000, { refreshExpiresAt: 1_200_500 });
    expect((await expiryRow(remoteId))!.refresh_expires_at).toBe(1_200_500);
    await putOAuthToken(db, remoteId, "tok-r2", 8_000, 5_000, { refreshExpiresAt: null });
    expect((await expiryRow(remoteId))!.refresh_expires_at).toBeNull();
    // From NULL, any reported value is taken.
    await putOAuthToken(db, remoteId, "tok-r3", 9_000, 6_000, { refreshExpiresAt: 1_000_000 });
    expect((await expiryRow(remoteId))!.refresh_expires_at).toBe(1_000_000);
  });

  it("(Task 6 review M7) the guard at one second: a report 1 s earlier keeps the stored expiry, 1 s later replaces it", async () => {
    const remoteId = await createRemote();
    await putOAuthToken(db, remoteId, "tok-c", 5_000, 1_000, { force: true, refreshExpiresAt: 1_000_000 });
    // Google's same-chain jitter: now + whole seconds, so a report may land a second either side.
    await putOAuthToken(db, remoteId, "tok-r", 6_000, 2_000, { refreshExpiresAt: 999_000 });
    expect(await getOAuthToken(db, remoteId)).toEqual({ tokenSealed: "tok-r", expiresAt: 6_000, reconnect: null });
    expect((await expiryRow(remoteId))!.refresh_expires_at).toBe(1_000_000);
    await putOAuthToken(db, remoteId, "tok-r2", 7_000, 3_000, { refreshExpiresAt: 1_001_000 });
    expect(await expiryRow(remoteId)).toEqual({ refresh_expires_at: 1_001_000, connected_at: 1_000, reconnect: null, reconnect_at: null });
  });

  it("a refresh with no value keeps a future expiry", async () => {
    const remoteId = await createRemote();
    await putOAuthToken(db, remoteId, "tok-c", 5_000, 1_000, { force: true, refreshExpiresAt: 900_000 });
    await putOAuthToken(db, remoteId, "tok-r", 6_000, 2_000);
    expect(await expiryRow(remoteId)).toEqual({ refresh_expires_at: 900_000, connected_at: 1_000, reconnect: null, reconnect_at: null });
    await putOAuthToken(db, remoteId, "tok-r2", 7_000, 899_999, {});
    expect((await expiryRow(remoteId))!.refresh_expires_at).toBe(900_000);
  });

  it("a refresh with no value clears an expiry that has passed (R9: the refresh worked after it)", async () => {
    const remoteId = await createRemote();
    await putOAuthToken(db, remoteId, "tok-c", 5_000, 1_000, { force: true, refreshExpiresAt: 900_000 });
    // At the stored expiry itself, the expiry has passed.
    await putOAuthToken(db, remoteId, "tok-r", 6_000, 900_000);
    expect(await expiryRow(remoteId)).toEqual({ refresh_expires_at: null, connected_at: 1_000, reconnect: null, reconnect_at: null });
  });

  it("a refresh given null clears it", async () => {
    const remoteId = await createRemote();
    await putOAuthToken(db, remoteId, "tok-c", 5_000, 1_000, { force: true, refreshExpiresAt: 900_000 });
    await putOAuthToken(db, remoteId, "tok-r", 6_000, 2_000, { refreshExpiresAt: null });
    expect(await expiryRow(remoteId)).toEqual({ refresh_expires_at: null, connected_at: 1_000, reconnect: null, reconnect_at: null });
  });

  it("a refresh that writes the first row (no connect row) leaves connected_at NULL: generation 0", async () => {
    const remoteId = await createRemote();
    await putOAuthToken(db, remoteId, "tok-r", 6_000, 2_000, { refreshExpiresAt: 950_000 });
    expect(await expiryRow(remoteId)).toEqual({ refresh_expires_at: 950_000, connected_at: null, reconnect: null, reconnect_at: null });
    const other = await createRemote();
    await putOAuthToken(db, other, "tok-r", 6_000, 2_000);
    expect(await expiryRow(other)).toEqual({ refresh_expires_at: null, connected_at: null, reconnect: null, reconnect_at: null });
  });

  it("markReconnect stamps reconnect_at once: a second flagging keeps the first time", async () => {
    // A row with a token.
    const remoteId = await createRemote();
    await putOAuthToken(db, remoteId, "tok-c", 5_000, 1_000, { force: true, refreshExpiresAt: 900_000 });
    expect(await markReconnect(db, remoteId, "revoked", "tok-c", 3_000)).toBe(true);
    expect(await expiryRow(remoteId)).toEqual({ refresh_expires_at: 900_000, connected_at: 1_000, reconnect: "revoked", reconnect_at: 3_000 });
    expect(await markReconnect(db, remoteId, "client_rejected", "tok-c", 4_000)).toBe(true);
    expect(await expiryRow(remoteId)).toEqual({
      refresh_expires_at: 900_000,
      connected_at: 1_000,
      reconnect: "client_rejected",
      reconnect_at: 3_000,
    });
    // A mark that does not apply (another token stored) writes nothing.
    expect(await markReconnect(db, remoteId, "revoked", "tok-other", 5_000)).toBe(false);
    expect((await expiryRow(remoteId))!.reconnect_at).toBe(3_000);

    // A flag-only row (no token): created with the time, kept on a second flagging.
    const bare = await createRemote("onedrive");
    expect(await markReconnect(db, bare, "client_rejected", null, 6_000)).toBe(true);
    expect(await expiryRow(bare)).toEqual({ refresh_expires_at: null, connected_at: null, reconnect: "client_rejected", reconnect_at: 6_000 });
    expect(await markReconnect(db, bare, "revoked", null, 7_000)).toBe(true);
    expect(await expiryRow(bare)).toEqual({ refresh_expires_at: null, connected_at: null, reconnect: "revoked", reconnect_at: 6_000 });
  });

  it("a winning save clears reconnect and reconnect_at; the next flagging stamps a new time", async () => {
    const remoteId = await createRemote();
    await putOAuthToken(db, remoteId, "tok-c", 5_000, 1_000, { force: true, refreshExpiresAt: 900_000 });
    expect(await markReconnect(db, remoteId, "revoked", "tok-c", 3_000)).toBe(true);
    await putOAuthToken(db, remoteId, "tok-r", 4_000, 3_500); // onto a flagged row: wins whatever its expiry
    expect(await expiryRow(remoteId)).toEqual({ refresh_expires_at: 900_000, connected_at: 1_000, reconnect: null, reconnect_at: null });
    expect(await markReconnect(db, remoteId, "revoked", "tok-r", 8_000)).toBe(true);
    expect((await expiryRow(remoteId))!.reconnect_at).toBe(8_000);
    // A connect clears both too.
    await putOAuthToken(db, remoteId, "tok-c2", 9_000, 8_500, { force: true, refreshExpiresAt: 990_000 });
    expect(await expiryRow(remoteId)).toEqual({ refresh_expires_at: 990_000, connected_at: 8_500, reconnect: null, reconnect_at: null });
  });

  it("listAccessStates joins the remote's name and type, ORDER BY name, id; nothing sealed", async () => {
    const tag = unique("las");
    const mk = async (name: string, type: "gdrive" | "onedrive") => {
      const id = `${tag}-${name}`;
      await db
        .prepare(
          `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
           VALUES (?1, ?2, ?3, 'sealed-config', 'seed', 1, 1)`,
        )
        .bind(id, `${tag} ${name}`, type)
        .run();
      return id;
    };
    const b = await mk("b", "onedrive");
    const a = await mk("a", "gdrive");
    const c = await mk("c", "gdrive"); // no token row: not listed
    await putOAuthToken(db, a, "tok-a", 5_000, 1_000, { force: true, refreshExpiresAt: 900_000 });
    await putOAuthToken(db, b, "tok-b", 5_000, 1_100, { force: true });
    expect(await markReconnect(db, b, "revoked", "tok-b", 2_000)).toBe(true);

    const states = (await listAccessStates(db)).filter((s) => s.remoteId.startsWith(tag));
    expect(states).toEqual([
      { remoteId: a, name: `${tag} a`, type: "gdrive", reconnect: null, reconnectAt: null, refreshExpiresAt: 900_000, connectedAt: 1_000 },
      { remoteId: b, name: `${tag} b`, type: "onedrive", reconnect: "revoked", reconnectAt: 2_000, refreshExpiresAt: null, connectedAt: 1_100 },
    ]);
    expect(states.some((s) => s.remoteId === c)).toBe(false);
    expect(JSON.stringify(states)).not.toContain("tok-");
  });
});

describe("expiry (pure, src/oauth/expiry.ts)", () => {
  const NOW_MS = 1_900_000_000_000;
  const state = (over: Partial<AccessState> = {}): AccessState => ({
    remoteId: "r",
    name: "Photos",
    type: "gdrive",
    reconnect: null,
    reconnectAt: null,
    refreshExpiresAt: null,
    connectedAt: null,
    ...over,
  });

  it("blocksRuns: true for a flagged state, true for refreshExpiresAt <= now, false for a future or null expiry with no flag", () => {
    expect(blocksRuns(state({ reconnect: "revoked" }), NOW_MS)).toBe(true);
    expect(blocksRuns(state({ reconnect: "client_rejected", refreshExpiresAt: NOW_MS + DAY }), NOW_MS)).toBe(true);
    expect(blocksRuns(state({ refreshExpiresAt: NOW_MS }), NOW_MS)).toBe(true);
    expect(blocksRuns(state({ refreshExpiresAt: NOW_MS - 1 }), NOW_MS)).toBe(true);
    expect(blocksRuns(state({ refreshExpiresAt: NOW_MS + 1 }), NOW_MS)).toBe(false);
    expect(blocksRuns(state({ refreshExpiresAt: null }), NOW_MS)).toBe(false);
    expect(blocksRuns(state({ refreshExpiresAt: null, connectedAt: NOW_MS - 30 * DAY }), NOW_MS)).toBe(false);
  });

  it("accessExpiresAt is the reported expiry; needsReconnect: expired first, then flagged", () => {
    expect(accessExpiresAt(state({ refreshExpiresAt: 123, connectedAt: 1 }))).toBe(123);
    expect(accessExpiresAt(state({ connectedAt: 1 }))).toBeNull();
    expect(needsReconnect(state({ refreshExpiresAt: NOW_MS }), NOW_MS)).toBe("expired");
    expect(needsReconnect(state({ refreshExpiresAt: NOW_MS - 1, reconnect: "revoked" }), NOW_MS)).toBe("expired");
    expect(needsReconnect(state({ refreshExpiresAt: NOW_MS + 1, reconnect: "revoked" }), NOW_MS)).toBe("reconnect");
    expect(needsReconnect(state({ reconnect: "client_rejected" }), NOW_MS)).toBe("reconnect");
    expect(needsReconnect(state({ refreshExpiresAt: NOW_MS + WARN_WITHIN_MS }), NOW_MS)).toBeNull();
    expect(needsReconnect(state(), NOW_MS)).toBeNull();
    expect(WARN_WITHIN_MS).toBe(2 * DAY);
  });
});

describe("gdoc_export_sizes", () => {
  it("getExportSize reads what putExportSize stored, per remote and file, and a put replaces it", async () => {
    const remoteId = await createRemote();
    const other = await createRemote();
    expect(await getExportSize(db, remoteId, "file-1", NOW)).toBeNull();

    await putExportSize(db, remoteId, "file-1", "2026-11-12T10:00:00.000Z", 12_345, NOW);
    await putExportSize(db, other, "file-1", "2026-11-12T11:00:00.000Z", 1, NOW);
    expect(await getExportSize(db, remoteId, "file-1", NOW)).toEqual({ modifiedTime: "2026-11-12T10:00:00.000Z", size: 12_345 });
    expect(await getExportSize(db, remoteId, "file-2", NOW)).toBeNull();

    await putExportSize(db, remoteId, "file-1", "2026-11-12T12:00:00.000Z", 23_456, NOW);
    expect(await getExportSize(db, remoteId, "file-1", NOW)).toEqual({ modifiedTime: "2026-11-12T12:00:00.000Z", size: 23_456 });
    expect(await getExportSize(db, other, "file-1", NOW)).toEqual({ modifiedTime: "2026-11-12T11:00:00.000Z", size: 1 });
  });

  it("putExportSize stamps seen_at; a put over an existing row refreshes it", async () => {
    const remoteId = await createRemote();
    await putExportSize(db, remoteId, "file-1", "2026-11-12T10:00:00.000Z", 10, NOW);
    expect(await seenAt(remoteId, "file-1")).toBe(NOW);

    await putExportSize(db, remoteId, "file-1", "2026-11-13T10:00:00.000Z", 20, NOW + DAY);
    expect(await seenAt(remoteId, "file-1")).toBe(NOW + DAY);
    expect(await getExportSize(db, remoteId, "file-1", NOW + DAY)).toEqual({ modifiedTime: "2026-11-13T10:00:00.000Z", size: 20 });
  });

  it("getExportSize refreshes seen_at only when it is older than 7 days", async () => {
    expect(EXPORT_SIZE_TOUCH_MS).toBe(7 * DAY);
    const remoteId = await createRemote();
    const size = { modifiedTime: "2026-11-12T10:00:00.000Z", size: 10 };
    await putExportSize(db, remoteId, "file-1", size.modifiedTime, size.size, NOW);

    // 6 days, and exactly 7 days: unchanged (no write).
    expect(await getExportSize(db, remoteId, "file-1", NOW + 6 * DAY)).toEqual(size);
    expect(await seenAt(remoteId, "file-1")).toBe(NOW);
    expect(await getExportSize(db, remoteId, "file-1", NOW + 7 * DAY)).toEqual(size);
    expect(await seenAt(remoteId, "file-1")).toBe(NOW);

    // 8 days: set to now.
    expect(await getExportSize(db, remoteId, "file-1", NOW + 8 * DAY)).toEqual(size);
    expect(await seenAt(remoteId, "file-1")).toBe(NOW + 8 * DAY);
    // A day after that refresh: unchanged again.
    expect(await getExportSize(db, remoteId, "file-1", NOW + 9 * DAY)).toEqual(size);
    expect(await seenAt(remoteId, "file-1")).toBe(NOW + 8 * DAY);
  });

  it("a failed refresh does not fail the read", async () => {
    const remoteId = await createRemote();
    const size = { modifiedTime: "2026-11-12T10:00:00.000Z", size: 10 };
    await putExportSize(db, remoteId, "file-1", size.modifiedTime, size.size, NOW);

    // The first query (the read) answers; the second (the refresh) fails.
    let queries = 0;
    const failing = hookedDb(db, {
      before: () => {
        if (++queries > 1) throw new Error("D1_ERROR: refresh refused");
      },
    });
    expect(await getExportSize(failing, remoteId, "file-1", NOW + 8 * DAY)).toEqual(size);
    expect(queries).toBe(2);
    expect(await seenAt(remoteId, "file-1")).toBe(NOW);
  });
});

describe("sweepOAuth", () => {
  /** This file's other tests leave rows behind; each sweep test starts from empty tables. */
  const clear = async () => {
    await db.batch([db.prepare("DELETE FROM oauth_states"), db.prepare("DELETE FROM gdoc_export_sizes")]);
  };
  const states = async () =>
    (await db.prepare("SELECT state_hash FROM oauth_states ORDER BY state_hash").all<{ state_hash: string }>()).results.map(
      (r) => r.state_hash,
    );
  const sizes = async () =>
    (
      await db
        .prepare("SELECT remote_id, file_id FROM gdoc_export_sizes ORDER BY remote_id, file_id")
        .all<{ remote_id: string; file_id: string }>()
    ).results.map((r) => `${r.remote_id}/${r.file_id}`);
  /** Stored before any of them expires (putOAuthState deletes the expired rows first). */
  const putStates = async (rows: OAuthStateRow[]) => {
    for (const r of rows) await putOAuthState(db, r, NOW - OAUTH_STATE_TTL_MS);
  };
  const putSize = (remoteId: string, fileId: string, seen: number) =>
    putExportSize(db, remoteId, fileId, "2026-11-12T10:00:00.000Z", 1, seen);

  it("sweepOAuth deletes expired states and export sizes not seen for 90 days, and nothing else", async () => {
    expect(EXPORT_SIZE_KEEP_MS).toBe(90 * DAY);
    await clear();
    const r1 = await createRemote();
    const r2 = await createRemote();
    const live = state(NOW + 1_000);
    const expiresNow = state(NOW);
    await putStates([live, expiresNow]);
    await putSize(r1, "seen-89", NOW - 89 * DAY);
    await putSize(r1, "seen-90", NOW - 90 * DAY); // exactly 90 days: kept
    await putSize(r1, "seen-91", NOW - 91 * DAY);
    // Another remote's row with the same file id, seen recently: the pair is the key.
    await putSize(r2, "seen-91", NOW - DAY);

    expect(await sweepOAuth(db, NOW)).toEqual({ states: 1, exportSizes: 1 });
    expect(await states()).toEqual([live.stateHash]);
    expect((await sizes()).sort()).toEqual([`${r1}/seen-89`, `${r1}/seen-90`, `${r2}/seen-91`].sort());

    // Nothing left to delete.
    expect(await sweepOAuth(db, NOW)).toEqual({ states: 0, exportSizes: 0 });
  });

  it("sweepOAuth keeps a state that expires 1 ms after now", async () => {
    await clear();
    const row = state(NOW + 1);
    await putStates([row]);
    expect(await sweepOAuth(db, NOW)).toEqual({ states: 0, exportSizes: 0 });
    expect(await states()).toEqual([row.stateHash]);
    expect(await sweepOAuth(db, NOW + 1)).toEqual({ states: 1, exportSizes: 0 });
    expect(await states()).toEqual([]);
  });

  it("sweepOAuth deletes an expired kept sign-in (counted in states) and keeps one that expires 1 ms after now", async () => {
    await clear();
    const gone = await keptRow(actorOf("sweep-gone"), NOW);
    const live = await keptRow(actorOf("sweep-live"), NOW + 1);
    for (const k of [gone, live]) await putOAuthRetry(db, k.row, NOW - OAUTH_RETRY_TTL_MS);
    expect(await sweepOAuth(db, NOW)).toEqual({ states: 1, exportSizes: 0 });
    expect(await states()).toEqual([live.row.stateHash]);
    expect(await sweepOAuth(db, NOW + 1)).toEqual({ states: 1, exportSizes: 0 });
    expect(await states()).toEqual([]);
  });

  it("sweepOAuth deletes at most the limit per table and reports the counts", async () => {
    await clear();
    const remoteId = await createRemote();
    await putStates([0, 1, 2, 3, 4].map((i) => state(NOW - i)));
    for (let i = 0; i < 5; i++) await putSize(remoteId, `stale-${i}`, NOW - EXPORT_SIZE_KEEP_MS - 1 - i);

    expect(await sweepOAuth(db, NOW, 2)).toEqual({ states: 2, exportSizes: 2 });
    expect([(await states()).length, (await sizes()).length]).toEqual([3, 3]);
    expect(await sweepOAuth(db, NOW, 2)).toEqual({ states: 2, exportSizes: 2 });
    expect(await sweepOAuth(db, NOW, 2)).toEqual({ states: 1, exportSizes: 1 });
    expect(await sweepOAuth(db, NOW, 2)).toEqual({ states: 0, exportSizes: 0 });
    expect([await states(), await sizes()]).toEqual([[], []]);
  });
});
