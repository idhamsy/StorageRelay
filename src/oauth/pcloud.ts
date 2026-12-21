/**
 * pCloud's OAuth code exchange and its two regions (pCloud plan R1, R2; Task 2).
 *
 * - The region (R1): `"us"` (`api.pcloud.com`, `locationid` 1) or `"eu"` (`eapi.pcloud.com`,
 *   `locationid` 2). The callback's `hostname` and `locationid` are untrusted input: they are
 *   only ever compared with the constants of the two regions and turned into `"us"` or `"eu"`
 *   (`pcloudRegionOf`); no host name from a request or an answer is ever used as an origin. A
 *   token is only ever sent to `PCLOUD_API_ORIGIN[region]`.
 * - The exchange (R2, `exchangePcloudCode`): `POST <origin>/oauth2_token` with exactly
 *   `client_id`, `client_secret` and `code` as a form (never a GET: the secret would be in a
 *   URL), under the request rules of `tokenRequest` (src/oauth/tokens.ts): TOKEN_TIMEOUT_MS for
 *   the answer and its body, `redirect: "manual"`, the body read bounded
 *   (TOKEN_RESPONSE_LIMIT), a timeout is `Transient("… timed out")`, no cause kept. It is sent
 *   through `uncachedFetch` over `deps.fetch`, as `tokenRequest` does (a POST passes the
 *   wrapper unchanged; no request of this module can reach a fetch that is not wrapped).
 * - The answer: HTTP 429 → RateLimited; 408 and 5xx → Transient; any other status that is not
 *   2xx → Fatal (a 3xx included: `redirect: "manual"`). A body that is not JSON (or not an
 *   object) → Fatal. `result` 0 with a non-empty string `access_token`, `token_type` "bearer"
 *   in any case and a `userid` that is a positive whole number → the token and the account id.
 *   `userid` was measured (G3); `uid`, the docs' name, is read only when `userid` is absent.
 *   The id is read as text, never through a JavaScript number (R5: it may be over 2^53): the
 *   answer is parsed by `parsePcloudJson` (src/providers/pcloud-json.ts), the app's one reader of
 *   pCloud's ids. `result` 4000–4999 → RateLimited, 5000–5999 → Transient (R6); any other
 *   non-zero `result` → Fatal with code `r<result>` and the HTTP status: a wrong secret is HTTP
 *   200 `result` 2093 (`r2093`), a used or expired code HTTP 200 `result` 2074 (`r2074`), as Gate
 *   0 recorded them (G3).
 *
 * Secret hygiene: no code, secret or token reaches an error, and nothing here logs. Errors name
 * the operation, the HTTP status and `r<result>` only; pCloud's `error` text is never read.
 */
import { boundedText, parseRetryAfter, uncachedFetch } from "../providers/http.js";
import { parsePcloudJson } from "../providers/pcloud-json.js";
import { Fatal, RateLimited, Transient, type ProviderError } from "../providers/types.js";
import { TOKEN_RESPONSE_LIMIT, TOKEN_TIMEOUT_MS, requestFailed, unlessAborted, type TokenDeps } from "./tokens.js";

export type PcloudRegion = "us" | "eu";

/** The only two origins a pCloud token is ever sent to. */
export const PCLOUD_API_ORIGIN: Readonly<Record<PcloudRegion, string>> = Object.freeze({
  us: "https://api.pcloud.com",
  eu: "https://eapi.pcloud.com",
});

/** The callback's `hostname` of each region: exact and lower case. */
const REGION_HOST: Readonly<Record<PcloudRegion, string>> = Object.freeze({ us: "api.pcloud.com", eu: "eapi.pcloud.com" });
/** The callback's `locationid` of each region: exact digits, no sign, no leading zero. */
const REGION_LOCATION: Readonly<Record<PcloudRegion, string>> = Object.freeze({ us: "1", eu: "2" });
const REGIONS: readonly PcloudRegion[] = Object.freeze(["us", "eu"]);

/**
 * The region the OAuth callback names (R1): both parameters absent → "us" (the documented
 * default host); each one present must name a known region and the two must agree; anything else
 * (an unknown host or id, a host and an id of different regions, an empty value) → null. Never a
 * host name out: the result is one of the two constants or null.
 */
export function pcloudRegionOf(hostname: string | undefined, locationid: string | undefined): PcloudRegion | null {
  if (hostname === undefined && locationid === undefined) return "us";
  const byHost = hostname === undefined ? undefined : (REGIONS.find((r) => REGION_HOST[r] === hostname) ?? null);
  const byLocation = locationid === undefined ? undefined : (REGIONS.find((r) => REGION_LOCATION[r] === locationid) ?? null);
  if (byHost === null || byLocation === null) return null;
  if (byHost !== undefined && byLocation !== undefined && byHost !== byLocation) return null;
  return byHost ?? byLocation ?? null;
}

/** True when `region` is one of the two regions (a value read from outside the type is checked here). */
const isRegion = (region: unknown): region is PcloudRegion => typeof region === "string" && REGIONS.includes(region as PcloudRegion);

/** A positive whole number, as decimal text without a leading zero. */
const POSITIVE_WHOLE = /^[1-9][0-9]*$/;

/** A non-zero `result` of the exchange (R6's rows for 4xxx and 5xxx; any other → Fatal `r<result>`). */
function refusal(op: string, status: number, result: number): ProviderError {
  const code = `r${result}`;
  const message = `${op} failed: HTTP ${status} (${code})`;
  if (result >= 4000 && result <= 4999) return new RateLimited(message, null, { status, code });
  if (result >= 5000 && result <= 5999) return new Transient(message, { status, code });
  return new Fatal(message, { status, code });
}

/** The token and the account id of an exchange answer's body (read bounded already), or the error. */
function readAnswer(text: string, op: string, status: number): { accessToken: string; userId: string } {
  const invalid = () => new Fatal(`${op} failed: the response is not a token response`);
  let body: unknown;
  try {
    body = parsePcloudJson(text);
  } catch {
    throw invalid();
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw invalid();
  const b = body as Record<string, unknown>;
  const result = b.result;
  if (typeof result !== "number" || !Number.isSafeInteger(result)) throw invalid();
  if (result !== 0) throw refusal(op, status, result);
  const accessToken = b.access_token;
  const tokenType = b.token_type;
  // `userid` as measured (G3); the docs' `uid` only when `userid` is absent.
  const id = Object.hasOwn(b, "userid") ? b.userid : b.uid;
  if (typeof accessToken !== "string" || accessToken === "") throw invalid();
  if (typeof tokenType !== "string" || tokenType.toLowerCase() !== "bearer") throw invalid();
  if (typeof id !== "string" || !POSITIVE_WHOLE.test(id)) throw invalid();
  return { accessToken, userId: id };
}

/**
 * POST form { client_id, client_secret, code } to `<origin>/oauth2_token` (R2), at the origin of
 * `region` only. See the module comment for what each answer becomes. A region that is not one of
 * the two is Fatal before any request.
 */
export async function exchangePcloudCode(
  c: { clientId: string; clientSecret: string },
  region: PcloudRegion,
  code: string,
  deps: TokenDeps = {},
): Promise<{ accessToken: string; userId: string }> {
  if (!isRegion(region)) throw new Fatal("pcloud: the region is not valid");
  const op = "pcloud token request";
  // Through uncachedFetch, as every storage and OAuth request; a POST goes on without a cache mode.
  const doFetch = uncachedFetch(deps.fetch);
  const url = `${PCLOUD_API_ORIGIN[region]}/oauth2_token`;
  const form = new URLSearchParams({ client_id: c.clientId, client_secret: c.clientSecret, code });
  // A timeout is told by this signal (as in tokenRequest); the timer is cleared when the request ends.
  const timeout = new AbortController();
  const signal = timeout.signal;
  const timer = setTimeout(() => timeout.abort(), deps.timeoutMs ?? TOKEN_TIMEOUT_MS);
  try {
    let res: Response;
    try {
      const answer = doFetch(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: form.toString(),
        redirect: "manual",
        signal,
      });
      res = await unlessAborted(answer, signal, (late) => {
        late.body?.cancel().catch(() => {});
      });
    } catch {
      throw requestFailed(op, signal);
    }
    const status = res.status;
    if (status < 200 || status >= 300) {
      await res.body?.cancel().catch(() => {});
      const message = `${op} failed: HTTP ${status}`;
      const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
      if (status === 429) throw new RateLimited(message, retryAfterMs, { status });
      if (status === 408 || status >= 500) throw new Transient(message, { status, retryAfterMs });
      throw new Fatal(message, { status });
    }
    let text: string;
    try {
      text = await unlessAborted(boundedText(res, op, TOKEN_RESPONSE_LIMIT), signal);
    } catch (e) {
      if (e instanceof Fatal) throw e;
      throw requestFailed(op, signal);
    }
    return readAnswer(text, op, status);
  } finally {
    clearTimeout(timer);
  }
}
