/**
 * /api/remotes: storage remotes (S3-compatible, WebDAV, SFTP). Credentials go in and are stored
 * only sealed; they never come back out: every SECRET_FIELDS value is `null` in responses. Request
 * bodies are never logged (they carry credentials).
 *
 * A stored secret is only ever sent to the service it was entered for (`serviceOrigin`): a PUT
 * that changes where it would go must carry the secret again. For SFTP that service is the host,
 * the port AND the pinned host key (Plan 3B, I-6): otherwise someone with the UI but not the
 * password could re-pin the remote to another server's key and have the stored password sent there.
 * An SFTP config's optional `hostKeyType` (one of the five host-key types) is the pinned key's
 * type: a connection asks for that type first. It is not part of the service, so changing only it
 * keeps the stored secret. An API client that fetches without `savedType` and saves without
 * `hostKeyType` pins a key that the untyped connect order may not ask for first: the connection
 * then fails closed with HostKeyMismatch. Send the fetched type with the pin.
 *
 * `POST /sftp-host-key` `{ host, port?, savedType? }` → `{ sha256, type, bits?, notice }`: the
 * server's host key fingerprint, fetched with no login attempted (trust on first use). The user
 * must compare it with the server's real fingerprint, obtained another way, before saving it as
 * `hostKeySha256` (`notice` says so). `savedType` is the type of the pin the form compares with
 * ("" for a pin saved without one): the key of that type is asked for first, so a server that
 * still holds the pinned key shows it; without it the app's own order applies; any other value is
 * 400 before any connection. `bits` is an RSA key's size (reported, never enforced). The host and
 * port follow the same rules as a saved remote; one attempt,
 * bounded by HOST_KEY_FETCH_TIMEOUT_MS (10 s); audited as `remote.hostkey` with no target (the
 * host is not recorded). It sends no credential. Like every /api route it is behind Access and
 * the CSRF guard.
 *
 * Google Drive and OneDrive (Plan 3C) are created and reconnected only through the OAuth flow
 * (src/api/oauth.ts): `POST /` of such a type is 400, and `PUT /:id` changes the name and, when
 * the body's `config` has a boolean `encodeNames`, that option (every other `config` field is
 * ignored). Their public config is `{ clientId, tenant?, account, driveType?, encodeNames }` with
 * both secrets (client secret, refresh token) `null`; `auth` says whether the connection works
 * ("ok") or must be reconnected ("reconnect", with `reconnectReason`), from the flag the token
 * source sets in `oauth_tokens` when the provider refuses the refresh token; `accessExpiresAt`
 * (a remote with a token row) is when the access expires, as the provider reported it, or null.
 * `GET /attention` → `{ remotes: { id, name, type, why }[] }`: the OAuth remotes whose access has
 * ended (`needsReconnect`, src/oauth/expiry.ts: "expired" once the reported expiry has passed,
 * else "reconnect" while flagged), by name, for the app's banner. One query, nothing unsealed, no
 * config, no time.
 *
 * A stored remote of a type this build does not know (`isRemoteType`; the database was written by
 * a newer build) is listed by `GET /` as `{ id, name, type, config: null, hasSecret: false,
 * unknown: true }`, `type` being the stored string as `shownStoredType` shows it: it is never
 * unsealed, built or written. `PUT /:id`, `POST /:id/test`, `POST /:id/list` and the browse
 * routes (`openRemote`) answer 409 remote_type_unknown before anything is opened; so does every
 * other path that would open its config (`loadRemote`, src/db/remotes.ts `refuseUnknownType`: a
 * run's Workflow, a job's browse codec, an OAuth flow), a job saved or imported with it as source
 * or destination (`validateJob`), and Run now or Verify of a job that uses it (src/api/jobs.ts);
 * the scheduler skips such a job (src/scheduler.ts). `DELETE /:id` removes it (the delete reads
 * no config); `GET /attention` leaves it out (only the OAuth types this build knows can be
 * reconnected).
 *
 * `encodeNames` (S3, Drive, OneDrive; name-codec.ts): always a boolean in the public config
 * (absent in a config stored before the option existed → false), so the settings file carries it.
 * A `PUT` whose config has no `encodeNames` keeps the stored value; turning it on or off clears
 * the index of every job using the remote (`updateRemote`; the version rows are kept), and is
 * refused with 409 run_active while one of them runs. On a Drive or OneDrive remote, a `PUT`
 * whose `encodeNames` equals the stored value is only a rename (`renameRemote`); a flip is set on
 * the config stored at the time of the write (`editRemote`), so it never writes back the
 * credentials a concurrent reconnect replaced. A Dropbox or pCloud remote has no name set: a `PUT`
 * with `encodeNames: true` is 400 invalid_config ("encodeNames is not available for <Dropbox |
 * pCloud>"), with false or none it is a rename.
 *
 * pCloud (the pCloud plan's Task 7) is connected and reconnected through the OAuth flow like the
 * others; its public config is `{ clientId, account, region }` with the client secret and the
 * access token `null` (the account id stays inside). Deleting it ends nothing at pCloud (R20): the
 * app has no way to, so nothing is sent to pCloud and the token stays valid there until the user
 * removes the app in pCloud's settings.
 *
 * `POST /:id/list` `{ path?, cursor? }` (Plan 3D, web M13: the folder travels in the body, never
 * in the URL) is the folder picker's listing of a stored remote, of any type: `{ segments,
 * entries, cursor?, unsupported? }`, each entry's `name` and each of `segments` (one per segment
 * of the folder listed, `[]` for the root) shown through the remote's codec display, every `path`
 * standard. It and every
 * `/api/browse` route get their provider from `withRemote` / `openRemote`: built by `providerFor`
 * (OAuth types get their token store), handed out only as its read-only view, closed in a
 * `finally`, and every provider error mapped by the one `listError`.
 */
import { Hono, type Context } from "hono";
import { PROVIDER_LABEL } from "../../shared/expiry-text.js";
import { HOST_KEY_CHANGED } from "../../shared/run-errors.js";
import { audit } from "../db/audit.js";
import { listAccessStates, type OAuthProviderType, type ReconnectReason } from "../db/oauth.js";
import {
  deleteRemote,
  editRemote,
  getRemoteRow,
  insertRemote,
  isUnreadable,
  listRemotes,
  loadRemote,
  providerFor,
  refuseUnknownType,
  renameRemote,
  updateRemote,
  type RemoteRow,
} from "../db/remotes.js";
import { listFolder, storedShow, type ListCursor, type ListedUnsupported } from "../engine/browse.js";
import { accessExpiresAt, needsReconnect } from "../oauth/expiry.js";
import { PCLOUD_API_ORIGIN } from "../oauth/pcloud.js";
import type { AppEnv, Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import {
  isOAuthType,
  isRemoteType,
  optionalEncodeNames,
  SECRET_FIELDS,
  shownStoredType,
  validateRemoteConfig,
  validateSftpAddress,
  type RemoteConfig,
  type RemoteType,
} from "../providers/registry.js";
import { unknownProvider } from "../oauth/providers.js";
import { encodesNames, hasNameSet } from "../providers/name-codec.js";
import { readOnly, type ReadOnlyProvider } from "../providers/read-only.js";
import { closeProviders } from "../providers/scope.js";
import { type FetchedHostKey, fetchHostKey, hostKeyOrderFor, SFTP_TIMEOUTS, type SftpDeps } from "../providers/sftp-conn.js";
import { isSftpHostKeyType } from "../../shared/sftp-host-keys.js";
import {
  AuthExpired,
  Fatal,
  isConnectFatal,
  NotFound,
  ProviderError,
  RateLimited,
  Transient,
  type Provider,
} from "../providers/types.js";
import { getAppKeys, type AppKeys } from "../secrets.js";

/** One remote as the API shows it: the config with every secret field set to null. */
export interface PublicRemote {
  id: string;
  name: string;
  type: RemoteType;
  /** null when the stored config cannot be opened (e.g. APP_SECRET changed): re-enter it with PUT. */
  config: Record<string, unknown> | null;
  hasSecret: boolean;
  /** OAuth types only: "reconnect" once the provider refused the stored authorization. */
  auth?: "ok" | "reconnect";
  /** With auth "reconnect": the refresh token was revoked or expired, or the client itself was refused. */
  reconnectReason?: ReconnectReason;
  /**
   * OAuth types with a token row only: when the access expires (ms; `accessExpiresAt`,
   * src/oauth/expiry.ts), null when the provider reported no expiry. No token value, no time of
   * connect or flagging is listed.
   */
  accessExpiresAt?: number | null;
}

/**
 * One row of `GET /` whose stored type this build does not know: only its id, its name and the
 * stored type (`shownStoredType`). Nothing of it is unsealed.
 */
export interface UnknownTypeRemote {
  id: string;
  name: string;
  type: string;
  config: null;
  hasSecret: false;
  unknown: true;
}

/** One entry of `GET /attention`: an OAuth remote whose access has ended. Nothing else of it is listed. */
export interface AttentionRemote {
  id: string;
  name: string;
  type: OAuthProviderType;
  why: "expired" | "reconnect";
}

export interface ListedEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  mtime: number | null;
}

/**
 * A name the provider listed but cannot represent as an entry (see UnsupportedName): shown by
 * the folder picker as unselectable, with the reason. `path` is the raw name from the remote's root.
 */
export type { ListedUnsupported };

/** Most entries one `POST /:id/list` page returns. */
export const LIST_PAGE_SIZE = 1000;
const MAX_NAME_LENGTH = 100;
const MAX_PATH_LENGTH = 4096;
const MAX_CURSOR_LENGTH = 8192;
const CONTROL_CHARS = /\p{Cc}/u;

function secretFields(type: RemoteType): readonly string[] {
  return SECRET_FIELDS[type];
}

/**
 * What the API shows of a stored config: every secret field null; Dropbox its client id, account
 * and `team` (a team member's account) only; pCloud its client id, account and region only. S3, Drive and OneDrive always
 * carry `encodeNames` as a boolean (absent in the stored config → false).
 */
export function publicConfig(remote: RemoteConfig): Record<string, unknown> {
  switch (remote.type) {
    // OAuth types: only what the UI shows (the account, drive and account ids stay inside).
    case "gdrive": {
      const c = remote.config;
      return { clientId: c.clientId, account: c.account, encodeNames: encodesNames(c), clientSecret: null, refreshToken: null };
    }
    case "onedrive": {
      const c = remote.config;
      return {
        clientId: c.clientId,
        tenant: c.tenant,
        account: c.account,
        driveType: c.driveType,
        encodeNames: encodesNames(c),
        clientSecret: null,
        refreshToken: null,
      };
    }
    case "dropbox": {
      // `team` only for a team member's account (the UI's note, Q5); no name set, so no encodeNames.
      const c = remote.config;
      return { clientId: c.clientId, account: c.account, ...(c.team === true ? { team: true } : {}), clientSecret: null, refreshToken: null };
    }
    case "pcloud": {
      // The region is shown (which pCloud the account lives in); the account id stays inside; no name set.
      const c = remote.config;
      return { clientId: c.clientId, account: c.account, region: c.region, clientSecret: null, accessToken: null };
    }
    case "s3":
    case "webdav":
    case "sftp": {
      const out: Record<string, unknown> = { ...remote.config };
      if (remote.type === "s3") out.encodeNames = encodesNames(remote.config);
      for (const f of secretFields(remote.type)) out[f] = null;
      return out;
    }
    default:
      return unknownProvider(remote);
  }
}

/** The fixed API origin each OAuth type's tokens are sent to. */
const OAUTH_API_ORIGIN = {
  gdrive: "https://www.googleapis.com",
  onedrive: "https://graph.microsoft.com",
  dropbox: "https://api.dropboxapi.com",
} as const;

/**
 * The identity of the service the credentials are sent to: the URL's scheme, host and port; for
 * SFTP the host, port and pinned host key (built by hand: `new URL("sftp://…").origin` is "null").
 */
function serviceOrigin(remote: RemoteConfig): string {
  switch (remote.type) {
    case "s3":
      return new URL(remote.config.endpoint).origin;
    case "webdav":
      return new URL(remote.config.baseUrl).origin;
    case "sftp":
      return `sftp://${remote.config.host}:${remote.config.port}#${remote.config.hostKeySha256}`;
    case "gdrive":
    case "onedrive":
    case "dropbox":
      return OAUTH_API_ORIGIN[remote.type];
    case "pcloud": {
      // The region's own origin (R1): the token goes there and nowhere else. A stored region that
      // is not an own key of the table (never written by the app) is refused, as the adapter does.
      const region = remote.config.region;
      if (typeof region !== "string" || !Object.hasOwn(PCLOUD_API_ORIGIN, region)) throw new Fatal("pcloud: the region is not valid");
      return PCLOUD_API_ORIGIN[region];
    }
  }
}

/** Why a PUT must carry `carried` again: the service they would be sent to changed. */
function serviceChanged(type: RemoteType, carried: readonly string[]): string {
  switch (type) {
    case "s3":
      return `${carried.join(", ")} must be entered again when the endpoint host changes`;
    case "webdav":
      return `${carried.join(", ")} must be entered again when the baseUrl host changes`;
    case "sftp":
      return "password, privateKey, passphrase must be entered again when the host, port or host key changes";
    case "gdrive":
    case "onedrive":
    case "dropbox":
    case "pcloud":
      return "reconnect the remote to change its credentials"; // never reached: PUT changes only the name
  }
}

/**
 * Whether secret field `f` must be sent when the stored one cannot be read: every S3 and WebDAV
 * secret; for SFTP only the secret of the login method in the body (the passphrase is optional).
 */
function secretNeeded(type: RemoteType, f: string, config: Record<string, unknown>): boolean {
  if (type !== "sftp") return true;
  const auth = own(config, "auth");
  return (f === "password" && auth === "password") || (f === "privateKey" && auth === "key");
}

const absent = (v: unknown) => v === undefined || v === null;

/** The 400 for a PUT that sends an SFTP passphrase without its private key. */
export const PASSPHRASE_WITHOUT_KEY = "passphrase can only be sent together with privateKey";

/**
 * An SFTP private key and its passphrase are ONE secret on PUT: both are kept (neither sent) or
 * both come from the request. A sent key with no passphrase means passphrase "" (an unencrypted
 * key), never the stored one; a passphrase sent without a key is refused. Otherwise someone
 * without the secrets could send a key of their own, encrypted under a guessed passphrase, have
 * the stored passphrase merged in, and learn from the answer whether the guess was right; or
 * send a guessed passphrase against the stored key. It also leaves no stale passphrase next to a
 * newly sent unencrypted key. Changes `config` in place.
 */
function keyPairAsOneSecret(config: Record<string, unknown>): void {
  const keySent = !absent(own(config, "privateKey"));
  const passphraseSent = !absent(own(config, "passphrase"));
  if (passphraseSent && !keySent) throw new ApiError(400, "invalid_config", PASSPHRASE_WITHOUT_KEY);
  if (keySent && !passphraseSent) config.passphrase = "";
}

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

/** 1–100 characters after trimming, no control characters. */
export function validateName(raw: unknown): string {
  if (typeof raw !== "string") throw new ApiError(400, "invalid_name", "name is required");
  const name = raw.trim();
  if (name === "") throw new ApiError(400, "invalid_name", "name is required");
  if ([...name].length > MAX_NAME_LENGTH) {
    throw new ApiError(400, "invalid_name", `name must be at most ${MAX_NAME_LENGTH} characters`);
  }
  if (CONTROL_CHARS.test(name)) throw new ApiError(400, "invalid_name", "name must not contain control characters");
  return name;
}

/**
 * A folder path relative to a remote's root: leading and trailing "/" are dropped; empty, "."
 * and ".." segments and control characters are refused with ApiError(400, "invalid_path").
 * "" is the root.
 */
export function normalizeRelPath(raw: string): string {
  const bad = (rule: string) => new ApiError(400, "invalid_path", `path ${rule}`);
  if (raw.length > MAX_PATH_LENGTH) throw bad("is too long");
  if (CONTROL_CHARS.test(raw)) throw bad("must not contain control characters");
  const path = raw.replace(/^\/+|\/+$/g, "");
  if (path === "") return "";
  for (const seg of path.split("/")) {
    if (seg === "") throw bad("must not contain empty segments");
    if (seg === "." || seg === "..") throw bad("must not contain '.' or '..' segments");
  }
  return path;
}

/**
 * List cursors are ours, not the provider's (ListCursor, src/engine/browse.ts), sent to the
 * client as base64url JSON; used by this file's list route and by /api/browse.
 */
export function encodeCursor(cur: ListCursor): string {
  const bytes = new TextEncoder().encode(JSON.stringify(cur));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** `raw` absent or "" is the first page; anything malformed → 400 invalid_cursor. */
export function decodeCursor(raw: string | undefined): ListCursor {
  if (raw === undefined || raw === "") return { o: 0 };
  const bad = () => new ApiError(400, "invalid_cursor", "cursor is not valid");
  if (raw.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(raw)) throw bad();
  let parsed: unknown;
  try {
    const bin = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0))));
  } catch {
    throw bad();
  }
  if (typeof parsed !== "object" || parsed === null) throw bad();
  const { p, o } = parsed as Record<string, unknown>;
  if (typeof o !== "number" || !Number.isSafeInteger(o) || o < 0) throw bad();
  if (p !== undefined && (typeof p !== "string" || p === "")) throw bad();
  return p === undefined ? { o } : { p, o };
}

const UNREADABLE_GUIDANCE = "the stored credentials cannot be read — edit the remote and enter them again";


/**
 * A saved SFTP, S3 or WebDAV remote whose host the adapter refuses to connect to (host-rules.ts:
 * a private, loopback, link-local or local address or name, or for SFTP a Cloudflare address;
 * saved before the rules were tightened, or written around the API). One text for the three
 * types: the API's error mapping does not know the remote's type.
 */
export const HOST_NOT_ALLOWED =
  "the remote's host is not one this app may connect to: it must be public (private, loopback, link-local and local addresses and names are refused, and for SFTP also Cloudflare addresses) — edit the remote and enter a public host";

/** A folder listing of an OAuth remote whose authorization was revoked or expired. */
export const OAUTH_RECONNECT = "access was revoked or expired — reconnect the remote";

/**
 * `POST /:id/test` details for failures the adapter did not turn into `{ ok: false }` itself.
 * The Drive and OneDrive adapters answer a refused authorization (AuthExpired, the token source's
 * connect-fatal error included) with their own "… revoked or expired — reconnect" detail, so an
 * AuthExpired that reaches this function is never an OAuth remote's.
 */
function testFailureDetail(err: unknown): string {
  if (isConnectFatal(err) && err.code === "HostNotAllowed") return HOST_NOT_ALLOWED;
  if (err instanceof AuthExpired) return "the remote rejected the credentials — check them";
  if (err instanceof NotFound) return "the bucket or folder was not found — check the settings";
  if (err instanceof RateLimited) return "the remote is rate limiting requests — try again later";
  if (err instanceof Transient) return "the remote could not be reached or is unavailable — try again later";
  if (err instanceof ProviderError) {
    return err.status === null ? "the remote returned an error" : `the remote returned an error (HTTP ${err.status})`;
  }
  return "the connection test failed";
}

/**
 * Provider failures of a listing, an inspection or a download, as API errors; anything that is not
 * a ProviderError is returned as it is. Messages never carry URLs, credentials, paths or the
 * provider's own text. A changed SFTP host key reads as the run does (HOST_KEY_CHANGED, shared with
 * the web UI), never as "the remote could not answer (Fatal)". `oauth` picks the reconnect text for
 * an AuthExpired. Three provider codes describe the item, not the remote (decision 24):
 * `duplicate_name` → 409 duplicate_name, `native` (and Dropbox's `unsupported_file`, a Paper
 * document or another file Dropbox cannot download: the Dropbox plan's I9.5) → 409
 * not_downloadable, Dropbox's `path_restricted_content` (a file Dropbox lets no one download) →
 * 409 restricted_content, `export_too_large` → 413 too_large.
 */
export function listError(err: unknown, oauth: boolean): unknown {
  if (isConnectFatal(err) && err.code === "HostKeyMismatch") return new ApiError(409, "host_key_changed", HOST_KEY_CHANGED);
  if (isConnectFatal(err) && err.code === "HostNotAllowed") return new ApiError(409, "host_not_allowed", HOST_NOT_ALLOWED);
  if (err instanceof AuthExpired) {
    if (oauth) return new ApiError(409, "remote_auth_failed", OAUTH_RECONNECT);
    return new ApiError(409, "remote_auth_failed", "the remote rejected its credentials — reconnect or check the credentials");
  }
  if (err instanceof NotFound) return new ApiError(404, "not_found", "not found on the remote");
  if (err instanceof Fatal && err.code === "duplicate_name") {
    return new ApiError(409, "duplicate_name", "two items share this name on the remote — rename one");
  }
  if (err instanceof Fatal && (err.code === "native" || err.code === "unsupported_file")) {
    return new ApiError(409, "not_downloadable", "this item has no file the remote can hand out");
  }
  if (err instanceof Fatal && err.code === "path_restricted_content") {
    return new ApiError(
      409,
      "restricted_content",
      "the storage does not allow this file to be downloaded (Dropbox restricts some files, for example after a copyright claim)",
    );
  }
  if (err instanceof Fatal && err.code === "export_too_large") {
    return new ApiError(413, "too_large", "the remote refuses to export this document: it is too large");
  }
  if (err instanceof ProviderError) {
    const why = err instanceof RateLimited ? "rate limited" : err.status === null ? err.name : `HTTP ${err.status}`;
    return new ApiError(502, "remote_error", `the remote could not answer (${why})`);
  }
  return err;
}

/** A stored remote's provider, open for one request (decision 23). */
export interface OpenRemote {
  /** The read-only view: Browse never writes to storage. */
  provider: ReadOnlyProvider;
  remote: RemoteRow;
  /** listError with this remote's `oauth`. */
  fail(err: unknown): unknown;
  /** Closes the underlying provider (closeProviders: never throws, safe to call twice). */
  close(): Promise<void>;
}

/**
 * The provider of a stored remote, built by providerFor, as its read-only view. Unknown id → 404;
 * a stored config that does not open → 409 remote_credentials_unreadable; a ProviderError while
 * building → listError; any other error (a bug, D1) stays what it is. The caller must call
 * `close()` in a `finally` (it never `track`s: an API handler is outside any Workflow step).
 */
export async function openRemote(env: Env, remoteId: string): Promise<OpenRemote> {
  const remote = await getRemoteRow(env.DB, remoteId);
  if (remote === null) throw new ApiError(404, "not_found", "remote not found");
  refuseUnknownType(remote);
  const oauth = isOAuthType(remote.type);
  const fail = (err: unknown) => listError(err, oauth);
  let provider: Provider;
  try {
    provider = await providerFor(env.DB, await getAppKeys(env), remoteId);
  } catch (err) {
    if (isUnreadable(err)) throw new ApiError(409, "remote_credentials_unreadable", UNREADABLE_GUIDANCE);
    if (!(err instanceof ProviderError)) throw err; // 404, setup and D1 errors stay errors
    throw fail(err);
  }
  return { provider: readOnly(provider), remote, fail, close: () => closeProviders(provider) };
}

/** openRemote, `fn`, and `close()` in a `finally`; a ProviderError thrown by `fn` goes through `fail`. */
export async function withRemote<T>(
  env: Env,
  remoteId: string,
  fn: (p: ReadOnlyProvider, remote: RemoteRow) => Promise<T>,
): Promise<T> {
  const open = await openRemote(env, remoteId);
  try {
    return await fn(open.provider, open.remote);
  } catch (err) {
    throw open.fail(err);
  } finally {
    await open.close();
  }
}

export { REMOTE_TYPE_UNKNOWN_MESSAGE } from "../db/remotes.js";

const invalidRequest = (message: string) => new ApiError(400, "invalid_request", message);

/**
 * The body of a listing or browse request: a JSON object holding only `allowed` fields, each a
 * string. Anything else (not an object, an unknown field, a value of another type) → 400
 * invalid_request. Paths travel here, never in the URL.
 */
export async function readStringFields<K extends string>(
  c: Context<AppEnv>,
  allowed: readonly K[],
): Promise<Partial<Record<K, string>>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    body = undefined;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw invalidRequest("request body must be a JSON object");
  }
  const out: Partial<Record<K, string>> = {};
  for (const [k, v] of Object.entries(body)) {
    if (!(allowed as readonly string[]).includes(k)) throw invalidRequest("request body has an unknown field");
    if (typeof v !== "string") throw invalidRequest(`${k} must be a string`);
    out[k as K] = v;
  }
  return out;
}

/** Sent with every fetched host key: trust on first use is only as good as this comparison. */
export const HOST_KEY_NOTICE =
  "Compare this fingerprint with the server's real one, obtained another way (on the server: ssh-keygen -lf on its host key file; " +
  "or from its administrator), before you save it. If they differ, do not save: the connection may be intercepted.";

/** `POST /sftp-host-key` failures: a fixed text per code, never the host, the port or a fingerprint. */
function hostKeyError(err: unknown): unknown {
  if (!(err instanceof ProviderError)) return err;
  if (isConnectFatal(err) && err.code === "HostNotAllowed") {
    return new ApiError(400, "invalid_config", "host is not a host this app may connect to");
  }
  let detail: string;
  if (err.code === "NoCommonAlgorithm") {
    detail =
      "no encryption method in common: this app offers AES-CTR with SHA-2 MACs and NIST-curve or DH group 14/16 key exchange; " +
      "servers that allow only AES-GCM, chacha20 or curve25519 cannot be used";
  } else if (err instanceof Transient && err.code === "ConnectionLost") {
    detail = "the server closed the connection before showing its host key — check that the host and port are an SSH server's";
  } else if (err instanceof Transient) {
    detail = "the server could not be reached — Workers cannot connect to private, local or Cloudflare-proxied addresses";
  } else {
    detail = "the SSH handshake failed — check that the host and port are an SSH server's";
  }
  return new ApiError(502, "remote_error", detail);
}

/**
 * Test seams; production never changes them. `hostKeyFetchMs` lowers the host-key fetch's time
 * limit (HOST_KEY_FETCH_TIMEOUT_MS, 10 s), so a test of a host that never answers is short.
 * True only in the test build (vitest.worker.config.ts); wrangler.jsonc defines it false.
 */
declare const __STORAGERELAY_TEST_SEAMS__: boolean;
interface RemotesTestHooks {
  hostKeyFetchMs: number | null;
  reset(): void;
}
export const __testing: RemotesTestHooks = !__STORAGERELAY_TEST_SEAMS__
  ? Object.freeze({ hostKeyFetchMs: null, reset() {} })
  : {
      hostKeyFetchMs: null,
      reset() {
        this.hostKeyFetchMs = null;
      },
    };

type TestResult = { ok: true; note?: string } | { ok: false; detail: string };

/** `POST /:id/test`'s answer for a remote that exists. */
async function testRemote(db: D1Database, keys: AppKeys, id: string): Promise<TestResult> {
  let provider: Provider;
  try {
    provider = await providerFor(db, keys, id);
  } catch (err) {
    // Building fails on the stored data (unreadable → guidance) or with a provider's refusal (a
    // test result); 404, setup and D1 errors stay errors. Nothing was opened yet.
    if (isUnreadable(err)) return { ok: false, detail: UNREADABLE_GUIDANCE };
    if (err instanceof ProviderError) return { ok: false, detail: testFailureDetail(err) };
    throw err;
  }
  try {
    return await provider.testConnection(); // a `note` passes through
  } catch (err) {
    return { ok: false, detail: testFailureDetail(err) };
  } finally {
    await closeProviders(provider); // outside a Workflow step: closed here, never tracked
  }
}

/**
 * The host-key order of `POST /sftp-host-key` from its optional `savedType` (Ruling 5): absent →
 * undefined (fetchHostKey's own order, SFTP_ALGORITHMS.serverHostKey); "" (a saved pin without a
 * type) or one of the five host-key types → `hostKeyOrderFor(savedType)`; anything else is 400.
 */
function hostKeyFetchOrder(savedType: unknown): ReturnType<typeof hostKeyOrderFor> | undefined {
  if (savedType === undefined) return undefined;
  if (typeof savedType === "string" && (savedType === "" || isSftpHostKeyType(savedType))) return hostKeyOrderFor(savedType);
  throw new ApiError(400, "invalid_config", "savedType is not a host key type");
}

function hostKeyDeps(): SftpDeps {
  const ms = __testing.hostKeyFetchMs;
  return ms === null ? {} : { timeouts: { ...SFTP_TIMEOUTS, connectMs: ms } };
}

export const remotes = new Hono<AppEnv>()
  .get("/", async (c) => {
    const keys = await getAppKeys(c.env);
    const out: (PublicRemote | UnknownTypeRemote)[] = [];
    // One query for the flags and the expiries; nothing unsealed.
    const access = new Map((await listAccessStates(c.env.DB)).map((s) => [s.remoteId, s]));
    for (const row of await listRemotes(c.env.DB)) {
      // The plain type decides, before anything is unsealed: a value that does not open (another
      // key, another row's value, a sealed type unlike the plain one) stays "unreadable" below.
      const storedType: string = row.type;
      if (!isRemoteType(storedType)) {
        out.push({ id: row.id, name: row.name, type: shownStoredType(storedType), config: null, hasSecret: false, unknown: true });
        continue;
      }
      let config: Record<string, unknown> | null = null;
      try {
        config = publicConfig(await loadRemote(c.env.DB, keys, row.id));
      } catch (err) {
        if (!isUnreadable(err)) throw err;
      }
      const remote: PublicRemote = { id: row.id, name: row.name, type: row.type, config, hasSecret: config !== null };
      if (isOAuthType(row.type)) {
        const state = access.get(row.id);
        const why = state?.reconnect ?? undefined;
        remote.auth = why === undefined ? "ok" : "reconnect";
        if (why !== undefined) remote.reconnectReason = why;
        if (state !== undefined) remote.accessExpiresAt = accessExpiresAt(state);
      }
      out.push(remote);
    }
    return c.json(out);
  })

  // The banner's question (email notifications v1, R14): which remotes need a reconnect now.
  .get("/attention", async (c) => {
    const now = Date.now();
    const out: AttentionRemote[] = [];
    for (const state of await listAccessStates(c.env.DB)) {
      // A token row of a type this build does not know: its row offers only Delete, no Reconnect.
      if (!isOAuthType(state.type)) continue;
      const why = needsReconnect(state, now);
      if (why !== null) out.push({ id: state.remoteId, name: state.name, type: state.type, why });
    }
    return c.json({ remotes: out });
  })

  .post("/", async (c) => {
    const body = await readBody(c);
    const name = validateName(own(body, "name"));
    const type = own(body, "type");
    const config = await validateRemoteConfig(typeof type === "string" ? type : "", own(body, "config"));
    const keys = await getAppKeys(c.env);
    const id = crypto.randomUUID();
    const now = Date.now();
    await insertRemote(
      c.env.DB,
      keys,
      { id, name, type: config.type, createdAt: now, updatedAt: now, createdBy: c.var.actor },
      config,
    );
    return c.json({ id }, 201);
  })

  .post("/sftp-host-key", async (c) => {
    const body = await readBody(c);
    const { host, port } = validateSftpAddress(body);
    const order = hostKeyFetchOrder(own(body, "savedType")); // before any connection
    let found: FetchedHostKey | undefined;
    let failure: unknown;
    try {
      found = await fetchHostKey(host, port, hostKeyDeps(), order);
    } catch (err) {
      failure = hostKeyError(err);
    }
    await audit(c.env.DB, c.var.actor, "remote.hostkey"); // no target: the host is not recorded
    if (found === undefined) throw failure;
    return c.json({
      sha256: found.sha256,
      type: found.type,
      ...(found.bits !== undefined ? { bits: found.bits } : {}),
      notice: HOST_KEY_NOTICE,
    });
  })

  .put("/:id", async (c) => {
    const id = c.req.param("id");
    const body = await readBody(c);
    const row = await getRemoteRow(c.env.DB, id);
    if (row === null) throw new ApiError(404, "not_found", "remote not found");
    refuseUnknownType(row);
    const type = own(body, "type");
    if (type !== undefined && type !== row.type) throw new ApiError(400, "invalid_config", "type cannot be changed");
    const name = validateName(own(body, "name"));
    if (isOAuthType(row.type)) {
      // The config of an OAuth remote changes only through a reconnect, except `encodeNames`:
      // every other `config` field here is ignored.
      const encodeNames = optionalEncodeNames(own(body, "config"));
      if (!hasNameSet(row.type)) {
        // Dropbox and pCloud have no name set: the option cannot be turned on; false or absent is a rename.
        if (encodeNames === true) throw new ApiError(400, "invalid_config", `encodeNames is not available for ${PROVIDER_LABEL[row.type]}`);
        await renameRemote(c.env.DB, id, name, c.var.actor);
        return c.json({ id });
      }
      if (encodeNames === undefined) {
        await renameRemote(c.env.DB, id, name, c.var.actor);
        return c.json({ id });
      }
      const keys = await getAppKeys(c.env);
      try {
        // The option is set on the config stored at the time of the write, never on an older
        // read: a reconnect landing in between keeps its client secret and refresh token.
        // An unchanged option is a rename (final review: no spurious 409 run_active while a job
        // using the remote runs; the run does not read the name). A flip clears the index and
        // answers 409 run_active.
        await editRemote(
          c.env.DB,
          keys,
          id,
          name,
          (stored) =>
            encodesNames(stored.config as unknown as Record<string, unknown>) === encodeNames
              ? null
              : ({ ...stored, config: { ...stored.config, encodeNames } } as RemoteConfig),
          c.var.actor,
        );
      } catch (err) {
        if (isUnreadable(err)) {
          throw new ApiError(409, "remote_credentials_unreadable", "the stored settings cannot be read — delete the remote and connect it again");
        }
        throw err;
      }
      return c.json({ id });
    }
    const keys = await getAppKeys(c.env);

    // A secret field that is absent or null keeps the stored value. (With `auth` changed, the
    // new method's secret must be sent: a kept "" fails validation.)
    let raw = own(body, "config");
    const kept: string[] = [];
    let stored: RemoteConfig | undefined;
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      const merged: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
      if (row.type === "sftp") keyPairAsOneSecret(merged);
      let unreadable = false;
      for (const f of secretFields(row.type)) {
        if (!absent(own(merged, f))) continue;
        if (!unreadable && stored === undefined) {
          try {
            stored = await loadRemote(c.env.DB, keys, id);
          } catch (err) {
            if (!isUnreadable(err)) throw err;
            unreadable = true;
          }
        }
        if (stored === undefined) {
          delete merged[f]; // nothing to keep: validation decides whether it was needed
          continue;
        }
        merged[f] = (stored.config as unknown as Record<string, unknown>)[f];
        kept.push(f);
      }
      if (row.type === "s3" && !Object.hasOwn(merged, "encodeNames")) {
        // Not in the body: the stored value stays (off when the stored config has none, or does
        // not open: updateRemote then clears the index anyway).
        if (!unreadable && stored === undefined) {
          try {
            stored = await loadRemote(c.env.DB, keys, id);
          } catch (err) {
            if (!isUnreadable(err)) throw err;
            unreadable = true;
          }
        }
        merged.encodeNames = stored !== undefined && encodesNames(stored.config as unknown as Record<string, unknown>);
      }
      if (unreadable) {
        const missing = secretFields(row.type).filter((k) => absent(own(merged, k)) && secretNeeded(row.type, k, merged));
        if (missing.length > 0) {
          throw new ApiError(400, "invalid_config", `the stored credentials cannot be read — enter ${missing.join(", ")} again`);
        }
      }
      raw = merged;
    }
    const config = await validateRemoteConfig(row.type, raw);
    // The stored secret is only ever sent to the service it was entered for. A kept secret the new
    // config does not use (stored as "": the other SFTP login method) goes nowhere.
    const carried = kept.filter((f) => (config.config as unknown as Record<string, unknown>)[f] !== "");
    if (stored !== undefined && carried.length > 0 && serviceOrigin(config) !== serviceOrigin(stored)) {
      throw new ApiError(400, "invalid_config", serviceChanged(row.type, carried));
    }
    await updateRemote(c.env.DB, keys, id, name, config, c.var.actor);
    return c.json({ id });
  })

  .delete("/:id", async (c) => {
    const id = c.req.param("id");
    await deleteRemote(c.env.DB, id, c.var.actor);
    return c.body(null, 204);
  })

  .post("/:id/test", async (c) => {
    const id = c.req.param("id");
    const row = await getRemoteRow(c.env.DB, id);
    if (row === null) throw new ApiError(404, "not_found", "remote not found");
    refuseUnknownType(row);
    const result = await testRemote(c.env.DB, await getAppKeys(c.env), id);
    await audit(c.env.DB, c.var.actor, "remote.test", id);
    return c.json(result);
  })

  .post("/:id/list", async (c) => {
    const id = c.req.param("id");
    const body = await readStringFields(c, ["path", "cursor"] as const);
    const dir = normalizeRelPath(body.path ?? "");
    const cursor = decodeCursor(body.cursor);
    // The one listing implementation (src/engine/browse.ts), without decryption: the picker shows
    // stored names through the remote's codec display (name encoding: an S3 empty name stays ‛, a
    // Drive ／ shows as /), sorted by them; `path` stays the standard path the job form stores.
    // `segments`: the display name of each segment of `dir` (the breadcrumb; [] for the root).
    const { page, segments } = await withRemote(c.env, id, async (p) => {
      const stored = storedShow(p.names);
      return {
        page: await listFolder(p, null, dir, cursor, LIST_PAGE_SIZE, { stored, decrypted: stored }),
        segments: dir === "" ? [] : dir.split("/").map((s) => stored(s)),
      };
    });
    const out: { segments: string[]; entries: ListedEntry[]; cursor?: string; unsupported?: ListedUnsupported[] } = {
      segments,
      entries: page.entries.map((e) => ({ name: e.name, path: e.path, isDir: e.isDir, size: e.size, mtime: e.mtime })),
    };
    if (page.next !== undefined) out.cursor = encodeCursor(page.next);
    if (page.unsupported !== undefined) out.unsupported = page.unsupported;
    return c.json(out);
  });
