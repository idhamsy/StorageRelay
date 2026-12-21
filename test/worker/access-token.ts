// Mints Cloudflare Access JWTs for the workerd tests.
import { env } from "cloudflare:workers";
import { SignJWT, importJWK, type CryptoKey } from "jose";

export interface TokenOptions {
  email?: string;
  /** Defaults to `https://<ACCESS_TEAM_DOMAIN>`. */
  iss?: string;
  /** Defaults to ACCESS_AUD. */
  aud?: string;
  /** Seconds since the epoch; defaults to an hour from now. */
  exp?: number;
  /** Defaults to the fake Access team's key (served at access.fake.test). */
  key?: CryptoKey;
  kid?: string;
}

let fakeTeamKey: Promise<CryptoKey> | undefined;

function teamKey(): Promise<CryptoKey> {
  fakeTeamKey ??= importJWK(env.TEST_ACCESS_PRIVATE_JWK, "RS256") as Promise<CryptoKey>;
  return fakeTeamKey;
}

/** An RS256 Access token; without options it is valid for the Worker under test. */
export async function accessToken(opts: TokenOptions = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  // The default address is the same address as TEST_USER in second-user.ts (not imported from
  // there: that would pull src/index.js into every worker test that mints a token).
  const jwt = new SignJWT(opts.email === undefined ? { email: "alice@example.com" } : { email: opts.email })
    .setProtectedHeader({ alg: "RS256", kid: opts.kid ?? env.TEST_ACCESS_PRIVATE_JWK.kid })
    .setIssuer(opts.iss ?? `https://${env.ACCESS_TEAM_DOMAIN}`)
    .setAudience(opts.aud ?? env.ACCESS_AUD ?? "")
    .setIssuedAt(now - 60)
    .setExpirationTime(opts.exp ?? now + 3600);
  return jwt.sign(opts.key ?? (await teamKey()));
}

/** A request to the Worker carrying a valid Access token in `Cf-Access-Jwt-Assertion`. */
export async function authedRequest(url: string, init: RequestInit = {}): Promise<Request> {
  const headers = new Headers(init.headers);
  headers.set("Cf-Access-Jwt-Assertion", await accessToken());
  return new Request(url, { ...init, headers });
}
