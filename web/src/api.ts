/**
 * The SPA's only door to the Worker API. Same-origin fetches with the session's cookies; writes
 * always send `Content-Type: application/json` (with a JSON body), which together with the
 * browser's `Origin` header is what the Worker's CSRF guard requires. Credentials only ever
 * travel in request bodies, never in a URL, and are never stored by this module.
 */

import type { Run, RunKind, VerifyMode } from "./run-types.js";
import { sentence } from "./text.js";

/** The remote types entered in the add/edit form (credentials typed by the user). */
export type FormRemoteType = "s3" | "webdav" | "sftp";
/**
 * The remote types connected through the provider's sign-in page (Plan 3C; Dropbox, its plan's
 * Task 8; pCloud, its plan's Task 8). The one list the type and `isOAuthType` are made from, so a
 * parse of untrusted input (a memo, a settings file) cannot miss a type.
 */
export const OAUTH_TYPES = ["gdrive", "onedrive", "dropbox", "pcloud"] as const;
export type OAuthType = (typeof OAUTH_TYPES)[number];
export type RemoteType = FormRemoteType | OAuthType;

export const isOAuthType = (t: string): t is OAuthType => (OAUTH_TYPES as readonly string[]).includes(t);

/**
 * The `default` of an exhaustive `switch` on a remote type: it compiles only when every type has
 * its arm, so no arm stands for "the other provider". Reached only with a value the types did not
 * expect.
 */
export function unknownType(type: never): never {
  throw new Error(`unknown remote type: ${String(type)}`);
}

export interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  /** Write-only: always null in responses; null in a PUT keeps the stored value. */
  secretAccessKey: string | null;
  pathStyle: boolean;
  fixedPartSize: boolean;
  /**
   * "Encode special names". Always a boolean in responses (absent in the stored config → false);
   * in a PUT an absent field keeps the stored value, and a change clears the index of every job
   * using the remote (409 run_active while one runs).
   */
  encodeNames?: boolean;
}

export interface WebdavConfig {
  baseUrl: string;
  username: string;
  /** Write-only: always null in responses; null in a PUT keeps the stored value. */
  password: string | null;
}

/**
 * An SFTP remote. The secrets are write-only (null in responses). In a PUT an absent secret keeps
 * the stored one. `privateKey` and `passphrase` are one secret: a new key is always sent with its
 * passphrase ("" when the key has none), and a passphrase is never sent without a key (400).
 * Changing host, port or `hostKeySha256` needs the secret sent again.
 */
export interface SftpConfig {
  host: string;
  port: number;
  username: string;
  auth: "password" | "key";
  password?: string;
  privateKey?: string;
  passphrase?: string;
  /** The folder the remote is limited to; "" is the folder the login lands in. */
  root: string;
  /** "SHA256:…", as `fetchSftpHostKey` answered it and the user confirmed it. */
  hostKeySha256: string;
  /**
   * The pinned key's type, as the fetch answered it (one of the five host-key types,
   * shared/sftp-host-keys.ts): every connection asks for that type first. Absent for a pin saved
   * without it; a PUT without it stores none, so the form sends it with the pin on every save.
   */
  hostKeyType?: string;
  /**
   * "This server takes whole files only": each file is sent in one write. Stored only when true
   * (a response holds `wholeFiles: true` or nothing), and a PUT without it switches it off, so the
   * form sends it on every save. A change while a job using the remote runs → 409 run_active.
   */
  wholeFiles: boolean;
}

/** Why an OAuth remote must be reconnected: the refresh token was revoked or expired, or the client was refused. */
export type ReconnectReason = "revoked" | "client_rejected";

/**
 * One remote as the API shows it. A Google Drive remote's config is `{ clientId, account,
 * encodeNames, clientSecret: null, refreshToken: null }`; a OneDrive one's adds `tenant` and
 * `driveType`; a Dropbox one's is `{ clientId, account, team?, clientSecret: null, refreshToken:
 * null }` (`team: true` only for a team member's account; no `encodeNames`: Dropbox has no name
 * set); a pCloud one's is `{ clientId, account, region, clientSecret: null, accessToken: null }`
 * (`region` "us" or "eu"; no `encodeNames`: pCloud has no name set; `accessExpiresAt` is always
 * null: pCloud reports no expiry).
 */
export interface PublicRemote {
  id: string;
  name: string;
  type: RemoteType;
  /** null when the stored config cannot be opened: everything must be entered again. */
  config: Record<string, unknown> | null;
  hasSecret: boolean;
  /** OAuth types only: "reconnect" once the provider refused the stored authorization. */
  auth?: "ok" | "reconnect";
  /** With auth "reconnect". */
  reconnectReason?: ReconnectReason;
  /** OAuth types with a token row: when the access expires (ms), as the provider reported it; null: not reported. */
  accessExpiresAt?: number | null;
}

/**
 * A stored remote whose type this build does not know (a database written by a newer build): the
 * server lists only its id, its name and the stored type, and it can only be deleted.
 */
export interface UnknownTypeRemote {
  id: string;
  name: string;
  type: string;
  config: null;
  hasSecret: false;
  unknown: true;
}

export const isUnknownTypeRemote = (r: PublicRemote | UnknownTypeRemote): r is UnknownTypeRemote =>
  (r as { unknown?: unknown }).unknown === true;

/** GET /api/remotes/attention: an OAuth remote whose access has ended ("expired", or flagged: "reconnect"). */
export interface AttentionRemote {
  id: string;
  name: string;
  type: OAuthType;
  why: "expired" | "reconnect";
}

/**
 * POST /api/oauth/start. A connect sends the new remote's name and client, or instead of the
 * client `appFrom`: the id of an existing remote of the same type whose app (client ID, secret
 * and, OneDrive, tenant) the Worker copies, so no secret is sent; a reconnect sends the remote's
 * id and, only when the user typed one, a new client secret (else the stored one is kept), and
 * `sameApp: true` to have the Worker also save the client secret, once the sign-in proved it,
 * for the other remotes of the same app (the callback's redirect then carries
 * `secret_updated` and maybe `secret_failed`).
 *
 * A failed sign-in may be kept by the Worker, sealed, for 15 minutes: its error redirect then
 * carries a `retry` token. `retryOAuth` starts a new sign-in from that kept request (the same body
 * as above, never sent again by the browser, so no secret is typed again); `discardOAuthRetry`
 * deletes it. The token travels in the JSON body only.
 */
export type OAuthStartInput =
  | { type: OAuthType; name: string; config: { clientId: string; clientSecret: string; tenant?: string; encodeNames?: boolean } }
  | { type: OAuthType; name: string; appFrom: string; config?: { encodeNames?: boolean } }
  | { remoteId: string; config?: { clientSecret: string }; sameApp?: true };

export type RemoteInput =
  | { name: string; type: "s3"; config: S3Config }
  | { name: string; type: "webdav"; config: WebdavConfig }
  | { name: string; type: "sftp"; config: SftpConfig };

/** `note`: something worth knowing about a connection that works (e.g. an SFTP server without atomic rename). */
export type TestResult = { ok: true; note?: string } | { ok: false; detail: string };

/**
 * An SFTP server's host key, fetched without logging in. `notice` is the API's reminder to compare
 * the fingerprint with the server's real one, obtained another way, before saving it.
 */
export interface SftpHostKey {
  sha256: string;
  type: string;
  /** An RSA key's size in bits (reported, never enforced; absent when not RSA or unreadable). */
  bits?: number;
  notice: string;
}

export interface ListedEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  mtime: number | null;
}

/**
 * A name the remote listed but cannot represent (an S3 folder with an empty name, an object
 * whose key ends in "/", a WebDAV child the server would not describe, two Google Drive items
 * with one name, a Google or OneNote item with no file, a document too large to export). `path`
 * is raw, from the remote's root.
 */
export interface UnsupportedEntry {
  path: string;
  isDir: boolean;
  reason:
    | "name"
    | "undescribed"
    | "size"
    | "link"
    | "duplicate"
    | "native"
    | "export_too_large"
    | "export_failed"
    /** The server sent the name in a form the app cannot address (not valid UTF-8, a . or .. part, an encoded /, or a / inside an S3 key from a server that ignores the delimiter). */
    | "unaddressable";
}

export interface DirPage {
  /**
   * The display name of each segment of the folder listed (`[]` for the root), through the
   * remote's name codec: for showing only, never sent back. Absent from an older Worker.
   */
  segments?: string[];
  entries: ListedEntry[];
  cursor?: string;
  /** Only on the first page of a folder, and only when there are such names. */
  unsupported?: UnsupportedEntry[];
}

/**
 * Who is signed in: a verified Access identity (`teamDomain` is null when the app is not set up
 * with one: it needs none), or the local development bypass.
 */
export type Identity = { mode: "access"; email: string; teamDomain: string | null } | { mode: "dev" };

export interface Settings {
  fingerprint: string;
  /** ACCESS_TEAM_DOMAIN and ACCESS_AUD are both set. Optional: `identity.mode` says who protects the app. */
  accessConfigured: boolean;
  version: string;
  /** The ECS1 file format version this build writes. */
  formatVersion: number;
  chunkSize: number;
  identity: Identity | null;
  /** True when ALLOWED_EMAILS holds exactly one valid address. Never the address. */
  allowedEmailSet: boolean;
}

/**
 * The settings file (Plan 3D decision 16) as the server writes it: remotes with their public
 * config without secrets, jobs naming their remotes. The page sends it back as it was read (the
 * server parses and checks it); this type is only what the page reads of it.
 */
export interface SettingsFile {
  /** The second is the id written under the project's former name. */
  format: "storagerelay-settings" | "edgecrypt-sync-settings";
  version: 1;
  exportedAt: string;
  appVersion: string;
  keyFingerprint: string;
  remotes: { name: string; type: string; config: Record<string, unknown> | null }[];
  warnings?: string[];
  jobs: { name: string; srcRemote: string; dstRemote: string }[];
}

export type ImportRemoteStatus = "present" | "present_differs" | "missing";
export type ImportJobStatus = "create" | "already_there" | "name_taken" | "blocked_remote" | "invalid";

/** One remote of an import plan: the file's name, type and config (no secret), and how it matches here. */
export interface ImportPlanRemote {
  name: string;
  type: string;
  status: ImportRemoteStatus;
  config: Record<string, unknown> | null;
}

/** One job of an import plan; `reason` is a fixed server sentence (never a value from the file but a name). */
export interface ImportPlanJob {
  index: number;
  name: string;
  status: ImportJobStatus;
  reason?: string;
}

/** What importing a settings file would do here (POST /api/settings/import/plan). Writes nothing. */
export interface ImportPlan {
  keyMatches: boolean;
  remotes: ImportPlanRemote[];
  jobs: ImportPlanJob[];
  /** How many jobs an apply creates. */
  create: number;
  /** Apply is bound to it: another plan at apply time is 409 import_changed. */
  planHash: string;
}

/** What an apply did: the jobs created (switched off, mirror deletions off) and those skipped, with why. */
export interface ImportResult {
  created: { index: number; id: string; name: string }[];
  skipped: ImportPlanJob[];
}

export type Transform = "encrypt" | "decrypt" | "plain";
export type JobKind = "migrate" | "backup";

/** A 5-field cron expression evaluated on the wall clock of an IANA time zone. */
export interface JobSchedule {
  cron: string;
  tz: string;
}

/** What a client sets on a job (POST, or PUT with any subset). */
export interface JobInput {
  name: string;
  srcRemoteId: string;
  srcPath: string;
  dstRemoteId: string;
  dstPath: string;
  transform: Transform;
  kind: JobKind;
  encryptNames: boolean;
  includeGlob: string | null;
  excludeGlob: string | null;
  concurrency: 1 | 2 | 3;
  partSizeMib: number;
  strict: boolean;
  schedule: JobSchedule | null;
  enabled: boolean;
  /** Mirror deletions: delete destination files whose source file is gone. Off by default. */
  mirror: boolean;
  /** Previous versions kept per file in `.ecs-versions` at the destination; 0 (the default) is off. */
  keepVersions: number;
  /** Versions older than this many days are deleted; null is no age limit. */
  keepVersionDays: number | null;
  /**
   * "Email me when this job finishes": a run that succeeded is emailed too (failures always are,
   * while notifications are on). Off by default; may be changed while a run is active.
   */
  notifyOnSuccess: boolean;
}

/**
 * A job's last skipped scheduled occurrence (src/db/jobs.ts JobSkip): `active`, its previous run
 * was still running; `reconnect`, a remote needed a reconnect; `unknown_type`, the app did not know
 * a remote's type (`remoteName`, null once deleted).
 */
export interface JobSkip {
  /** When it was skipped (ms). */
  at: number;
  /** Skips in a row against the same run (or remote). */
  count: number;
  why: "active" | "reconnect" | "unknown_type";
  remoteName: string | null;
}

export interface Job extends JobInput {
  id: string;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  /** The next scheduled start (UTC ISO), null without an enabled schedule. */
  nextRun: string | null;
  /** The last skipped scheduled occurrence, until a transfer run of the job is created after it; else null. Read-only. */
  lastSkip: JobSkip | null;
}

/** The fields of a job the shell needs. */
export type JobSummary = Pick<Job, "id" | "name">;

export type { Run, RunKind, RunStatus, VerifyMode } from "./run-types.js";

export type ItemStatus = "pending" | "active" | "done" | "skipped" | "failed";

/** `verify`: a finding of a verify run (its status: failed = damaged, skipped = not verified). */
export type ItemAction = "pending" | "copy" | "skip" | "delete" | "verify";

/**
 * One file of a run. `path` is as the API reports it; the UI never derives other paths to act on
 * (text.ts itemNames shows a restored file's name from `dstPath`, for display only). `error`
 * is a fixed server text (for a finding, the sentence of its code); it is shown as text only.
 */
export interface RunItem {
  path: string;
  size: number;
  mtime: number | null;
  action: ItemAction;
  status: ItemStatus;
  dstPath: string | null;
  partsTotal: number | null;
  partsDone: number;
  error: string | null;
  attempts: number;
  /** A finding only: 0 for the live copy, else the time (ms) of the previous version checked. */
  versionAt?: number;
}

export interface ItemPage {
  items: RunItem[];
  cursor?: string;
}

export interface SchedulePreview {
  /** A plain-English summary for simple expressions, null otherwise. */
  summary: string | null;
  /** The zone as the server canonicalised it (possibly a legacy alias such as Asia/Calcutta). */
  tz: string;
  /** The next starts as UTC ISO strings. */
  nextRuns: string[];
}

export type Method = "GET" | "POST" | "PUT" | "DELETE";

/** A failed API call: `status` 0 means the request never got an answer. */
export class ApiFailure extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiFailure";
    this.status = status;
    this.code = code;
  }
}

export const ACCESS_EXPIRED_MESSAGE = "Your Cloudflare Access session expired — reload the page";
/** Access sent the request to its login page: reloading the page signs in again. */
export const ACCESS_REDIRECT_MESSAGE = "Your Cloudflare Access session expired — reload to sign in again";

function envelopeOf(body: unknown): { code: string; message: string } | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const error = (body as { error?: unknown }).error;
  if (typeof error !== "object" || error === null) return undefined;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return typeof code === "string" && typeof message === "string" ? { code, message } : undefined;
}

function failureWithoutEnvelope(status: number): ApiFailure {
  switch (status) {
    case 502:
      return new ApiFailure(status, "bad_gateway", "The app could not be reached through Cloudflare (502) — try again in a moment");
    case 503:
      return new ApiFailure(status, "unavailable", "The app is temporarily unavailable (503) — try again in a moment");
    case 504:
      return new ApiFailure(status, "gateway_timeout", "The app took too long to answer (504) — try again");
    default:
      return new ApiFailure(status, "http_error", `The request failed (HTTP ${status})`);
  }
}

/**
 * The ApiFailure for a non-2xx answer: the server's envelope (`{ error: { code, message } }`) when
 * `body` is one, else a fixed text for the status. `body` is the parsed JSON, or undefined when the
 * answer was not JSON. A 401 is always the Access-expired message, whatever the body says.
 */
export function httpFailure(status: number, body: unknown): ApiFailure {
  if (status === 401) return new ApiFailure(401, "access_denied", ACCESS_EXPIRED_MESSAGE);
  const envelope = envelopeOf(body);
  if (envelope === undefined) return failureWithoutEnvelope(status);
  return new ApiFailure(status, envelope.code, sentence(envelope.message));
}

async function readJson(res: Response): Promise<{ ok: true; value: unknown } | { ok: false }> {
  try {
    return { ok: true, value: JSON.parse(await res.text()) as unknown };
  } catch {
    return { ok: false };
  }
}

/**
 * Calls the Worker API. Resolves with the parsed JSON body (undefined for 204); rejects with an
 * ApiFailure carrying the server's error code and a message fit to show the user.
 */
export async function api<T>(method: Method, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  // The Worker API never redirects. Cloudflare Access does, by default, when the session has
  // expired: to its login page on another origin. Followed by fetch, that fails as a CORS error
  // ("check your connection"); "manual" turns it into an opaque redirect we can name.
  const init: RequestInit = { method, credentials: "same-origin", headers, cache: "no-store", redirect: "manual" };
  if (method !== "GET") {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body ?? {});
  }

  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiFailure(0, "network", "Could not reach the app — check your connection and try again");
  }

  if (res.type === "opaqueredirect") throw new ApiFailure(401, "access_denied", ACCESS_REDIRECT_MESSAGE);
  // Access answers an expired session with a 401 when so configured, whatever the body says.
  if (res.status === 401) throw new ApiFailure(401, "access_denied", ACCESS_EXPIRED_MESSAGE);
  if (res.status === 204) return undefined as T;

  const parsed = await readJson(res);
  if (!res.ok) throw httpFailure(res.status, parsed.ok ? parsed.value : undefined);
  if (!parsed.ok) {
    throw new ApiFailure(res.status, "bad_response", "The app sent an unexpected answer — reload the page");
  }
  return parsed.value as T;
}

const remotePath = (id: string) => `/api/remotes/${encodeURIComponent(id)}`;

/**
 * Every stored remote, those of a type this build does not know included: for the Remotes page,
 * which shows such a row with only Delete.
 */
export const listAllRemotes = () => api<(PublicRemote | UnknownTypeRemote)[]>("GET", "/api/remotes");

/** The remotes this build can use (every other page: pickers, names, browsing, setup). */
export const listRemotes = async (): Promise<PublicRemote[]> =>
  (await listAllRemotes()).filter((r): r is PublicRemote => !isUnknownTypeRemote(r));

/** The remotes that need a reconnect now, for the banner (one small query on the server, nothing unsealed). */
export function remotesAttention(): Promise<{ remotes: AttentionRemote[] }> {
  return api<{ remotes: AttentionRemote[] }>("GET", "/api/remotes/attention");
}

export const createRemote = (input: RemoteInput) => api<{ id: string }>("POST", "/api/remotes", input);

export const updateRemote = (id: string, input: RemoteInput) => api<{ id: string }>("PUT", remotePath(id), input);

/** Renames a remote (a Google Drive or OneDrive remote: with its stored "Encode special names" kept). */
export const renameRemote = (id: string, name: string) => api<{ id: string }>("PUT", remotePath(id), { name });

/**
 * Saves a Google Drive or OneDrive remote's name and a changed "Encode special names": the only
 * config field PUT changes on a connected remote. Sent only when the option changed: the change
 * clears the index of every job using the remote, and is refused (409 run_active) while one runs.
 */
export const updateOAuthRemote = (id: string, name: string, encodeNames: boolean) =>
  api<{ id: string }>("PUT", remotePath(id), { name, config: { encodeNames } });

export const deleteRemote = (id: string) => api<void>("DELETE", remotePath(id));

/**
 * Starts connecting (or reconnecting) a Google Drive, OneDrive, Dropbox or pCloud remote: answers the provider's
 * sign-in URL, to be opened as a top-level navigation. The client secret travels in the body only.
 */
export const startOAuth = (input: OAuthStartInput) => api<{ authorizeUrl: string }>("POST", "/api/oauth/start", input);

/** POST /api/oauth/retry: a new sign-in from the kept request of a failed one (404 `retry_gone` when it is no longer kept). */
export const retryOAuth = (retry: string) => api<{ authorizeUrl: string }>("POST", "/api/oauth/retry", { retry });

/** POST /api/oauth/retry/discard: deletes the kept request (204). */
export const discardOAuthRetry = (retry: string) => api<void>("POST", "/api/oauth/retry/discard", { retry });

export const testRemote = (id: string) => api<TestResult>("POST", `${remotePath(id)}/test`);

/** The host key an SFTP server presents (no login is attempted). 502 remote_error when it cannot be fetched. */
/**
 * `savedType`: the type of the pin the form compares with ("" for a pin saved without one), so the
 * server shows the key of that type; left out for a new remote, another host or port, or "Use the
 * server's strongest key".
 */
export const fetchSftpHostKey = (host: string, port: number, savedType?: string) =>
  api<SftpHostKey>("POST", "/api/remotes/sftp-host-key", { host, port, ...(savedType !== undefined ? { savedType } : {}) });

/**
 * One page of a folder on a remote; pass the previous page's `cursor` for the next one. The folder
 * and the cursor travel in the POST body, never in the URL (folder names stay out of logs).
 */
export function listRemoteDir(id: string, path: string, cursor?: string): Promise<DirPage> {
  const body: { path: string; cursor?: string } = { path };
  if (cursor !== undefined) body.cursor = cursor;
  return api<DirPage>("POST", `${remotePath(id)}/list`, body);
}

/* ------------------------------------------------------------------ browse (Plan 3D) */

/** What a browse request is about: a remote (rooted at its root) or a job's backup (its destination folder). */
export type BrowseScope = { remoteId: string } | { jobId: string };

/** One segment of a stored path as the server shows it: decrypted when it is an encrypted name under this key. */
export interface DisplaySegment {
  /**
   * As stored: what the client sends back. A long encrypted name stored as nested piece folders
   * is one segment whose `stored` is its whole group, its segments joined with "/".
   */
  stored: string;
  name: string;
  decrypted: boolean;
}

export interface BrowseEntry {
  /** The display name: decrypted when `nameDecrypted`, else the stored name. */
  name: string;
  /**
   * The last stored segment of `path`, or for a long encrypted name stored as nested piece folders
   * its whole group (segments joined with "/"): `path` always ends with it.
   */
  storedName: string;
  /** The stored path from the remote's root (what the client sends back). */
  path: string;
  isDir: boolean;
  size: number;
  mtime: number | null;
  nameDecrypted: boolean;
  /** The previous-versions folder name (never listed at a job's root). */
  reserved: boolean;
  /** A document the provider exports when it is read: `size` is an estimate. */
  exported: boolean;
}

/** One page of `POST /api/browse/list`. */
export interface BrowsePage {
  /** "" for a remote; the job's destination folder for a job. */
  root: string;
  /** The breadcrumb of the folder shown, from the remote's root. */
  segments: DisplaySegment[];
  entries: BrowseEntry[];
  cursor?: string;
  unsupported?: UnsupportedEntry[];
}

/**
 * Why a file is not decrypted: it starts like an encrypted file but does not open under this
 * deployment's key (`wrong_key`, `bad_header`, `corrupt`), or, in the backup of a job that
 * encrypts, it is not an encrypted file of this app at all (`not_encrypted`: the job did not write
 * it, or it was replaced at the storage). Each is downloadable only as stored.
 */
export type InspectionProblem = "wrong_key" | "bad_header" | "corrupt" | "not_encrypted";

/** `POST /api/browse/inspect`: what one item is. Read `problem` before `encrypted`. */
export interface Inspection {
  isDir: boolean;
  size: number;
  mtime: number | null;
  /** An encrypted file that opens under this key (false whenever `problem` is set). */
  encrypted: boolean;
  plaintextSize?: number;
  chunkSize?: number;
  problem?: InspectionProblem;
  validator: string | null;
  exported: boolean;
  downloadable: boolean;
  reason?: "too_large" | "problem" | "is_folder";
}

/** `POST /api/browse/download`: a ticket for one GET, valid two minutes, for this user only. */
export interface DownloadTicket {
  ticket: string;
  /** The name the browser saves the file under. */
  name: string;
  size: number;
  decrypted: boolean;
  exported: boolean;
}

export type VersionState = "present" | "missing" | "unrecorded" | "duplicate" | "unchecked";
export type VersionReason = "replaced" | "deleted";

/** One previous version of a file; `at` is the time in its stored name. */
export interface VersionView {
  at: number;
  stamp: string;
  size: number;
  reason: VersionReason | null;
  state: VersionState;
}

/** `POST /api/browse/versions`; `incomplete` when the listing was cut short (rows `unchecked`). */
export interface FileVersions {
  name: string;
  versions: VersionView[];
  incomplete?: true;
}

/** One row of `POST /api/browse/versions/all`. */
export interface JobVersionRow {
  /** The file's display path inside the job's folder. */
  segments: DisplaySegment[];
  /** The stored destination path of the file (for download and the per-file list). */
  path: string;
  at: number;
  size: number;
  reason: VersionReason;
}

export interface JobVersionsPage {
  versions: JobVersionRow[];
  cursor?: string;
}

/** Only the one scope field, so nothing else of the caller's object travels. */
const scopeBody = (scope: BrowseScope): BrowseScope =>
  "jobId" in scope ? { jobId: scope.jobId } : { remoteId: scope.remoteId };

/**
 * One page of a folder (stored path) of a remote or a job's backup, names decrypted where they
 * can be. The path and the cursor travel in the POST body, never in the URL.
 */
export function browseList(scope: BrowseScope, path: string, cursor?: string): Promise<BrowsePage> {
  const body: Record<string, string> = { ...scopeBody(scope), path };
  if (cursor !== undefined) body["cursor"] = cursor;
  return api<BrowsePage>("POST", "/api/browse/list", body);
}

/** What the file or folder at `path` is (reads its first bytes at most). */
export const browseInspect = (scope: BrowseScope, path: string) =>
  api<Inspection>("POST", "/api/browse/inspect", { ...scopeBody(scope), path });

/**
 * Asks for a download ticket: of the file at `path`, or (`versionAt`, a job scope only) of its
 * previous version kept at that time. `asStored` asks for the stored bytes, never decrypted.
 */
export function browseDownload(
  scope: BrowseScope,
  path: string,
  opts: { versionAt?: number; asStored?: boolean } = {},
): Promise<DownloadTicket> {
  const body: Record<string, string | number | boolean> = { ...scopeBody(scope), path };
  if (opts.versionAt !== undefined) body["versionAt"] = opts.versionAt;
  if (opts.asStored === true) body["asStored"] = true;
  return api<DownloadTicket>("POST", "/api/browse/download", body);
}

/** The GET that streams a ticket's file: the browser's own download (no file is held in the page). */
export const downloadUrl = (ticket: string) => `/api/browse/download/${encodeURIComponent(ticket)}`;

/** The previous versions of the file at `path` (a stored destination path of the job). */
export const browseVersions = (jobId: string, path: string) => api<FileVersions>("POST", "/api/browse/versions", { jobId, path });

/** A page of every previous version the job keeps, newest first; `reason` filters ("deleted": files gone from the source). */
export function browseAllVersions(jobId: string, opts: { cursor?: string; reason?: VersionReason } = {}): Promise<JobVersionsPage> {
  const body: Record<string, string> = { jobId };
  if (opts.cursor !== undefined) body["cursor"] = opts.cursor;
  if (opts.reason !== undefined) body["reason"] = opts.reason;
  return api<JobVersionsPage>("POST", "/api/browse/versions/all", body);
}

export const getSettings = () => api<Settings>("GET", "/api/settings");

/** GET/PUT /api/settings/notifications: Settings → Notifications (email notifications v1). */
export interface NotificationSettings {
  /** Whether this Worker has the send_email binding. */
  binding: boolean;
  to: string | null;
  from: string | null;
  /** Both addresses saved and the binding present. */
  on: boolean;
  /** The last failed send: Cloudflare's `E_…` code, and when (ms). Never a message; never `binding_missing` (see `binding`). */
  lastError: { code: string; at: number } | null;
  lastSentAt: number | null;
  /**
   * Queued emails that could not be sent after every retry, among those made since the last email
   * sent (`lastSentAt`; all of them when none was): a send that works brings it back to 0.
   */
  failed: number;
}

/** POST /api/settings/notifications/test: sent at once, or the failure's code. */
export type TestEmailResult = { ok: true } | { ok: false; code: string };

const notificationsPath = "/api/settings/notifications";

export const getNotifications = () => api<NotificationSettings>("GET", notificationsPath);

/** Saves both addresses, or turns notifications off with both "". */
export const saveNotifications = (to: string, from: string) => api<NotificationSettings>("PUT", notificationsPath, { to, from });

/** Sends the test email now (409 notifications_off before saving, 429 too_soon within 20 s). */
export const sendTestEmail = () => api<TestEmailResult>("POST", `${notificationsPath}/test`);

export const exportSettingsUrl = "/api/settings/export";

/** The name a settings file is saved under when the server's is missing or not plain. */
export const SETTINGS_FILE_FALLBACK_NAME = "storagerelay-settings.json";

/**
 * The file name of a Content-Disposition header (`attachment; filename="…"`), only when it is made
 * of letters, digits, ".", "_" and "-"; else SETTINGS_FILE_FALLBACK_NAME.
 */
export function exportFileName(contentDisposition: string | null): string {
  const m = /(?:^|;)\s*filename=("?)([A-Za-z0-9._-]+)\1\s*(?:;|$)/i.exec(contentDisposition ?? "");
  const name = m?.[2];
  return name === undefined || name === "." || name === ".." ? SETTINGS_FILE_FALLBACK_NAME : name;
}

/** An export answer that is not the settings file (not a 200, or not JSON). */
export const EXPORT_UNEXPECTED_MESSAGE = "The app sent something other than the settings file — reload the page and export again";

/** `application/json`, with or without parameters (`; charset=utf-8`), in any letter case. */
export function isJsonContentType(contentType: string | null): boolean {
  return contentType !== null && contentType.split(";")[0]!.trim().toLowerCase() === "application/json";
}

/**
 * Fetches the settings file (GET /api/settings/export; each one is audited) for the page to save.
 *
 * DEVIATION (controller ruling, Plan 3D Task 8 review I1): the Global Constraint says downloads
 * are plain links, never a fetch and a blob. This one export is fetched, so that a 409
 * settings_too_large or export_changed, a 500 and above all an expired Cloudflare Access session
 * are shown instead of failing silently in the browser's download list. It is a non-secret JSON
 * file of at most 1 MiB (the server refuses larger ones), so no large or decrypted payload is
 * held in the page, and the CSP is unchanged (connect-src 'self'; saving a blob through
 * `<a download>` is not a navigation the CSP governs). Every other download stays a link.
 */
export async function exportSettings(): Promise<{ blob: Blob; fileName: string; warnings: string[] }> {
  let res: Response;
  try {
    res = await fetch(exportSettingsUrl, {
      method: "GET",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      cache: "no-store",
      redirect: "manual",
    });
  } catch {
    throw new ApiFailure(0, "network", "Could not reach the app — check your connection and try again");
  }
  if (res.type === "opaqueredirect") throw new ApiFailure(401, "access_denied", ACCESS_REDIRECT_MESSAGE);
  if (!res.ok) {
    const parsed = await readJson(res);
    throw httpFailure(res.status, parsed.ok ? parsed.value : undefined);
  }
  // Only the export itself is saved: a 200 with a JSON body. Anything else (another 2xx, an HTML
  // page put in front of the app) is never handed to the user as their settings file.
  if (res.status !== 200 || !isJsonContentType(res.headers.get("content-type"))) {
    throw new ApiFailure(res.status, "bad_response", EXPORT_UNEXPECTED_MESSAGE);
  }
  let blob: Blob;
  try {
    blob = await res.blob();
  } catch {
    throw new ApiFailure(0, "network", "The download was interrupted — try again");
  }
  return { blob, fileName: exportFileName(res.headers.get("content-disposition")), warnings: await fileWarnings(blob) };
}

/**
 * The file's `warnings` (a remote whose settings could not be read, a remote or job left out),
 * for the page to show after the save: its string entries only; none when the file holds none or
 * does not parse (the file is saved either way).
 */
async function fileWarnings(blob: Blob): Promise<string[]> {
  try {
    const parsed: unknown = JSON.parse(await blob.text());
    const raw = typeof parsed === "object" && parsed !== null ? (parsed as { warnings?: unknown }).warnings : undefined;
    return Array.isArray(raw) ? raw.filter((w): w is string => typeof w === "string") : [];
  } catch {
    return [];
  }
}

/** The plan for importing `file` (the parsed JSON, sent as read; the server checks it). Writes nothing. */
export const planImport = (file: unknown) => api<ImportPlan>("POST", "/api/settings/import/plan", { file });

/**
 * Applies the import the user confirmed: `planHash` is the plan's. 409 import_changed when the
 * plan computed now is another one (plan again and ask again).
 */
export const applyImport = (file: unknown, planHash: string) =>
  api<ImportResult>("POST", "/api/settings/import/apply", { file, planHash });

const jobPath = (id: string) => `/api/jobs/${encodeURIComponent(id)}`;
const runPath = (id: string) => `/api/runs/${encodeURIComponent(id)}`;

export const listJobs = () => api<Job[]>("GET", "/api/jobs");

export const getJob = (id: string) => api<Job>("GET", jobPath(id));

export const createJob = (input: JobInput) => api<Job>("POST", "/api/jobs", input);

/**
 * Absent fields keep their stored values (a schedule-only edit sends `{ schedule, enabled }`).
 * `ifUpdatedAt` is the `updatedAt` the edit was based on: the server then saves only while the job
 * still has it, else 409 job_changed (another tab saved in between).
 */
export const updateJob = (id: string, input: Partial<JobInput> & { ifUpdatedAt?: number }) => api<Job>("PUT", jobPath(id), input);

export const deleteJob = (id: string) => api<void>("DELETE", jobPath(id));

/**
 * "Run now": 409 run_active when the job already has an active run. `allowLargeDeletion` approves,
 * for this run only, `approvedCount` mirror deletions: the count the confirmation showed, which
 * must be exactly what the job's last finished run skipped as too many (its `mirrorPending`; the
 * new run gets it as `allowDeleteMax` and deletes nothing if it would now delete more). 409
 * nothing_to_approve when that run did not skip that many (e.g. a newer run finished meanwhile:
 * reload and show its count); 400 invalid_run unless the job mirrors. Sent only when given.
 */
export const startRun = (jobId: string, opts?: { allowLargeDeletion: true; approvedCount: number }) =>
  api<{ runId: string }>(
    "POST",
    `${jobPath(jobId)}/run`,
    opts === undefined ? undefined : { allowLargeDeletion: opts.allowLargeDeletion, approvedCount: opts.approvedCount },
  );

/**
 * Starts a verify run of the job's destination (Plan 3D): `quick` or `full`, with or without the
 * previous versions. Both fields are always sent (the server refuses null). 409 run_active when
 * the job has an active run, 409 nothing_to_verify when it has stored nothing yet.
 */
export const startVerify = (jobId: string, opts: { mode: VerifyMode; versions: boolean }) =>
  api<{ runId: string }>("POST", `${jobPath(jobId)}/verify`, { mode: opts.mode, versions: opts.versions });

export const getRun = (id: string) => api<Run>("GET", runPath(id));

/** The newest runs, newest first; of one job when `jobId` is given, of one kind when `kind` is. */
export function listRuns(opts: { jobId?: string; limit?: number; kind?: RunKind } = {}): Promise<Run[]> {
  const query = new URLSearchParams();
  if (opts.jobId !== undefined) query.set("jobId", opts.jobId);
  if (opts.limit !== undefined) query.set("limit", String(opts.limit));
  if (opts.kind !== undefined) query.set("kind", opts.kind);
  const qs = query.toString();
  return api<Run[]>("GET", qs === "" ? "/api/runs" : `/api/runs?${qs}`);
}

/**
 * One page of a run's files (a verify run's: its findings), filtered by status and action; pass
 * the previous page's `cursor` (a row id, never a path) for the next one. `limit`: at most that
 * many items (1 to 200, the server's page size and default).
 */
export function listRunItems(
  runId: string,
  opts: { status?: ItemStatus; action?: ItemAction; cursor?: string; limit?: number } = {},
): Promise<ItemPage> {
  const query = new URLSearchParams();
  if (opts.status !== undefined) query.set("status", opts.status);
  if (opts.action !== undefined) query.set("action", opts.action);
  if (opts.cursor !== undefined) query.set("cursor", opts.cursor);
  if (opts.limit !== undefined) query.set("limit", String(opts.limit));
  const qs = query.toString();
  return api<ItemPage>("GET", qs === "" ? `${runPath(runId)}/items` : `${runPath(runId)}/items?${qs}`);
}

/** Asks an active run to stop; 409 run_finished when it already ended. */
export const cancelRun = (id: string) => api<Run>("POST", `${runPath(id)}/cancel`);

export const previewSchedule = (schedule: JobSchedule) => api<SchedulePreview>("POST", "/api/schedule/preview", schedule);
