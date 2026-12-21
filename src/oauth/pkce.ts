/**
 * PKCE (RFC 7636, S256 only) and the connect flow's state (D3). WebCrypto only.
 *
 * - The verifier and the state are each 32 random bytes, base64url without padding (43
 *   characters: inside RFC 7636's 43–128).
 * - D1 never holds the state itself, only `stateHash(state)`; the verifier lives in the sealed
 *   draft. Single use, the 10-minute expiry and the actor binding are enforced by
 *   `takeOAuthState` (src/db/oauth.ts) and the callback (Task 9).
 */

const encoder = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function hexOf(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

/** `bytes` random bytes (default 32, at least 16), base64url without padding. */
export function randomToken(bytes = 32): string {
  if (!Number.isSafeInteger(bytes) || bytes < 16 || bytes > 96) throw new RangeError("randomToken: 16 to 96 bytes");
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** The S256 code challenge: base64url(SHA-256(ASCII verifier)), no padding. */
export async function challengeOf(verifier: string): Promise<string> {
  return base64url(await sha256(verifier));
}

/** Hex SHA-256 of the state: the `oauth_states` key, and part of the draft's AAD. */
export async function stateHash(state: string): Promise<string> {
  return hexOf(await sha256(state));
}
