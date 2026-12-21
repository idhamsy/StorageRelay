/**
 * /api/oauth: connecting a Google Drive, OneDrive, Dropbox or pCloud remote (Plan 3C D1–D7; the
 * Dropbox plan's Task 7; the pCloud plan's Task 7). Behind Access like every route. Every branch on
 * the type is an exhaustive `switch` whose `default` takes a `never` (`unknownProvider`): no arm
 * stands for "the other provider", so a Dropbox or pCloud client, secret or token can never take
 * Google's or Microsoft's path. A Dropbox or pCloud connect form takes no `tenant` and no
 * `encodeNames: true` (400 invalid_config; neither has a name set).
 *
 * pCloud (the pCloud plan's R1 to R3, R20) differs from the three refresh-token types in the arms
 * of those switches only: its authorize URL has no scope and no challenge (the draft's verifier is
 * still made and sealed, and simply not sent); its callback reads the region from the query's
 * `hostname` and `locationid` (`pcloudRegionOf`: both absent → "us"; one present and empty, unknown
 * or disagreeing → `provider` before any request), exchanges the code at that region's origin
 * (`exchangePcloudCode`: no scope check, no refresh token), and reads the account with
 * `POST <region origin>/userinfo` (`result` 0, `userid` as decimal text equal to the exchange's,
 * `email`; anything else → `provider`). The token is fixed: the config holds it as `accessToken`
 * with the region, the `userId` and the shown `account`, and the token row holds it in both slots
 * (`expiresAt` = now + PCLOUD_TOKEN_SPAN_MS, `refresh_expires_at` NULL, `origin` its
 * `tokenOrigin`). A reconnect must match the stored `userId`, `region` and client id. Nothing here
 * ends a pCloud token (R20: pCloud has no way for the app to): a reconnect and a delete send pCloud
 * nothing beyond the connect's own two requests. After a delete the token stays valid at pCloud;
 * a sign-in ends, at pCloud, the earlier token of the same app and account (R22: one live token
 * for each), also when another remote held it, and nothing here marks that remote: its next run
 * or Test finds the refusal. Neither
 * the connect nor anything here can tell whether the app was granted write access (both requests
 * only read): such an app connects and fails at its first write.
 *
 * `POST /start` (JSON, behind the CSRF guard):
 * - `{ type, name, config: { clientId, clientSecret, tenant?, encodeNames? } }` connects a new
 *   remote; `encodeNames` (a boolean, absent → false; anything else → 400 invalid_config) travels
 *   in the sealed draft and is written by the callback;
 * - `{ type, name, appFrom, config?: { encodeNames? } }` connects a new remote with the OAuth app
 *   of the existing remote `appFrom` (same type only): the Worker opens that remote's sealed
 *   config and copies its client id, client secret and (OneDrive) tenant into the sealed draft,
 *   so the secret never reaches the browser. A sealed config is bound to `remote:<id>` and cannot
 *   be copied as-is; the callback seals the copied values into the new remote as for a typed
 *   client. The copy is independent: nothing links the two remotes, so deleting or reconnecting
 *   the source later changes nothing in the new one. `appFrom` together with a `clientId`,
 *   `clientSecret` or `tenant` is refused (Ruling R3: the tenant is the source's), as is
 *   `appFrom` on a reconnect;
 * - `{ remoteId, config?: { clientSecret }, sameApp? }` reconnects one: the type, the client id and
 *   the tenant come from the stored config, and the stored client secret is kept when none is
 *   sent. The stored `encodeNames` is kept: a reconnect never changes it (a sent one is ignored).
 *   `sameApp` (absent or false: off; true: on; anything else → 400 invalid_config; ignored
 *   without a sent `clientSecret`, so only a newly typed secret is ever shared; ignored on a
 *   connect) travels in the sealed draft: once the callback's exchange has proved the client
 *   secret and the reconnect is written, that secret is also written into the other remotes of
 *   the same type and client id (`shareClientSecret`, Ruling R7: each opened and sealed again
 *   under its own AAD, audited `remote.client_secret` per remote changed; refresh tokens,
 *   accounts and tenants stay, and only a `client_rejected` flag is cleared). A failure there
 *   never fails or undoes the reconnect.
 * It makes a state and a PKCE verifier (32 random bytes each), stores only the state's SHA-256,
 * the Access identity and the sealed draft (client id and secret, verifier, name or remote id, and
 * the redirect URI computed from this request's origin; AAD `oauth-state:<state hash>`), audits
 * `oauth.start` (and, with `appFrom`, `oauth.app_reuse` with the source remote's id as target),
 * and answers `{ authorizeUrl }`. Nothing secret is echoed or logged.
 *
 * `GET /callback/:type` (gdrive | onedrive | dropbox | pcloud): the provider sends the browser here. The CSRF
 * guard's cross-site read refusal is lifted for exactly these paths (src/auth/security.ts); the state
 * replaces it: single use (`takeOAuthState` deletes the row), 10 minutes, made by the same Access
 * identity for the same provider on the same origin. A request with another method (HEAD, which
 * Hono hands to GET routes) answers 405 and acts on nothing. Every outcome of a GET is a 303 to
 * `/remotes?connected=<remoteId>` or `/remotes?oauth_error=<code>` with an empty body; the codes
 * are fixed (OAuthErrorCode), never provider text. A reconnect with `sameApp` adds
 * `&secret_updated=<n>` (the other remotes now holding the secret) and, when some could not be
 * changed, `&secret_failed=<m>`: counts only, never a name or a value. On success: the code is
 * exchanged with the stored verifier and redirect URI, the granted scope is checked, a refresh token is required
 * (pCloud: see above), the account is identified with the new access token (Drive `about.user`, Graph `/me/drive`,
 * Dropbox `users/get_current_account`: `account_id`, `email`, and a team account when the root
 * and home namespaces differ; pCloud `userinfo`), then the remote is created (`remote.connect`) or reconnected
 * (`remote.reconnect`: the same Drive account / OneDrive drive / Dropbox account / pCloud account and
 * region, and the same client id only), and the tokens are stored sealed in `oauth_tokens` with
 * their origin (src/oauth/tokens.ts D-1), with the refresh token's expiry the exchange reported
 * (`refresh_expires_at`, NULL when none) and `connected_at` = now (a new token generation), and
 * the person's kept sign-ins (below) are deleted.
 * Audit rows name the remote id only. A failed code exchange writes one log line, for every
 * provider: `console.warn("oauth exchange failed", { provider, status, error })`, where `status` is
 * the HTTP status or null and `error` the provider's code when it matches that provider's pattern:
 * for Drive, OneDrive and Dropbox the OAuth `error` code, `^[a-z_]{1,40}$` (already reduced to a
 * code by `exchangeCode`); for pCloud its `r<result>`, `^r[0-9]{1,16}$` (`r2093`, from
 * `exchangePcloudCode`; Task 7 review M-1: the other three keep their pattern exactly); else
 * "other" ("internal" for an error that is not a provider's). Never the description, a message,
 * the code, the verifier, the client id, the secret or the redirect URI (the Dropbox plan's
 * re-review I3; Gate A reads it).
 *
 * A failed sign-in is kept for one retry (Ruling R1–R5). When the callback fails after it opened
 * the draft and checked its bindings (actor, provider, redirect URI), with any code but `state`,
 * `remote_gone` and `name_taken` (NOT_KEPT: a retry would be refused at once, or the draft is not
 * to be trusted), it rebuilds a *start request* from the draft (`keptStart`: a typed connect keeps
 * its client id, client secret, tenant, name and `encodeNames`; a connect with `appFrom` keeps the
 * source's id and no secret; a reconnect keeps its remote id, its typed secret only if one was
 * typed, and `sameApp`; never the verifier, the redirect URI or the state), seals it with the
 * request's origin under a new retry token (32 random bytes, unrelated to the state; D1 holds only
 * its SHA-256: `oauth_states` row `retry:<hash>`, AAD `oauth-retry:<hash>`, src/db/oauth.ts) for
 * 15 minutes (`OAUTH_RETRY_TTL_MS`), one per Access identity, audits `oauth.retry_kept` (target:
 * the remote id of a reconnect, else null), and the error redirect becomes
 * `/remotes?oauth_error=<code>&retry=<token>`. Keeping, and its audit, never change the outcome:
 * a failure there is logged by error class only and the redirect goes without `retry`.
 *
 * `POST /retry` `{ retry: <token> }` (JSON, behind the CSRF guard): takes the kept request (single
 * use: deleted by the read, whatever follows), only for the Access identity and the origin of the
 * failed sign-in and within its 15 minutes, and runs it through the same code as `/start`
 * (`begin`): every check of a start runs again (name taken, remote or `appFrom` source deleted or
 * unreadable, stored client changed) and refuses with the start's own error. It audits
 * `oauth.retry` instead of `oauth.start` (and `oauth.app_reuse` again with `appFrom`) and answers
 * `{ authorizeUrl }`. A token that is not a string, empty or too long → 400 invalid_config; a token
 * that names no live kept sign-in of this person on this origin → 404 `retry_gone`, one fixed text.
 * `POST /retry/discard` `{ retry: <token> }` deletes it (the Edit button): 204 with an empty body
 * whether or not one existed, audited `oauth.retry_discard` (target null) only when one went.
 * Neither route answers anything but `{ authorizeUrl }`, an empty 204 or a fixed error.
 */
import { Hono, type Context } from "hono";
import { audit } from "../db/audit.js";
import {
  dropOAuthRetries,
  OAUTH_RETRY_TTL_MS,
  OAUTH_STATE_TTL_MS,
  putOAuthRetry,
  putOAuthState,
  putOAuthToken,
  retryKey,
  takeOAuthRetry,
  takeOAuthState,
  type OAuthProviderType,
} from "../db/oauth.js";
import {
  getRemoteRow,
  insertRemote,
  isUnreadable,
  loadRemote,
  reconnectRemote,
  remoteNameTaken,
  shareClientSecret,
} from "../db/remotes.js";
import type { AppEnv } from "../env.js";
import { ApiError, errorClass } from "../http/errors.js";
import { exchangePcloudCode, PCLOUD_API_ORIGIN, pcloudRegionOf, type PcloudRegion } from "../oauth/pcloud.js";
import { challengeOf, randomToken, stateHash } from "../oauth/pkce.js";
import { authorizeUrl, redirectUri, scopeGranted, unknownProvider, type OAuthClient } from "../oauth/providers.js";
import { sealTokens } from "../oauth/store.js";
import { exchangeCode, tokenOrigin, type StoredTokens, type TokenSet } from "../oauth/tokens.js";
import type { DropboxConfig } from "../providers/dropbox.js";
import { boundedText, HEADERS_TIMEOUT_MS, headersWithin, uncachedFetch } from "../providers/http.js";
import { boundedJson } from "../providers/json-http.js";
import { parsePcloudJson } from "../providers/pcloud-json.js";
import { isOAuthType, optionalEncodeNames, validateOAuthClient, type OAuthType, type RemoteConfig } from "../providers/registry.js";
import { ProviderError } from "../providers/types.js";
import { getAppKeys, open, seal, type AppKeys } from "../secrets.js";
import { validateName } from "./remotes.js";

/** The fixed codes of `/remotes?oauth_error=<code>`. */
export type OAuthErrorCode =
  | "denied"
  | "state"
  | "exchange"
  | "scope_missing"
  | "no_refresh_token"
  | "account_mismatch"
  | "remote_gone"
  | "name_taken"
  | "provider"
  // A reconnect whose write lost every compare-and-set (the remote was changed meanwhile, each try).
  | "conflict"
  | "internal";

/** What the sealed state row carries from start to callback. */
interface Draft {
  v: 1;
  type: OAuthType;
  /** A new remote's name (connect), or absent. */
  name?: string;
  /** The remote being reconnected, or absent. */
  remoteId?: string;
  clientId: string;
  clientSecret: string;
  tenant?: string;
  /** Connect only: the new remote's name encoding option (absent → off). */
  encodeNames?: boolean;
  /** Reconnect only: also write the proven client secret into the other remotes of the app (absent → off). */
  sameApp?: boolean;
  /** Connect only: the remote whose client was copied (`appFrom`), so a retry copies it again. */
  appFrom?: string;
  /** Reconnect only: the client secret was typed for this sign-in (absent → the stored one). */
  secretTyped?: boolean;
  verifier: string;
  redirectUri: string;
}

/** A start request rebuilt from a failed sign-in's draft (Ruling R3), bound to the origin it failed on. */
interface Kept {
  v: 1;
  origin: string;
  start: Record<string, unknown>;
}

/** Who the new tokens belong to. */
type Identity =
  | { type: "gdrive"; account: string; accountId: string }
  | { type: "onedrive"; account: string; driveId: string; driveType: "personal" | "business" | "documentLibrary" }
  | { type: "dropbox"; account: string; accountId: string; team: boolean }
  | { type: "pcloud"; account: string; userId: string; region: PcloudRegion };

const draftAad = (hash: string) => `oauth-state:${hash}`;
const retryAad = (hash: string) => `oauth-retry:${hash}`;
/**
 * The callback failures after which nothing is kept (Ruling R4). "state" is here because it can
 * be thrown after the binding checks too (a reconnect's `edit()`: the draft's client ID is not
 * the stored one).
 */
const NOT_KEPT: ReadonlySet<OAuthErrorCode> = new Set(["state", "remote_gone", "name_taken"]);
/** Longest `state` / `code` query value read; anything longer is not ours / not a code. */
const MAX_STATE_LENGTH = 256;
const MAX_CODE_LENGTH = 4096;
/** Longest `appFrom` read: remote ids are UUIDs. */
const MAX_REMOTE_ID_LENGTH = 64;
/** Most bytes of an identity answer read. */
const IDENTITY_LIMIT = 64 * 1024;
const MAX_ACCOUNT_LENGTH = 320;
const DRIVE_TYPES = new Set(["personal", "business", "documentLibrary"]);
/**
 * How far ahead a pCloud token row's `expiresAt` is set (R3: 10 years). A pCloud token is fixed and
 * pCloud reports no expiry, so this only keeps the store's "expires later" rule out of the way;
 * `refresh_expires_at` stays NULL, so no expiry is shown or reminded of.
 */
export const PCLOUD_TOKEN_SPAN_MS = 10 * 365 * 86_400_000;
/** pCloud's account id (R5): decimal text without a leading zero, as `exchangePcloudCode` checks it. */
const PCLOUD_USERID = /^[1-9][0-9]*$/;

/** The account shown for a OneDrive whose owner has neither an email nor a display name. */
const NO_OWNER_LABEL = "OneDrive";
/** Dropbox's identity route (POST, the body `null`), on its fixed API origin. */
const DROPBOX_ACCOUNT_URL = "https://api.dropboxapi.com/2/users/get_current_account";

/**
 * Test seams; production never changes them. `identifyHeadersMs` lowers the identity request's
 * time limit for its response headers (HEADERS_TIMEOUT_MS, 2 min), so a test of a provider that
 * never answers is short. Live only in the test build (`__STORAGERELAY_TEST_SEAMS__` is true in
 * vitest.worker.config.ts; wrangler.jsonc defines it false).
 */
declare const __STORAGERELAY_TEST_SEAMS__: boolean;
interface OAuthTestHooks {
  identifyHeadersMs: number | null;
  reset(): void;
}
export const __testing: OAuthTestHooks = !__STORAGERELAY_TEST_SEAMS__
  ? Object.freeze({ identifyHeadersMs: null, reset() {} })
  : {
      identifyHeadersMs: null,
      reset() {
        this.identifyHeadersMs = null;
      },
    };

class CallbackError extends Error {
  /** The token of the kept request, when one was kept. */
  retry?: string;
  constructor(readonly code: OAuthErrorCode) {
    super(code);
    this.name = "CallbackError";
  }
}
const fail = (code: OAuthErrorCode) => new CallbackError(code);

/** The one answer of a retry token that names no live kept sign-in of this person on this origin. */
const retryGone = () => new ApiError(404, "retry_gone", "this sign-in can no longer be tried again — fill in the form and connect again");

async function readBody(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    body = undefined;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ApiError(400, "invalid_json", "request body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

const own = (obj: Record<string, unknown>, k: string): unknown => (Object.hasOwn(obj, k) ? obj[k] : undefined);

/** The client of a stored remote (its type, client id, secret and, for OneDrive, tenant); null for a type without one. */
function storedClientOf(r: RemoteConfig): { type: OAuthType; clientId: string; clientSecret: string; tenant?: string } | null {
  switch (r.type) {
    case "gdrive":
      return { type: "gdrive", clientId: r.config.clientId, clientSecret: r.config.clientSecret };
    case "onedrive":
      return { type: "onedrive", clientId: r.config.clientId, clientSecret: r.config.clientSecret, tenant: r.config.tenant };
    case "dropbox":
      return { type: "dropbox", clientId: r.config.clientId, clientSecret: r.config.clientSecret };
    case "pcloud":
      return { type: "pcloud", clientId: r.config.clientId, clientSecret: r.config.clientSecret };
    case "s3":
    case "webdav":
    case "sftp":
      return null;
    default:
      return unknownProvider(r);
  }
}

/**
 * What a connect form may carry beside the client, by type: the name encoding option (Dropbox and
 * pCloud have no name set) and the tenant ("ignored" for Google, as before; refused for Dropbox
 * and pCloud).
 */
function formRules(type: OAuthType): { encodeNames: boolean; tenant: "allowed" | "ignored" | "refused"; label: string } {
  switch (type) {
    case "gdrive":
      return { encodeNames: true, tenant: "ignored", label: "Google Drive" };
    case "onedrive":
      return { encodeNames: true, tenant: "allowed", label: "OneDrive" };
    case "dropbox":
      return { encodeNames: false, tenant: "refused", label: "Dropbox" };
    case "pcloud":
      return { encodeNames: false, tenant: "refused", label: "pCloud" };
    default:
      return unknownProvider(type);
  }
}

/**
 * The OAuth client of a draft. An exhaustive switch: no arm stands for "the other provider", so
 * a Dropbox app secret can only ever go to Dropbox's token endpoint, and a pCloud one only to
 * `exchangePcloudCode`.
 */
const clientOf = (d: Pick<Draft, "type" | "clientId" | "clientSecret" | "tenant">): OAuthClient => {
  switch (d.type) {
    case "gdrive":
      return { provider: "gdrive", clientId: d.clientId, clientSecret: d.clientSecret };
    case "onedrive":
      return { provider: "onedrive", clientId: d.clientId, clientSecret: d.clientSecret, tenant: d.tenant ?? "common" };
    case "dropbox":
      return { provider: "dropbox", clientId: d.clientId, clientSecret: d.clientSecret };
    case "pcloud":
      return { provider: "pcloud", clientId: d.clientId, clientSecret: d.clientSecret };
    default:
      return unknownProvider(d.type);
  }
};

/** The draft of a reconnect: the stored client, with a newly sent secret when there is one. */
async function reconnectDraft(
  c: Context<AppEnv>,
  keys: AppKeys,
  body: Record<string, unknown>,
): Promise<Omit<Draft, "verifier" | "redirectUri">> {
  // A reconnect keeps its own client; borrowing another remote's is for a new remote only.
  const appFrom = own(body, "appFrom");
  if (appFrom !== undefined && appFrom !== null) throw new ApiError(400, "invalid_config", "appFrom is only for a new remote");
  const sameApp = own(body, "sameApp");
  if (sameApp !== undefined && typeof sameApp !== "boolean") throw new ApiError(400, "invalid_config", "sameApp must be a boolean");
  const remoteId = own(body, "remoteId");
  if (typeof remoteId !== "string" || remoteId === "") throw new ApiError(400, "invalid_config", "remoteId is required");
  const row = await getRemoteRow(c.env.DB, remoteId);
  if (row === null) throw new ApiError(404, "not_found", "remote not found");
  if (!isOAuthType(row.type)) throw new ApiError(400, "invalid_config", "remoteId is not a remote connected with OAuth");
  let stored: RemoteConfig;
  try {
    stored = await loadRemote(c.env.DB, keys, remoteId);
  } catch (err) {
    if (isUnreadable(err)) {
      throw new ApiError(409, "remote_credentials_unreadable", "the stored settings cannot be read — delete the remote and connect it again");
    }
    throw err;
  }
  const client = storedClientOf(stored);
  if (client === null || client.type !== row.type) throw new ApiError(500, "internal", "remote type mismatch");
  let clientSecret = client.clientSecret;
  /** A new secret was sent: only such a secret is shared (`sameApp`), never the saved one. */
  let typed = false;
  const config = own(body, "config");
  if (config !== undefined && config !== null) {
    if (typeof config !== "object" || Array.isArray(config)) throw new ApiError(400, "invalid_config", "config must be an object");
    const sent = own(config as Record<string, unknown>, "clientSecret");
    if (sent !== undefined && sent !== null) {
      // The same rules as a connect form, with the stored client id and tenant.
      const base = { clientId: client.clientId, clientSecret: sent, ...(client.tenant === undefined ? {} : { tenant: client.tenant }) };
      clientSecret = validateOAuthClient(client.type, base).clientSecret;
      typed = true;
    }
  }
  return {
    v: 1,
    type: client.type,
    remoteId,
    clientId: client.clientId,
    clientSecret,
    ...(client.tenant === undefined ? {} : { tenant: client.tenant }),
    ...(sameApp === true && typed ? { sameApp: true } : {}),
    // A retry keeps the secret only when it was typed; otherwise it reads the stored one again.
    ...(typed ? { secretTyped: true } : {}),
  };
}

/**
 * The client of the remote `appFrom` names, for a new remote of `type`: its client id, client
 * secret and (OneDrive) tenant, read from the stored config. The secret goes only into the
 * sealed draft. A request that also sends a client id, secret or tenant is refused rather than
 * merged (Ruling R3: the tenant is the one the source remote proved). Every refusal is a fixed
 * text that names a field, never a value.
 */
async function reusedClient(
  c: Context<AppEnv>,
  keys: AppKeys,
  type: OAuthType,
  appFrom: unknown,
  rawConfig: unknown,
): Promise<{ client: OAuthClient; sourceId: string }> {
  if (typeof appFrom !== "string" || appFrom === "" || appFrom.length > MAX_REMOTE_ID_LENGTH) {
    throw new ApiError(400, "invalid_config", "appFrom must be the id of a remote");
  }
  if (rawConfig !== undefined && rawConfig !== null) {
    if (typeof rawConfig !== "object" || Array.isArray(rawConfig)) throw new ApiError(400, "invalid_config", "config must be an object");
    const cfg = rawConfig as Record<string, unknown>;
    for (const k of ["clientId", "clientSecret", "tenant"]) {
      const v = own(cfg, k);
      if (v !== undefined && v !== null) {
        throw new ApiError(400, "invalid_config", "appFrom cannot be combined with clientId, clientSecret or tenant");
      }
    }
  }
  const row = await getRemoteRow(c.env.DB, appFrom);
  if (row === null) throw new ApiError(400, "invalid_config", "appFrom is not one of your remotes");
  // Same type only: S3, WebDAV and SFTP have no client, and a Google client is not a Microsoft one.
  if (row.type !== type) throw new ApiError(400, "invalid_config", "appFrom must be a remote of the same type");
  let stored: RemoteConfig;
  try {
    stored = await loadRemote(c.env.DB, keys, appFrom);
  } catch (err) {
    if (isUnreadable(err)) {
      throw new ApiError(
        409,
        "remote_credentials_unreadable",
        "the stored settings of the chosen remote cannot be read — enter the client ID and secret instead",
      );
    }
    // Deleted between the two reads: the same answer as a remote that was never there.
    if (err instanceof ApiError && err.code === "not_found") throw new ApiError(400, "invalid_config", "appFrom is not one of your remotes");
    throw err;
  }
  // openStored checked the sealed type against the row's; checked again here.
  const source = storedClientOf(stored);
  if (source === null || source.type !== type) throw new ApiError(400, "invalid_config", "appFrom must be a remote of the same type");
  // The same rules and shape as a typed client: built from the stored values only.
  const base = {
    clientId: source.clientId,
    clientSecret: source.clientSecret,
    ...(source.tenant === undefined ? {} : { tenant: source.tenant }),
  };
  return { client: validateOAuthClient(type, base), sourceId: appFrom };
}

/** The draft of a connect; `appFrom` is the remote whose client was reused, or null for a typed client. */
async function connectDraft(
  c: Context<AppEnv>,
  keys: AppKeys,
  body: Record<string, unknown>,
): Promise<{ draft: Omit<Draft, "verifier" | "redirectUri">; appFrom: string | null }> {
  const type = own(body, "type");
  if (typeof type !== "string" || !isOAuthType(type)) {
    throw new ApiError(400, "invalid_config", 'type must be "gdrive", "onedrive", "dropbox" or "pcloud"');
  }
  const rules = formRules(type);
  const rawConfig = own(body, "config");
  if (!rules.encodeNames && optionalEncodeNames(rawConfig) === true) {
    throw new ApiError(400, "invalid_config", `encodeNames is not available for ${rules.label}`);
  }
  if (rules.tenant === "refused" && plainObject(rawConfig)) {
    const tenant = own(rawConfig, "tenant");
    if (tenant !== undefined && tenant !== null && tenant !== "") throw new ApiError(400, "invalid_config", `tenant is not used by ${rules.label}`);
  }
  const name = validateName(own(body, "name"));
  const rawAppFrom = own(body, "appFrom");
  let client: OAuthClient;
  let appFrom: string | null = null;
  if (rawAppFrom === undefined || rawAppFrom === null) {
    client = validateOAuthClient(type, own(body, "config"));
  } else {
    const reused = await reusedClient(c, keys, type, rawAppFrom, own(body, "config"));
    client = reused.client;
    appFrom = reused.sourceId;
  }
  const encodeNames = optionalEncodeNames(own(body, "config")) === true;
  if (await remoteNameTaken(c.env.DB, name)) throw new ApiError(409, "name_taken", "a remote with this name already exists");
  return {
    draft: {
      v: 1,
      type,
      name,
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      ...(client.tenant === undefined ? {} : { tenant: client.tenant }),
      encodeNames,
      // A retry copies the client from the source again rather than keeping its secret.
      ...(appFrom === null ? {} : { appFrom }),
    },
    appFrom,
  };
}

function isDraft(v: unknown): v is Draft {
  if (typeof v !== "object" || v === null) return false;
  const d = v as Record<string, unknown>;
  const optStr = (k: string) => d[k] === undefined || typeof d[k] === "string";
  return (
    d.v === 1 &&
    typeof d.type === "string" &&
    isOAuthType(d.type) &&
    typeof d.clientId === "string" &&
    typeof d.clientSecret === "string" &&
    typeof d.verifier === "string" &&
    typeof d.redirectUri === "string" &&
    optStr("name") &&
    optStr("remoteId") &&
    optStr("tenant") &&
    optStr("appFrom") &&
    (d.encodeNames === undefined || typeof d.encodeNames === "boolean") &&
    (d.sameApp === undefined || typeof d.sameApp === "boolean") &&
    (d.secretTyped === undefined || typeof d.secretTyped === "boolean") &&
    (typeof d.name === "string") !== (typeof d.remoteId === "string")
  );
}

/**
 * Pure: the start body a retry of `draft` sends through connectDraft / reconnectDraft (Ruling
 * R3). Each object is built by naming its fields; the verifier, the redirect URI and the state
 * never go in.
 * - A reconnect: its remote id, the client secret only when one was typed (otherwise the retry
 *   reads the stored one again, which may be newer), `sameApp` only when on.
 * - A connect with `appFrom`: the source's id and no secret (the retry copies it again).
 * - A typed connect: its client id, secret, (OneDrive) tenant, name and `encodeNames`. A draft
 *   sealed before `appFrom` was recorded in it reads as a typed connect (accepted, Ruling R3).
 */
function keptStart(draft: Draft): Record<string, unknown> {
  if (draft.remoteId !== undefined) {
    const start: Record<string, unknown> = { remoteId: draft.remoteId };
    // `sameApp` is only ever set with a typed secret (reconnectDraft), so it also means "typed" for
    // a draft sealed before `secretTyped` existed.
    if (draft.secretTyped === true || draft.sameApp === true) start.config = { clientSecret: draft.clientSecret };
    if (draft.sameApp === true) start.sameApp = true;
    return start;
  }
  const encodeNames = draft.encodeNames === true;
  if (draft.appFrom !== undefined) {
    return { type: draft.type, name: draft.name, appFrom: draft.appFrom, config: { encodeNames } };
  }
  const config: Record<string, unknown> = { clientId: draft.clientId, clientSecret: draft.clientSecret };
  // Only a OneDrive draft has a tenant (connectDraft and reconnectDraft set none for the others).
  if (draft.tenant !== undefined) config.tenant = draft.tenant;
  config.encodeNames = encodeNames;
  return { type: draft.type, name: draft.name, config };
}

const plainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function isKept(v: unknown): v is Kept {
  return plainObject(v) && v.v === 1 && typeof v.origin === "string" && plainObject(v.start);
}

/**
 * Seals and stores the kept request of a failed sign-in and audits `oauth.retry_kept`; the new
 * token, or null when it could not be kept. Never throws: a failure up to and including the
 * insert is logged by class and keeps nothing; a failed audit still returns the token (the row
 * exists).
 */
async function keep(c: Context<AppEnv>, keys: AppKeys, draft: Draft): Promise<string | null> {
  let token: string;
  try {
    // Made now, from fresh randomness: unrelated to the state, the verifier, the draft or the secret.
    token = randomToken();
    const hash = await stateHash(token);
    const kept: Kept = { v: 1, origin: new URL(c.req.url).origin, start: keptStart(draft) };
    const now = Date.now();
    await putOAuthRetry(
      c.env.DB,
      {
        stateHash: retryKey(hash),
        provider: draft.type,
        actor: c.var.actor,
        draftSealed: await seal(keys.credentialKey, kept, retryAad(hash)),
        expiresAt: now + OAUTH_RETRY_TTL_MS,
      },
      now,
    );
  } catch (err) {
    // The class only: a message could quote a statement or a value.
    console.error("oauth callback: keeping the sign-in failed:", errorClass(err));
    return null;
  }
  try {
    await audit(c.env.DB, c.var.actor, "oauth.retry_kept", draft.remoteId);
  } catch (err) {
    console.error("oauth callback: auditing the kept sign-in failed:", errorClass(err));
  }
  return token;
}

const shortString = (v: unknown): v is string => typeof v === "string" && v !== "" && v.length <= MAX_ACCOUNT_LENGTH;

/**
 * The account the new access token belongs to: Drive `about.user` (permissionId is the stable
 * id, the email is shown), Graph `/me/drive` (its id; the owner's email or name is shown), Dropbox
 * `users/get_current_account` (`account_id` is the stable id, the email is shown; a team account
 * when `root_info`'s root and home namespace ids differ), pCloud `POST <region origin>/userinfo`
 * (`result` 0; `userid`, read as decimal text by `parsePcloudJson`, is the stable id, the email is
 * shown). The token goes only to that provider's fixed API origin (pCloud: the origin of `region`,
 * the third argument, which only the pCloud arm reads); its response headers must arrive within
 * HEADERS_TIMEOUT_MS (`headersWithin`, one attempt: a provider that never answers ends as
 * Transient "timed out"). The body after the headers has no time limit, only the IDENTITY_LIMIT
 * size cap (`boundedJson`, or `boundedText` for pCloud), as for every bounded read in the
 * adapters. Any failure → "provider".
 */
async function identify(type: OAuthType, accessToken: string, region?: PcloudRegion): Promise<Identity> {
  switch (type) {
    case "gdrive": {
      const url = `https://www.googleapis.com/drive/v3/about?${new URLSearchParams({ fields: "user(emailAddress,permissionId)" })}`;
      const b = await identityAnswer("gdrive about", url, { headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" } });
      const user = b.user;
      if (typeof user !== "object" || user === null) throw fail("provider");
      const permissionId: unknown = (user as Record<string, unknown>).permissionId;
      const email: unknown = (user as Record<string, unknown>).emailAddress;
      if (!shortString(permissionId) || !shortString(email)) throw fail("provider");
      return { type, account: email, accountId: permissionId };
    }
    case "onedrive": {
      const url = "https://graph.microsoft.com/v1.0/me/drive?$select=id,driveType,owner";
      const b = await identityAnswer("onedrive drive", url, { headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" } });
      const driveId: unknown = b.id;
      const driveType: unknown = b.driveType;
      if (!shortString(driveId) || typeof driveType !== "string" || !DRIVE_TYPES.has(driveType)) throw fail("provider");
      const owner: unknown = b.owner;
      const user: unknown = typeof owner === "object" && owner !== null ? (owner as Record<string, unknown>).user : undefined;
      const ownerEmail: unknown = typeof user === "object" && user !== null ? (user as Record<string, unknown>).email : undefined;
      const ownerName: unknown = typeof user === "object" && user !== null ? (user as Record<string, unknown>).displayName : undefined;
      const account = shortString(ownerEmail) ? ownerEmail : shortString(ownerName) ? ownerName : NO_OWNER_LABEL;
      return { type, account, driveId, driveType: driveType as "personal" | "business" | "documentLibrary" };
    }
    case "dropbox": {
      const b = await identityAnswer("dropbox account", DROPBOX_ACCOUNT_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json", accept: "application/json" },
        body: "null",
      });
      const accountId: unknown = b.account_id;
      const email: unknown = b.email;
      if (!shortString(accountId) || !shortString(email)) throw fail("provider");
      const root: unknown = b.root_info;
      const rootNs: unknown = typeof root === "object" && root !== null ? (root as Record<string, unknown>).root_namespace_id : undefined;
      const homeNs: unknown = typeof root === "object" && root !== null ? (root as Record<string, unknown>).home_namespace_id : undefined;
      const team = typeof rootNs === "string" && typeof homeNs === "string" && rootNs !== homeNs;
      return { type, account: email, accountId, team };
    }
    case "pcloud": {
      // One of the two constants only (R1): a region that is not an own key of the table is refused before any request.
      if (region === undefined || !Object.hasOwn(PCLOUD_API_ORIGIN, region)) throw fail("provider");
      const b = await identityAnswer(
        "pcloud account",
        `${PCLOUD_API_ORIGIN[region]}/userinfo`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
          body: new URLSearchParams({ timeformat: "timestamp" }).toString(),
        },
        pcloudIdentityBody,
      );
      // A refusal is pCloud's `result` (Global Constraints): only 0 is an answer.
      if (b.result !== 0) throw fail("provider");
      const userId: unknown = b.userid;
      const email: unknown = b.email;
      if (typeof userId !== "string" || !PCLOUD_USERID.test(userId) || !shortString(email)) throw fail("provider");
      return { type, account: email, userId, region };
    }
    default:
      return unknownProvider(type);
  }
}

/** The body of an identity answer as JSON: `JSON.parse` of at most IDENTITY_LIMIT bytes (the default parser). */
const identityJson = (res: Response, op: string): Promise<unknown> => boundedJson<unknown>(res, op, IDENTITY_LIMIT);

/**
 * The body of pCloud's `userinfo` answer: at most IDENTITY_LIMIT bytes as text, parsed by
 * `parsePcloudJson`, so `userid` arrives as decimal text, never through a JavaScript number (R5).
 */
const pcloudIdentityBody = async (res: Response, op: string): Promise<unknown> => parsePcloudJson(await boundedText(res, op, IDENTITY_LIMIT));

/**
 * The one identity request: `redirect: "manual"`, its headers within the time limit, a 200 whose
 * body `parse` (default: `identityJson`) reads, bounded, into a JSON object; else "provider". The
 * parse runs inside the same `try`, so any failure of it is "provider" too.
 */
async function identityAnswer(
  op: string,
  url: string,
  init: RequestInit,
  parse: (res: Response, op: string) => Promise<unknown> = identityJson,
): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    const res = await headersWithin(op, __testing.identifyHeadersMs ?? HEADERS_TIMEOUT_MS, undefined, (signal) =>
      uncachedFetch()(url, { ...init, redirect: "manual", signal }),
    );
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      throw fail("provider");
    }
    body = await parse(res, op);
  } catch {
    throw fail("provider");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw fail("provider");
  return body as Record<string, unknown>;
}

/** What a reconnect with `sameApp` did to the other remotes of the app (counts only). */
interface Shared {
  updated: number;
  failed: number;
}

/**
 * The remote id the callback created or reconnected, and for a reconnect with `sameApp` what
 * sharing its client secret did; every refusal throws a CallbackError. A refusal after the
 * draft's binding checks, with a code not in NOT_KEPT, carries the token of the kept request
 * (`keep`) when one could be kept; any other error thrown there becomes `internal` (logged by
 * class). A success deletes the person's kept sign-ins (a failure there is ignored).
 */
async function callback(c: Context<AppEnv>, type: OAuthType, keys: AppKeys): Promise<{ id: string; shared?: Shared }> {
  const db = c.env.DB;
  const state = c.req.query("state");
  if (state === undefined || state === "" || state.length > MAX_STATE_LENGTH) throw fail("state");
  const hash = await stateHash(state);
  const row = await takeOAuthState(db, hash, Date.now()); // single use: the row is gone from here on
  if (row === null) throw fail("state");
  let opened: unknown;
  try {
    opened = await open<unknown>(keys.credentialKey, row.draftSealed, draftAad(hash));
  } catch {
    throw fail("state");
  }
  if (!isDraft(opened)) throw fail("state");
  const draft: Draft = opened;
  // Bound to the Access identity that started the flow, to this provider, and to this origin.
  // Nothing before this point is kept: until here there is no trusted draft.
  if (row.actor !== c.var.actor) throw fail("state");
  if (row.provider !== type || draft.type !== type) throw fail("state");
  if (draft.redirectUri !== redirectUri(new URL(c.req.url).origin, type)) throw fail("state");

  let done: { id: string; shared?: Shared };
  try {
    done = await signIn(c, type, keys, draft);
  } catch (err) {
    let out: CallbackError;
    if (err instanceof CallbackError) {
      out = err;
    } else {
      // The class only: a message could quote a request, a token or a path.
      console.error("oauth callback: failed:", errorClass(err));
      out = fail("internal");
    }
    if (!NOT_KEPT.has(out.code)) {
      const token = await keep(c, keys, draft);
      if (token !== null) out.retry = token;
    }
    throw out;
  }
  // Signed in: a kept sign-in of this person is of no more use (Ruling R5).
  await dropOAuthRetries(db, c.var.actor).catch(() => {});
  return done;
}

/** What a callback's exchange and identity check give the write (`exchange`). */
interface Exchanged {
  /** Who the new tokens belong to. */
  who: Identity;
  /**
   * The token the remote's config keeps: the refresh token of the three refresh-token types,
   * pCloud's fixed access token (R3).
   */
  configToken: string;
  /** The token row's sealed set. */
  stored: StoredTokens;
  /**
   * The token row's `refresh_expires_at`: the refresh token's expiry as the exchange reported it
   * (Google, for an app in Testing), or null (always for pCloud); never sealed with the tokens.
   */
  refreshExpiresAt: number | null;
}

/**
 * The code exchange and the identity check of a callback: an exhaustive switch on the type, so
 * pCloud's differences are its own arm (the pCloud plan's Global Constraints).
 * - Google, Microsoft, Dropbox: `exchangeCode` with the verifier and the redirect URI, the granted
 *   scope checked, a refresh token required, `identify`, the token row's origin from the refresh
 *   token.
 * - pCloud (R1 to R3): the region from the query's `hostname` and `locationid`, each read as
 *   `undefined` when absent (`get` answers null) so that one present and empty fails, before any
 *   request (`pcloudRegionOf` null → "provider"); `exchangePcloudCode` at that region's origin (no
 *   verifier, no redirect URI, no scope, no refresh token); `identify` at the same origin, whose
 *   `userid` must be the exchange's ("provider" otherwise); the fixed token in both slots of the
 *   token row, `expiresAt` = now + PCLOUD_TOKEN_SPAN_MS, `origin` its `tokenOrigin`, no refresh
 *   expiry.
 * A failed exchange writes the one log line (`exchangeFailure`) and is "exchange", for every type.
 */
async function exchange(c: Context<AppEnv>, type: OAuthType, draft: Draft, code: string): Promise<Exchanged> {
  const client = clientOf(draft);
  switch (type) {
    case "gdrive":
    case "onedrive":
    case "dropbox": {
      let tokens: TokenSet;
      try {
        tokens = await exchangeCode(client, { code, verifier: draft.verifier, redirectUri: draft.redirectUri });
      } catch (err) {
        // One line, for every provider (re-review I3): the type, the status, the OAuth `error` code.
        console.warn("oauth exchange failed", exchangeFailure(type, err));
        throw fail("exchange");
      }
      if (!scopeGranted(client, tokens.scope)) throw fail("scope_missing");
      const refreshToken = tokens.refreshToken;
      if (refreshToken === null) throw fail("no_refresh_token");
      const who = await identify(type, tokens.accessToken);
      return {
        who,
        configToken: refreshToken,
        stored: { accessToken: tokens.accessToken, refreshToken, expiresAt: tokens.expiresAt, origin: await tokenOrigin(refreshToken) },
        refreshExpiresAt: tokens.refreshExpiresAt ?? null,
      };
    }
    case "pcloud": {
      // Untrusted input (R1): only compared with the two regions' constants, never used as a host.
      const query = new URL(c.req.url).searchParams;
      const region = pcloudRegionOf(query.get("hostname") ?? undefined, query.get("locationid") ?? undefined);
      if (region === null) throw fail("provider");
      let got: { accessToken: string; userId: string };
      try {
        got = await exchangePcloudCode(client, region, code);
      } catch (err) {
        console.warn("oauth exchange failed", exchangeFailure(type, err));
        throw fail("exchange");
      }
      const who = await identify(type, got.accessToken, region);
      if (who.type !== "pcloud" || who.region !== region || who.userId !== got.userId) throw fail("provider");
      const accessToken = got.accessToken;
      return {
        who,
        configToken: accessToken,
        // R3: the fixed token in both slots, so the store's compare-and-set (markReconnect) works unchanged.
        stored: { accessToken, refreshToken: accessToken, expiresAt: Date.now() + PCLOUD_TOKEN_SPAN_MS, origin: await tokenOrigin(accessToken) },
        refreshExpiresAt: null,
      };
    }
    default:
      return unknownProvider(type);
  }
}

/** Everything the callback does after the draft's binding checks: exchange, checks, write. */
async function signIn(c: Context<AppEnv>, type: OAuthType, keys: AppKeys, draft: Draft): Promise<{ id: string; shared?: Shared }> {
  const db = c.env.DB;
  const error = c.req.query("error");
  if (error !== undefined) throw fail(error === "access_denied" ? "denied" : "provider");
  const code = c.req.query("code");
  if (code === undefined || code === "" || code.length > MAX_CODE_LENGTH) throw fail("exchange");

  const { who, configToken, stored, refreshExpiresAt } = await exchange(c, type, draft, code);

  if (draft.remoteId !== undefined) {
    const id = draft.remoteId;
    const { clientId, clientSecret } = draft;
    // Checked and built on the config stored at the time of the write (reconnectRemote reads it
    // again on each attempt), so an encodeNames flip landing in between is kept.
    const edit = (current: RemoteConfig): RemoteConfig => {
      // The draft was made from this remote's client (PUT never changes it); checked all the same.
      switch (current.type) {
        case "gdrive": {
          if (who.type !== "gdrive" || current.config.clientId !== clientId) throw fail("state");
          // The permission id is the account; its email may have changed (it is shown, so it is updated).
          if (current.config.accountId !== who.accountId) throw fail("account_mismatch");
          return { type: "gdrive", config: { ...current.config, clientSecret, refreshToken: configToken, account: who.account } };
        }
        case "onedrive": {
          if (who.type !== "onedrive" || current.config.clientId !== clientId) throw fail("state");
          if (current.config.driveId.toLowerCase() !== who.driveId.toLowerCase()) throw fail("account_mismatch");
          return {
            type: "onedrive",
            config: { ...current.config, clientSecret, refreshToken: configToken, account: who.account, driveType: who.driveType },
          };
        }
        case "dropbox": {
          if (who.type !== "dropbox" || current.config.clientId !== clientId) throw fail("state");
          // `account_id` is the account ("unique and stable"); its email and team membership are shown, so updated.
          if (current.config.accountId !== who.accountId) throw fail("account_mismatch");
          const c = current.config;
          const next: DropboxConfig = {
            clientId: c.clientId,
            clientSecret,
            refreshToken: configToken,
            accountId: c.accountId,
            account: who.account,
            ...(who.team ? { team: true as const } : {}),
          };
          return { type: "dropbox", config: next };
        }
        case "pcloud": {
          if (who.type !== "pcloud" || current.config.clientId !== clientId) throw fail("state");
          // R20: the same account in the same region (the token of one region is refused at the other's host).
          if (current.config.userId !== who.userId || current.config.region !== who.region) throw fail("account_mismatch");
          const c = current.config;
          // The token and the shown email are replaced; the client id, region and account id stay.
          return {
            type: "pcloud",
            config: { clientId: c.clientId, clientSecret, accessToken: configToken, region: c.region, userId: c.userId, account: who.account },
          };
        }
        case "s3":
        case "webdav":
        case "sftp":
          throw fail("state");
        default:
          return unknownProvider(current);
      }
    };
    const tokens = async () => ({ sealed: await sealTokens(keys, id, stored), expiresAt: stored.expiresAt, refreshExpiresAt });
    try {
      await reconnectRemote(db, keys, id, edit, tokens, c.var.actor);
    } catch (err) {
      if (err instanceof ApiError && err.code === "not_found") throw fail("remote_gone");
      // Every attempt lost to a concurrent edit (reconnectRemote's 409): reconnecting again works.
      if (err instanceof ApiError && err.code === "conflict") throw fail("conflict");
      throw err;
    }
    if (draft.sameApp !== true) return { id };
    // Only now: the exchange above proved `clientSecret` with this client id, and the reconnect
    // is written. Nothing here fails or undoes it; the notice says how many were changed.
    let shared: Shared = { updated: 0, failed: 0 };
    try {
      shared = await shareClientSecret(db, keys, { type, clientId, clientSecret, except: id }, c.var.actor);
    } catch (err) {
      // The class only: a message could quote a statement or a value.
      console.error("oauth callback: sharing the client secret failed:", errorClass(err));
    }
    return { id, shared };
  }

  const id = crypto.randomUUID();
  const now = Date.now();
  const config = newRemoteConfig(draft, who, configToken);
  try {
    await insertRemote(
      db,
      keys,
      { id, name: draft.name ?? "", type, createdAt: now, updatedAt: now, createdBy: c.var.actor },
      config,
      "remote.connect",
    );
  } catch (err) {
    if (err instanceof ApiError && err.code === "name_taken") throw fail("name_taken");
    throw err;
  }
  // A failure here leaves a working remote without a cached token: the token source refreshes
  // with the config's refresh token (pCloud's fixed source answers the config's token), so the
  // cache row is not worth failing the connect for.
  // Known and left as it is (email plan, Task 1): such a remote also has no `connected_at` and no
  // expiry until its first refresh, which writes the expiry if the provider reports one and
  // leaves `connected_at` NULL (token generation 0), or until the next reconnect.
  await putOAuthToken(db, id, await sealTokens(keys, id, stored), stored.expiresAt, now, { force: true, refreshExpiresAt }).catch(
    () => {},
  );
  return { id };
}

/**
 * The config of a new remote: the draft's client, the token it keeps (`configToken`: the refresh
 * token, or pCloud's fixed access token), and who the account is.
 */
function newRemoteConfig(draft: Draft, who: Identity, configToken: string): RemoteConfig {
  switch (who.type) {
    case "gdrive":
      return {
        type: "gdrive",
        config: {
          clientId: draft.clientId,
          clientSecret: draft.clientSecret,
          refreshToken: configToken,
          account: who.account,
          accountId: who.accountId,
          encodeNames: draft.encodeNames === true,
        },
      };
    case "onedrive":
      return {
        type: "onedrive",
        config: {
          clientId: draft.clientId,
          clientSecret: draft.clientSecret,
          refreshToken: configToken,
          tenant: draft.tenant ?? "common",
          driveId: who.driveId,
          driveType: who.driveType,
          account: who.account,
          encodeNames: draft.encodeNames === true,
        },
      };
    case "dropbox":
      // No `encodeNames`: Dropbox has no name set (connectDraft refuses it on).
      return {
        type: "dropbox",
        config: {
          clientId: draft.clientId,
          clientSecret: draft.clientSecret,
          refreshToken: configToken,
          accountId: who.accountId,
          account: who.account,
          ...(who.team ? { team: true as const } : {}),
        },
      };
    case "pcloud":
      // No `encodeNames` (no name set) and no refresh token: the fixed token, the region it belongs to (R1, R3).
      return {
        type: "pcloud",
        config: {
          clientId: draft.clientId,
          clientSecret: draft.clientSecret,
          accessToken: configToken,
          region: who.region,
          userId: who.userId,
          account: who.account,
        },
      };
    default:
      return unknownProvider(who);
  }
}

/** An OAuth `error` code (Drive, OneDrive, Dropbox): lower-case letters and "_", 1 to 40. */
const OAUTH_ERROR_WORD = /^[a-z_]{1,40}$/;
/** pCloud's `r<result>` (`r2093`, `exchangePcloudCode`): "r" and 1 to 16 digits. */
const PCLOUD_ERROR_WORD = /^r[0-9]{1,16}$/;

/** The pattern a provider's exchange error code must match to be logged as it is. */
function exchangeErrorWord(provider: OAuthType): RegExp {
  switch (provider) {
    case "gdrive":
    case "onedrive":
    case "dropbox":
      return OAUTH_ERROR_WORD;
    case "pcloud":
      return PCLOUD_ERROR_WORD;
    default:
      return unknownProvider(provider);
  }
}

/**
 * What the exchange's log line says (see the header): never a message, a description or a value.
 * Exported for its unit test only (the "internal" arm: every exchange failure is a ProviderError).
 */
export function exchangeFailure(provider: OAuthType, err: unknown): { provider: OAuthType; status: number | null; error: string } {
  if (!(err instanceof ProviderError)) return { provider, status: null, error: "internal" };
  const code = err.code;
  return { provider, status: err.status, error: code !== null && exchangeErrorWord(provider).test(code) ? code : "other" };
}

const redirect = (c: Context<AppEnv>, query: string) => c.body(null, 303, { Location: `/remotes?${query}` });

/**
 * What `/start` does, for a body from the request (`how` "start") or from a kept request
 * ("retry"): every check of a start, the state row, the audit, the authorize URL. The only
 * differences for a retry: the audit action is `oauth.retry` instead of `oauth.start`, and when
 * `provider` is given (the kept row's), a draft of another type is refused as `retry_gone` before
 * anything is written.
 */
async function begin(
  c: Context<AppEnv>,
  keys: AppKeys,
  body: Record<string, unknown>,
  how: "start" | "retry",
  provider?: OAuthProviderType,
): Promise<{ authorizeUrl: string }> {
  const { draft: base, appFrom } =
    own(body, "remoteId") !== undefined
      ? { draft: await reconnectDraft(c, keys, body), appFrom: null }
      : await connectDraft(c, keys, body);
  if (provider !== undefined && base.type !== provider) throw retryGone();
  const verifier = randomToken();
  const state = randomToken();
  const hash = await stateHash(state);
  const draft: Draft = { ...base, verifier, redirectUri: redirectUri(new URL(c.req.url).origin, base.type) };
  const now = Date.now();
  await putOAuthState(
    c.env.DB,
    {
      stateHash: hash,
      provider: base.type,
      actor: c.var.actor,
      draftSealed: await seal(keys.credentialKey, draft, draftAad(hash)),
      expiresAt: now + OAUTH_STATE_TTL_MS,
    },
    now,
  );
  await audit(c.env.DB, c.var.actor, how === "retry" ? "oauth.retry" : "oauth.start", base.remoteId);
  // Ruling R8: whose client a connect borrowed; the target is the source's id, never a value.
  if (appFrom !== null) await audit(c.env.DB, c.var.actor, "oauth.app_reuse", appFrom);
  return { authorizeUrl: authorizeUrl(clientOf(draft), { redirectUri: draft.redirectUri, state, challenge: await challengeOf(verifier) }) };
}

/** The `retry` field of a retry or discard body: a string of 1 to MAX_STATE_LENGTH characters. */
function retryToken(body: Record<string, unknown>): string {
  const token = own(body, "retry");
  if (typeof token !== "string" || token === "" || token.length > MAX_STATE_LENGTH) {
    throw new ApiError(400, "invalid_config", "retry must be the token of a sign-in that failed");
  }
  return token;
}

export const oauth = new Hono<AppEnv>()
  .post("/start", async (c) => {
    const body = await readBody(c);
    return c.json(await begin(c, await getAppKeys(c.env), body, "start"));
  })

  .post("/retry", async (c) => {
    const token = retryToken(await readBody(c));
    const keys = await getAppKeys(c.env);
    const hash = await stateHash(token);
    // Single use: the row is gone from here on, whatever follows. Another actor's row is not taken.
    const row = await takeOAuthRetry(c.env.DB, hash, c.var.actor, Date.now());
    if (row === null) throw retryGone();
    let kept: unknown;
    try {
      kept = await open<unknown>(keys.credentialKey, row.draftSealed, retryAad(hash));
    } catch {
      throw retryGone();
    }
    // Bound to the origin the sign-in failed on (its redirect URI is computed from it).
    if (!isKept(kept) || kept.origin !== new URL(c.req.url).origin) throw retryGone();
    // The same code as a start: every check runs again, and its errors pass through unchanged.
    return c.json(await begin(c, keys, kept.start, "retry", row.provider));
  })

  .post("/retry/discard", async (c) => {
    const token = retryToken(await readBody(c));
    const n = await dropOAuthRetries(c.env.DB, c.var.actor, await stateHash(token));
    if (n > 0) {
      // The row is gone: a failed audit must not turn the discard into an error. Class-only log
      // (the third and last of this module's new log lines; the other two are in keep()).
      try {
        await audit(c.env.DB, c.var.actor, "oauth.retry_discard");
      } catch (err) {
        console.error("oauth retry: auditing the discard failed:", errorClass(err));
      }
    }
    return c.body(null, 204);
  })

  .get("/callback/:type", async (c) => {
    const type = c.req.param("type");
    if (!isOAuthType(type)) throw new ApiError(404, "not_found", "Not found");
    // Hono hands HEAD to GET routes: only a real GET may take the state and act on it.
    if (c.req.method !== "GET") {
      return c.json({ error: { code: "method_not_allowed", message: "use GET" } }, 405, { Allow: "GET" });
    }
    let done: { id: string; shared?: Shared };
    try {
      done = await callback(c, type, await getAppKeys(c.env));
    } catch (err) {
      if (!(err instanceof CallbackError)) {
        // The class only: a message could quote a request, a token or a path.
        console.error("oauth callback: failed:", errorClass(err));
      }
      // Only a fixed code leaves: never the provider's text, a token or a stack. A kept sign-in
      // adds its retry token (base64url: nothing to encode, encoded all the same).
      if (!(err instanceof CallbackError)) return redirect(c, "oauth_error=internal");
      const retry = err.retry === undefined ? "" : `&retry=${encodeURIComponent(err.retry)}`;
      return redirect(c, `oauth_error=${err.code}${retry}`);
    }
    const { id, shared } = done;
    let query = `connected=${encodeURIComponent(id)}`;
    if (shared !== undefined) {
      query += `&secret_updated=${shared.updated}`;
      if (shared.failed > 0) query += `&secret_failed=${shared.failed}`;
    }
    return redirect(c, query);
  });
