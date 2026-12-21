/**
 * The remote types the app knows, how to validate an untrusted remote form into a typed config,
 * and how to build the matching Provider.
 *
 * Validation errors are `ApiError(400, "invalid_config", …)` naming the field and the rule,
 * never the submitted value (it may be a secret). Service URLs must be https and name a public
 * host (host-rules.ts); with ALLOW_LOCAL_HTTP="true" (tests, local dev) plain http is allowed to
 * localhost, 127.0.0.1 and *.fake.test, and localhost and 127.0.0.1 pass the host rules, see
 * parseServiceUrl. The adapters enforce the same on their own.
 *
 * SFTP (Plan 3B): the host and port follow sftp-host.ts (public addresses only; the connection
 * layer checks them again before every dial); the host is stored trimmed and lower-cased. A
 * remote cannot be saved without a well-formed `hostKeySha256`, the pin the user confirmed after
 * fetching the server's key (`POST /api/remotes/sftp-host-key`). `auth` is "password" or "key";
 * the secrets of the other method are stored as "" whatever was sent, so a switch of method
 * leaves no old secret in the sealed config. A private key is parsed and test-signed here
 * (`privateKeyProblem`), so a key the app cannot use is refused when it is saved, not on the
 * first run. `wholeFiles` (a server that takes whole files only, plan 2026-12-04) is a boolean
 * in the form, absent → off, and is stored only when true, so a config saved without it stays
 * equal to its re-validated form; it is not a secret.
 *
 * Google Drive, OneDrive (Plan 3C) and Dropbox (the Dropbox plan of 2026-11-27) are connected
 * through OAuth (`POST /api/oauth/start`, see src/api/oauth.ts), never through
 * `validateRemoteConfig`: their config is written by the connect callback. `validateOAuthClient`
 * checks the client fields of a connect form. Their providers need the remote's id, D1 and the
 * app keys (`ProviderDeps.oauth`) for the token store: the access token is refreshed through
 * `accessTokens` and cached in `oauth_tokens` (src/oauth/store.ts). Each OAuth type builds its
 * own client in an exhaustive `switch` (no arm stands for "the other provider", so a Dropbox
 * client can never take Microsoft's path). Drive deletions always go to the trash (owner's
 * decision 2): `trash` is never passed. Drive also gets the remote's Google Docs export-size cache
 * (`d1ExportSizes`, Task 10), so its documents are exported. Dropbox has no name set:
 * `encodeNames` is not offered for it (`nameCodecOf` answers null).
 *
 * pCloud (the pCloud plan of 2026-11-29) is an OAuth type too, with a fixed token that is never
 * refreshed (R3): its arm of `createProvider` is its own outer `case`, which builds
 * `fixedAccessTokens(cfg.accessToken, store)`; `accessTokens` (and with it any token endpoint) is
 * reachable only from the block of the three refresh-token types. Its client has no tenant, and
 * it has no name set (`nameCodecOf` answers null). It is connected and reconnected through
 * src/api/oauth.ts like the other OAuth types.
 *
 * Name encoding (`encodeNames`, S3, Google Drive and OneDrive only): a remote with the option on
 * stores names it cannot hold through its type's codec (name-codec.ts); `nameCodecOf` hands it
 * out. Absent means off (a remote saved before the option existed). S3 reads it from the form
 * (a boolean, or absent → false); Drive and OneDrive get it from the connect form and from
 * `PUT /api/remotes/:id` (src/api/oauth.ts, src/api/remotes.ts). WebDAV and SFTP have no set: the
 * field is dropped. S3 and Drive apply their codec inside the adapter; OneDrive's adapter is
 * unchanged and, with the option on, wrapped by `withEncodedNames` (encoded-names.ts), which
 * translates every path and lays ONEDRIVE_ENCODED_CAPABILITIES over its capabilities.
 */
import type { AppKeys } from "../secrets.js";
import { ApiError } from "../http/errors.js";
import { fixedAccessTokens } from "../oauth/fixed-token.js";
import { isTenant, unknownProvider, type OAuthClient } from "../oauth/providers.js";
import { d1TokenStore } from "../oauth/store.js";
import { accessTokens } from "../oauth/tokens.js";
import { createDropboxProvider, DROPBOX_CASE_SENSITIVE_NAMES, type DropboxConfig } from "./dropbox.js";
import { createGdriveProvider, GDRIVE_CASE_SENSITIVE_NAMES, type GdriveConfig } from "./gdrive.js";
import { d1ExportSizes } from "./gdrive-export.js";
import { withEncodedNames } from "./encoded-names.js";
import { parseServiceUrl } from "./http.js";
import { createOnedriveProvider, ONEDRIVE_CASE_SENSITIVE_NAMES, type OnedriveConfig } from "./onedrive.js";
import { createPcloudProvider, PCLOUD_CASE_SENSITIVE_NAMES, type PcloudConfig } from "./pcloud.js";
import { S3_CASE_SENSITIVE_NAMES, createS3Provider, type S3Config } from "./s3.js";
import { createSftpProvider, SFTP_CASE_SENSITIVE_NAMES, type SftpConfig, type SftpDeps } from "./sftp.js";
import { hasNameSet, NAME_CODECS, type NameCodec } from "./name-codec.js";
import { HOST_KEY_PATTERN, privateKeyProblem } from "./sftp-conn.js";
import { isSftpHostKeyType } from "../../shared/sftp-host-keys.js";
import { normalizeSftpHost, SFTP_DEFAULT_PORT, sftpHostProblem, sftpPortProblem } from "./sftp-host.js";
import type { Capabilities, Provider } from "./types.js";
import { WEBDAV_CASE_SENSITIVE_NAMES, createWebdavProvider, type WebdavConfig } from "./webdav.js";

export type RemoteType = "s3" | "webdav" | "sftp" | "gdrive" | "onedrive" | "dropbox" | "pcloud";

export type RemoteConfig =
  | { type: "s3"; config: S3Config }
  | { type: "webdav"; config: WebdavConfig }
  | { type: "sftp"; config: SftpConfig }
  | { type: "gdrive"; config: GdriveConfig }
  | { type: "onedrive"; config: OnedriveConfig }
  | { type: "dropbox"; config: DropboxConfig }
  | { type: "pcloud"; config: PcloudConfig };

/** The remote types connected through OAuth (Plan 3C; Dropbox plan Task 4; pCloud plan Task 4). */
export const OAUTH_TYPES = ["gdrive", "onedrive", "dropbox", "pcloud"] as const;
export type OAuthType = (typeof OAUTH_TYPES)[number];

export const isOAuthType = (t: string): t is OAuthType => (OAUTH_TYPES as readonly string[]).includes(t);

/** Config fields holding credentials: stored sealed, never returned by the API or logged. */
export const SECRET_FIELDS = {
  s3: ["secretAccessKey"],
  webdav: ["password"],
  sftp: ["password", "privateKey", "passphrase"],
  gdrive: ["clientSecret", "refreshToken"],
  onedrive: ["clientSecret", "refreshToken"],
  dropbox: ["clientSecret", "refreshToken"],
  pcloud: ["clientSecret", "accessToken"],
} as const;

/**
 * Whether this build knows remote type `t`. A stored row can hold another type when the database
 * was written by a newer build (e.g. after going back to an older one): such a row is listed and
 * can be deleted, but is never unsealed, built or written (`GET /api/remotes`, the settings export;
 * every config read refuses it first, src/db/remotes.ts `refuseUnknownType`).
 */
export const isRemoteType = (t: string): t is RemoteType => Object.hasOwn(SECRET_FIELDS, t);

/**
 * A stored type this build does not know, as the app shows it (the remotes list, the settings
 * export's notes): the string itself when it has the usual shape of a type id, else "?".
 */
export const shownStoredType = (t: string): string => (/^[a-z0-9_-]{1,32}$/.test(t) ? t : "?");

/**
 * Config flags stored only when true, per type: absent and false are the same value. The settings
 * file's import compares them as `=== true` on both sides (src/engine/settings-file.ts
 * `remoteStatus`); a type without a row has none.
 */
export const TRUE_ONLY_FIELDS: Readonly<Partial<Record<RemoteType, readonly string[]>>> = {
  sftp: ["wholeFiles"],
};

/** The capabilities a remote's type alone decides, known without a config or a connection. */
export type StaticCapabilities = Pick<Capabilities, "caseSensitiveNames">;

/**
 * Per type, the same values that type's Provider declares in `capabilities` (each read from the
 * provider module), so the API's checks and the engine's agree. A new RemoteType must add a row.
 */
const STATIC_CAPABILITIES: Readonly<Record<RemoteType, Readonly<StaticCapabilities>>> = {
  s3: { caseSensitiveNames: S3_CASE_SENSITIVE_NAMES },
  webdav: { caseSensitiveNames: WEBDAV_CASE_SENSITIVE_NAMES },
  // false: mirror with plaintext names onto SFTP is refused, as on WebDAV (Plan 3B owner decision 4).
  sftp: { caseSensitiveNames: SFTP_CASE_SENSITIVE_NAMES },
  // true: names differing in case are different Drive files (D9).
  gdrive: { caseSensitiveNames: GDRIVE_CASE_SENSITIVE_NAMES },
  // false: mirror with plaintext names onto OneDrive is refused, as on WebDAV (D9).
  onedrive: { caseSensitiveNames: ONEDRIVE_CASE_SENSITIVE_NAMES },
  // false: Dropbox paths are case-insensitive; mirror with plaintext names is refused, as on OneDrive (R11).
  dropbox: { caseSensitiveNames: DROPBOX_CASE_SENSITIVE_NAMES },
  // true: pCloud names differing in case are different files and are not normalised (R17, measured at Gate 0).
  pcloud: { caseSensitiveNames: PCLOUD_CASE_SENSITIVE_NAMES },
};

/** The static capabilities of a remote type; null for a type this build does not know. */
export function staticCapabilitiesOf(type: string): Readonly<StaticCapabilities> | null {
  return Object.hasOwn(STATIC_CAPABILITIES, type) ? STATIC_CAPABILITIES[type as RemoteType] : null;
}

/** Longest accepted value of any string field. */
export const MAX_FIELD_LENGTH = 2048;
/** SFTP limits: a private key in characters, a user name and the root folder in UTF-8 bytes. */
const MAX_PRIVATE_KEY_LENGTH = 16_384;
const MAX_SFTP_USERNAME_BYTES = 255;
const MAX_SFTP_ROOT_BYTES = 1024;
const CONTROL_CHARS = /\p{Cc}/u;
const utf8Length = (s: string) => new TextEncoder().encode(s).length;

export interface ProviderDeps {
  fetch?: typeof fetch;
  /** Required for OAuth types: the token store of remote `remoteId` (D1, sealed with `keys`). */
  oauth?: { db: D1Database; keys: AppKeys; remoteId: string };
  /** Test seam for SFTP: the whole-file limit (`maxWholeBytes`). Production passes nothing. */
  sftp?: Pick<SftpDeps, "maxWholeBytes">;
}

/**
 * Builds the adapter of `remote`. An OAuth type without `deps.oauth` is a programming error:
 * ApiError(500, "internal"). Callers outside a Workflow step close the result in a `finally`
 * (`closeProviders`); the Workflow's steps `track` it.
 */
export function createProvider(remote: RemoteConfig, deps: ProviderDeps = {}): Provider {
  const fetchDeps = deps.fetch === undefined ? {} : { fetch: deps.fetch };
  switch (remote.type) {
    case "s3":
      return createS3Provider(remote.config, fetchDeps);
    case "webdav":
      return createWebdavProvider(remote.config, fetchDeps);
    case "sftp":
      return createSftpProvider(remote.config, deps.sftp ?? {});
    case "gdrive":
    case "onedrive":
    case "dropbox": {
      const oauth = deps.oauth;
      if (oauth === undefined) throw new ApiError(500, "internal", "an OAuth remote needs its token store");
      const store = d1TokenStore(oauth.db, oauth.keys, oauth.remoteId);
      const tokensOf = (client: OAuthClient, refreshToken: string) => accessTokens(client, refreshToken, store, fetchDeps);
      switch (remote.type) {
        case "gdrive": {
          const cfg = remote.config;
          const tokens = tokensOf({ provider: "gdrive", clientId: cfg.clientId, clientSecret: cfg.clientSecret }, cfg.refreshToken);
          // Drive: never `trash: false` — deletions go to the trash (owner's decision 2).
          return createGdriveProvider(cfg, { ...fetchDeps, tokens, exportSizes: d1ExportSizes(oauth.db, oauth.remoteId) });
        }
        case "onedrive": {
          const cfg = remote.config;
          const client: OAuthClient = { provider: "onedrive", clientId: cfg.clientId, clientSecret: cfg.clientSecret, tenant: cfg.tenant };
          const onedrive = createOnedriveProvider(cfg, { ...fetchDeps, tokens: tokensOf(client, cfg.refreshToken) });
          return cfg.encodeNames === true ? withEncodedNames(onedrive, NAME_CODECS.onedrive, ONEDRIVE_ENCODED_CAPABILITIES) : onedrive;
        }
        case "dropbox": {
          const cfg = remote.config;
          const tokens = tokensOf({ provider: "dropbox", clientId: cfg.clientId, clientSecret: cfg.clientSecret }, cfg.refreshToken);
          return createDropboxProvider(cfg, { ...fetchDeps, tokens });
        }
        default:
          return unknownProvider(remote);
      }
    }
    case "pcloud": {
      // Its own arm (R3): a fixed token, never refreshed; no token endpoint is reachable from here.
      const oauth = deps.oauth;
      if (oauth === undefined) throw new ApiError(500, "internal", "an OAuth remote needs its token store");
      const cfg = remote.config;
      const tokens = fixedAccessTokens(cfg.accessToken, d1TokenStore(oauth.db, oauth.keys, oauth.remoteId));
      return createPcloudProvider(cfg, { ...fetchDeps, tokens });
    }
    default:
      return unknownProvider(remote);
  }
}

/**
 * What OneDrive's capabilities become with `encodeNames` on: the codec substitutes the names its
 * Windows-style rules refuse and the backslash (`＼`), so the engine no longer refuses them
 * (src/engine/paths.ts `checkLimits`). Its lengths are still measured, on the native names.
 */
export const ONEDRIVE_ENCODED_CAPABILITIES: Readonly<Partial<Capabilities>> = Object.freeze({
  restrictedNames: false,
  backslashInNames: true,
});

/**
 * The name codec of `remote`: its type's set (S3, Google Drive, OneDrive) when `encodeNames` is
 * true, else null (option off or absent, or a type without a set, whatever its config holds).
 */
export function nameCodecOf(remote: RemoteConfig): NameCodec | null {
  if (!hasNameSet(remote.type)) return null;
  return (remote.config as unknown as Record<string, unknown>).encodeNames === true ? NAME_CODECS[remote.type] : null;
}

const invalid = (field: string, rule: string) => new ApiError(400, "invalid_config", `${field} ${rule}`);

/**
 * The `encodeNames` field of a form (Drive and OneDrive: the connect form, a `PUT` body's config):
 * undefined when `raw` is not an object or has no own `encodeNames`; anything but a boolean →
 * ApiError(400, "invalid_config", "encodeNames must be true or false").
 */
export function optionalEncodeNames(raw: unknown): boolean | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || !Object.hasOwn(raw, "encodeNames")) return undefined;
  const v = (raw as Record<string, unknown>).encodeNames;
  if (typeof v !== "boolean") throw invalid("encodeNames", "must be true or false");
  return v;
}

/** Own properties only, so "__proto__" or "toString" never come from the prototype. */
function reader(raw: unknown) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw invalid("config", "must be an object");
  const obj = raw as Record<string, unknown>;
  const get = (k: string): unknown => (Object.hasOwn(obj, k) ? obj[k] : undefined);

  /** A required string; trimmed unless `exact` (passwords keep their spaces). */
  const str = (k: string, exact = false): string => {
    const v = get(k);
    if (typeof v !== "string") throw invalid(k, "is required");
    if (v.length > MAX_FIELD_LENGTH) throw invalid(k, "is too long");
    const out = exact ? v : v.trim();
    if (out.trim() === "") throw invalid(k, "is required");
    return out;
  };
  const optStr = (k: string): string => {
    const v = get(k);
    if (v === undefined) return "";
    if (typeof v !== "string") throw invalid(k, "must be a string");
    if (v.length > MAX_FIELD_LENGTH) throw invalid(k, "is too long");
    return v.trim();
  };
  const bool = (k: string): boolean => {
    const v = get(k);
    if (v === undefined) return false;
    if (typeof v !== "boolean") throw invalid(k, "must be true or false");
    return v;
  };
  const url = (k: string): URL => {
    const parsed = parseServiceUrl(str(k));
    if ("problem" in parsed) throw invalid(k, parsed.problem);
    return parsed.url;
  };
  /** A string kept exactly as sent (secrets): absent → "" when `optional`, else "is required". */
  const exact = (k: string, opts: { max: number; optional: boolean }): string => {
    const v = get(k);
    if (v === undefined && opts.optional) return "";
    if (typeof v !== "string") throw invalid(k, opts.optional ? "must be a string" : "is required");
    if (v.length > opts.max) throw invalid(k, "is too long");
    if (!opts.optional && v.trim() === "") throw invalid(k, "is required");
    return v;
  };
  return { get, str, optStr, bool, url, exact };
}

type Reader = ReturnType<typeof reader>;

/**
 * An SFTP host and port (absent → 22), checked with sftp-host.ts's rules; the host comes back
 * normalised (trimmed, lower-cased). Used by `validateRemoteConfig` and by the host-key endpoint.
 */
export function validateSftpAddress(raw: unknown): { host: string; port: number } {
  return sftpAddress(reader(raw));
}

function sftpAddress(r: Reader): { host: string; port: number } {
  const host = r.str("host");
  const hostProblem = sftpHostProblem(host); // normalises by itself
  if (hostProblem !== null) throw invalid("host", hostProblem);
  const rawPort = r.get("port");
  let port: number = SFTP_DEFAULT_PORT;
  if (rawPort !== undefined) {
    if (typeof rawPort !== "number") throw invalid("port", "must be a number");
    port = rawPort;
  }
  const portProblem = sftpPortProblem(port);
  if (portProblem !== null) throw invalid("port", portProblem);
  return { host: normalizeSftpHost(host), port };
}

/**
 * "" (the login folder), or a folder: trimmed, trailing "/" removed ("/" itself stays "/", the
 * server's top folder), no control characters, no empty, "." or ".." segment, ≤ 1024 bytes.
 */
function sftpRoot(r: Reader): string {
  const trimmed = r.optStr("root");
  if (CONTROL_CHARS.test(trimmed)) throw invalid("root", "must not contain control characters");
  const root = /^\/+$/.test(trimmed) ? "/" : trimmed.replace(/\/+$/, "");
  if (utf8Length(root) > MAX_SFTP_ROOT_BYTES) throw invalid("root", "is too long");
  if (root !== "" && root !== "/") {
    for (const seg of (root.startsWith("/") ? root.slice(1) : root).split("/")) {
      if (seg === "") throw invalid("root", "must not contain empty segments");
      if (seg === "." || seg === "..") throw invalid("root", "must not contain '.' or '..' segments");
    }
  }
  return root;
}

const KEY_PROBLEMS = {
  "not a private key": ["privateKey", "is not a private key"],
  "passphrase is missing or wrong": ["passphrase", "is missing or wrong"],
  "key type is not supported": ["privateKey", "is of a type this app cannot use (prefer ECDSA P-384 or P-521, or RSA of 4096 bits; Ed25519, ECDSA P-256 and RSA from 2048 bits are accepted)"],
} as const;

async function validateSftp(r: Reader): Promise<SftpConfig> {
  const { host, port } = sftpAddress(r);

  const username = r.str("username");
  if (CONTROL_CHARS.test(username)) throw invalid("username", "must not contain control characters");
  if (utf8Length(username) > MAX_SFTP_USERNAME_BYTES) throw invalid("username", "is too long");

  const rawAuth = r.get("auth");
  const auth = rawAuth === "password" ? "password" : rawAuth === "key" ? "key" : null;
  if (auth === null) throw invalid("auth", 'must be "password" or "key"');
  // The other method's secrets are stored as "" whatever was sent.
  let password = "";
  let privateKey = "";
  let passphrase = "";
  if (auth === "password") {
    password = r.str("password", true);
  } else {
    privateKey = r.exact("privateKey", { max: MAX_PRIVATE_KEY_LENGTH, optional: false });
    passphrase = r.exact("passphrase", { max: MAX_FIELD_LENGTH, optional: true });
  }

  const root = sftpRoot(r);
  // Absent or false → off, not stored; anything but a boolean → 400.
  const wholeFiles = r.bool("wholeFiles");

  const pin = r.get("hostKeySha256");
  const pinRequired = "is required — fetch the server's host key and confirm it";
  if (typeof pin !== "string" || pin.trim() === "") throw invalid("hostKeySha256", pinRequired);
  const hostKeySha256 = pin.trim();
  if (!HOST_KEY_PATTERN.test(hostKeySha256)) {
    throw invalid("hostKeySha256", "is not a SHA256 fingerprint — fetch the server's host key and confirm it");
  }
  // The pinned key's type (plan 2026-12-15, Ruling 4): optional, one of the five host-key types,
  // stored only when sent. It orders the host-key offer and nothing else (hostKeyOrderFor).
  const rawType = r.get("hostKeyType");
  let hostKeyType: string | undefined;
  if (rawType !== undefined) {
    if (!isSftpHostKeyType(rawType)) throw invalid("hostKeyType", "is not a host key type — fetch the server's host key again");
    hostKeyType = rawType;
  }

  // Last: it loads ssh2 and signs a test string. The reason is fixed text, never the key.
  if (auth === "key") {
    const problem = await privateKeyProblem(privateKey, passphrase);
    if (problem !== null) {
      const [field, rule] = KEY_PROBLEMS[problem];
      throw invalid(field, rule);
    }
  }

  return {
    host,
    port,
    username,
    auth,
    password,
    privateKey,
    passphrase,
    hostKeySha256,
    ...(hostKeyType !== undefined ? { hostKeyType } : {}),
    root,
    ...(wholeFiles ? { wholeFiles: true as const } : {}),
  };
}

/** Longest accepted OAuth client id; the client secret is kept exactly as sent, at most MAX_FIELD_LENGTH. */
const MAX_CLIENT_ID_LENGTH = 512;
/** OneDrive's tenant when the form leaves it empty: personal and work accounts both sign in. */
const DEFAULT_TENANT = "common";

/**
 * The client fields of a connect form: clientId (trimmed, no whitespace or control characters;
 * Dropbox's app key), clientSecret (kept exactly as sent; Dropbox's app secret), and for OneDrive
 * tenant (absent or empty → "common"; a tenant id, a domain, or "consumers" / "organizations" /
 * "common"). Google, Dropbox and pCloud have no tenant. Field-named 400s, never values.
 */
export function validateOAuthClient(type: OAuthType, raw: unknown): OAuthClient {
  const r = reader(raw);
  const clientId = r.str("clientId");
  if (clientId.length > MAX_CLIENT_ID_LENGTH) throw invalid("clientId", "is too long");
  if (/[\s\p{Cc}]/u.test(clientId)) throw invalid("clientId", "must not contain spaces or control characters");
  const clientSecret = r.exact("clientSecret", { max: MAX_FIELD_LENGTH, optional: false });
  if (CONTROL_CHARS.test(clientSecret)) throw invalid("clientSecret", "must not contain control characters");
  switch (type) {
    case "gdrive":
      return { provider: "gdrive", clientId, clientSecret };
    case "dropbox":
      return { provider: "dropbox", clientId, clientSecret };
    case "pcloud":
      return { provider: "pcloud", clientId, clientSecret };
    case "onedrive": {
      const tenant = r.optStr("tenant") || DEFAULT_TENANT;
      if (!isTenant(tenant)) {
        throw invalid("tenant", 'must be a tenant id, a domain, or "consumers", "organizations" or "common"');
      }
      return { provider: "onedrive", clientId, clientSecret, tenant };
    }
    default:
      return unknownProvider(type);
  }
}

/**
 * Checks and normalizes a remote form. Throws ApiError(400, "invalid_config") naming the field.
 * Async: an SFTP private key is parsed (ssh2 is loaded lazily) and test-signed. OAuth types are
 * never saved from a form: they are connected with POST /api/oauth/start.
 */
export async function validateRemoteConfig(type: string, raw: unknown): Promise<RemoteConfig> {
  if (isOAuthType(type)) throw invalid("type", "is connected with POST /api/oauth/start");
  if (type !== "s3" && type !== "webdav" && type !== "sftp") throw invalid("type", 'must be "s3", "webdav" or "sftp"');
  const r = reader(raw);
  if (type === "sftp") return { type, config: await validateSftp(r) };
  if (type === "s3") {
    r.url("endpoint");
    return {
      type,
      config: {
        endpoint: r.str("endpoint"),
        region: r.str("region"),
        bucket: r.str("bucket"),
        accessKeyId: r.str("accessKeyId"),
        secretAccessKey: r.str("secretAccessKey"),
        pathStyle: r.bool("pathStyle"),
        prefix: r.optStr("prefix").replace(/^\/+|\/+$/g, ""),
        fixedPartSize: r.bool("fixedPartSize"),
        // Absent → false; anything but a boolean → 400.
        encodeNames: r.bool("encodeNames"),
      },
    };
  }
  const base = r.url("baseUrl");
  const username = r.str("username");
  if (username.includes(":")) throw invalid("username", "must not contain ':'");
  const path = base.pathname.endsWith("/") ? base.pathname : `${base.pathname}/`;
  return {
    type,
    config: { baseUrl: `${base.protocol}//${base.host}${path}`, username, password: r.str("password", true) },
  };
}
