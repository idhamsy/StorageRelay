/**
 * The token source of a pCloud remote (pCloud plan R3): a fixed token, never refreshed.
 *
 * - `get()` answers the config's token while it is not rejected. After `reject(token)` of the
 *   token it holds, the next `get()` loads the store once: when the store holds another token
 *   that this instance has not rejected (a reconnect landed after this instance read its
 *   config), that one is held and answered. Otherwise the remote is marked
 *   (`store.markReconnect("revoked", <the refused token>)`: the store flags it only while its
 *   stored set still holds that token, R3's second slot, src/oauth/store.ts) and the one
 *   `connectFatal("AuthFailed", "pcloud authorization expired — reconnect the remote")` object is
 *   thrown, to every caller and on every later call: the run ends with the reconnect message
 *   instead of failing item after item.
 * - Concurrent calls share one load and one mark. A second reject of the same token changes
 *   nothing (the remote is marked once). After the error, no call loads the store again.
 * - A failing mark (the remote was deleted: a foreign-key error; D1 busy) is swallowed, so it
 *   never hides the auth error, and tried once more on the next call (the rule `accessTokens`
 *   has, src/oauth/tokens.ts).
 * - Nothing here fetches, saves or logs, and no error carries a token.
 */
import { connectFatal, type ConnectFatalError } from "../providers/types.js";
import type { AccessTokens, TokenStore } from "./tokens.js";

/** What a refused pCloud token ends the run with. */
export const PCLOUD_AUTH_EXPIRED = "pcloud authorization expired — reconnect the remote";

/** How many rejected tokens an instance remembers (a step sees one or two). */
const MAX_REJECTED = 16;

/** The fixed token source of one pCloud provider instance; `token` is the config's. See the module comment. */
export function fixedAccessTokens(token: string, store: TokenStore): AccessTokens {
  /** The token this instance answers: the config's, or a newer one found in the store after a reject. */
  let held = token;
  const rejected = new Set<string>();
  /** The one connect-fatal error, once a refused token was not replaced by the store. */
  let authError: ConnectFatalError | null = null;
  /** The token whose mark failed once: marked again on the next call. */
  let markRetry: string | null = null;
  /** The load (and mark) in flight, shared by concurrent callers. */
  let pending: Promise<string> | null = null;

  async function mark(refused: string, retryLater: boolean): Promise<void> {
    try {
      await store.markReconnect("revoked", refused);
      markRetry = null;
    } catch {
      // The remote may be gone (foreign-key error) or D1 busy: the auth error is what matters.
      markRetry = retryLater ? refused : null;
    }
  }

  const usable = (t: string) => t !== "" && !rejected.has(t);

  /** The one load after a reject: a newer stored token, or the mark and the error. */
  async function replace(): Promise<string> {
    const stored = await store.load();
    if (stored !== null && usable(stored.accessToken)) {
      held = stored.accessToken;
      return held;
    }
    authError ??= connectFatal("AuthFailed", PCLOUD_AUTH_EXPIRED);
    // `held`, not the token a caller rejected: they are the same, since adapters only reject what get() answered.
    await mark(held, true);
    throw authError;
  }

  /** Every call after the error: the same object, after the mark that failed once is tried again. */
  async function refused(error: ConnectFatalError): Promise<string> {
    if (markRetry !== null) await mark(markRetry, false);
    throw error;
  }

  return {
    get(): Promise<string> {
      if (authError === null && usable(held)) return Promise.resolve(held);
      if (pending !== null) return pending;
      const p = authError === null ? replace() : refused(authError);
      pending = p;
      const clear = () => {
        if (pending === p) pending = null;
      };
      p.then(clear, clear);
      return p;
    },
    reject(t: string): void {
      if (t === "" || rejected.has(t)) return;
      rejected.add(t);
      if (rejected.size > MAX_REJECTED) rejected.delete(rejected.values().next().value as string);
    },
  };
}
