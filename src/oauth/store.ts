/**
 * The D1-backed TokenStore of one OAuth remote (Plan 3C D5, D6): the cached access token and the
 * newest refresh token live in `oauth_tokens`, sealed with the credential key under AAD
 * `oauth-token:<remoteId>`, so a value copied to another remote's row does not open.
 *
 * - `load()` returns null when there is no row, when the row only carries the reconnect flag
 *   (no token), and when the sealed value does not open or is not a token set (APP_SECRET changed,
 *   tampering): the store is a cache, and the token source then refreshes with the config's token.
 * - `save()` replaces the stored set only when the new one expires later, or when the row is
 *   flagged (`putOAuthToken`, not forced); a winning write clears the reconnect flag. A reconnect
 *   writes with `force` itself. The set's `refreshExpiresAt` is never sealed (`sealTokens` keeps
 *   the four token fields only): it goes to the row's `refresh_expires_at` column (number:
 *   replaced, unless earlier than the stored one, which is then another chain's (`putOAuthToken`);
 *   null: cleared; absent: kept while it has not passed, R9).
 * - `markReconnect(why, rejected)` flags the remote only while the stored refresh token is still
 *   the rejected one, or while nothing usable is stored (the token source then used the config's):
 *   the compare-and-set is on the whole sealed value read here, so a reconnect that lands meanwhile
 *   is never flagged. A concurrent save that changed only the access token makes the compare miss;
 *   the row is read and compared once more.
 * - pCloud (pCloud plan R3): its token is fixed, so the sealed set of a pCloud remote holds the
 *   one token in both slots, `accessToken` and `refreshToken`, with `expiresAt` = connect time +
 *   10 years and `refresh_expires_at` NULL (no expiry line, no reminder). The second slot is only
 *   what `markReconnect` compares (`fixedAccessTokens` marks with the refused token,
 *   src/oauth/fixed-token.ts), so the compare-and-set above works unchanged; it is never sent
 *   anywhere (`accessTokens` is built only for the three refresh-token types). Nothing writes a
 *   pCloud set but the connect and the reconnect: the fixed token source never saves.
 *
 * Nothing here logs; errors carry no token.
 */
import { getOAuthToken, markReconnect as markRow, putOAuthToken } from "../db/oauth.js";
import { open, seal, type AppKeys } from "../secrets.js";
import type { StoredTokens, TokenStore } from "./tokens.js";

export const tokenAad = (remoteId: string) => `oauth-token:${remoteId}`;

/**
 * A sealed StoredTokens of `remoteId` (also what the connect and reconnect rows hold): the four
 * token fields only, never `refreshExpiresAt` (a column of its own).
 */
export function sealTokens(keys: AppKeys, remoteId: string, t: StoredTokens): Promise<string> {
  const sealed: StoredTokens = { accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt, origin: t.origin };
  return seal(keys.credentialKey, sealed, tokenAad(remoteId));
}

/**
 * `refreshExpiresAt` absent, null or a safe integer: the three forms a StoredTokens may carry.
 * `sealTokens` never seals the key, so an opened value has none; the check still accepts the
 * three forms so the guard matches the type (a set built in memory by `renew` carries it), and a
 * value that somehow holds a malformed one is refused like any other malformed set.
 */
const refreshExpiryForm = (v: unknown) => v === undefined || v === null || (typeof v === "number" && Number.isSafeInteger(v));

function isStoredTokens(v: unknown): v is StoredTokens {
  if (typeof v !== "object" || v === null) return false;
  const t = v as Record<string, unknown>;
  return (
    typeof t.accessToken === "string" &&
    (t.refreshToken === null || typeof t.refreshToken === "string") &&
    typeof t.expiresAt === "number" &&
    Number.isSafeInteger(t.expiresAt) &&
    typeof t.origin === "string" &&
    refreshExpiryForm(t.refreshExpiresAt)
  );
}

/** The token set a sealed value holds, or null when it does not open or is not one. */
async function openTokens(keys: AppKeys, remoteId: string, sealed: string): Promise<StoredTokens | null> {
  try {
    const t = await open<unknown>(keys.credentialKey, sealed, tokenAad(remoteId));
    return isStoredTokens(t) ? t : null;
  } catch {
    return null;
  }
}

/** Attempts of `markReconnect` when the row changes between reading and writing it. */
const MARK_ATTEMPTS = 2;

/** The D1-backed TokenStore of one remote: seals with keys.credentialKey under AAD `oauth-token:<remoteId>`. */
export function d1TokenStore(db: D1Database, keys: AppKeys, remoteId: string): TokenStore {
  return {
    async load(): Promise<StoredTokens | null> {
      const row = await getOAuthToken(db, remoteId);
      if (row === null || row.tokenSealed === null) return null; // a flag-only row holds no token
      return openTokens(keys, remoteId, row.tokenSealed);
    },

    async save(t: StoredTokens): Promise<void> {
      const now = Date.now();
      const opts = t.refreshExpiresAt === undefined ? {} : { refreshExpiresAt: t.refreshExpiresAt };
      await putOAuthToken(db, remoteId, await sealTokens(keys, remoteId, t), t.expiresAt, now, opts);
    },

    async markReconnect(why, rejectedRefreshToken): Promise<void> {
      for (let attempt = 1; attempt <= MARK_ATTEMPTS; attempt++) {
        const row = await getOAuthToken(db, remoteId);
        if (row === null || row.tokenSealed === null) {
          // Nothing stored: the config's refresh token was the one refused. Flags only while no
          // token row has appeared (a reconnect always writes one).
          await markRow(db, remoteId, why, null, Date.now());
          return;
        }
        const stored = await openTokens(keys, remoteId, row.tokenSealed);
        // An unreadable row is no usable token: the config's was refused, as with nothing stored.
        if (stored !== null && stored.refreshToken !== rejectedRefreshToken) return; // a newer token is stored
        if (await markRow(db, remoteId, why, row.tokenSealed, Date.now())) return;
        // The row changed between the read and the write: read and compare once more.
      }
    },
  };
}
