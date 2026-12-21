/**
 * The `remotes` table. A remote's whole typed config, credentials included, is stored only in
 * `config_sealed`: AES-GCM under the credential key with AAD `remote:<id>`, so a sealed value
 * copied to another row does not open. Plain columns hold the id, name, type and timestamps.
 *
 * Every write runs in one `db.batch` with its audit row (`remote.create` / `remote.connect` /
 * `remote.update` / `remote.reconnect` / `remote.client_secret` / `remote.delete`, target the
 * remote id): both land or neither does.
 *
 * `providerFor` is the one way the API routes and the Workflow build a provider: it loads the
 * remote and hands OAuth types their token store (src/oauth/store.ts).
 */
import { ApiError } from "../http/errors.js";
import { auditStmt } from "./audit.js";
import { ACTIVE_STATUS_SQL } from "./runs.js";
import { encodesNames, hasNameSet } from "../providers/name-codec.js";
import { unknownProvider } from "../oauth/providers.js";
import { createProvider, isRemoteType, type OAuthType, type ProviderDeps, type RemoteConfig, type RemoteType } from "../providers/registry.js";
import type { Provider } from "../providers/types.js";
import { open, seal, type AppKeys } from "../secrets.js";

export interface RemoteRow {
  id: string;
  name: string;
  /** As stored: a database written by a newer build can hold a type this build does not know (`isRemoteType`). */
  type: RemoteType;
  createdAt: number;
  updatedAt: number;
}

interface DbRow {
  id: string;
  name: string;
  type: RemoteType;
  created_at: number;
  updated_at: number;
}

const COLUMNS = "id, name, type, created_at, updated_at";

const toRow = (r: DbRow): RemoteRow => ({
  id: r.id,
  name: r.name,
  type: r.type,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const aadOf = (id: string) => `remote:${id}`;
const notFound = () => new ApiError(404, "not_found", "remote not found");
const nameTaken = () => new ApiError(409, "name_taken", "a remote with this name already exists");
const conflict = () => new ApiError(409, "conflict", "the remote was changed meanwhile; try again");

/** D1 reports constraint failures only through the message text. */
function isUniqueNameViolation(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed: remotes\.name/.test(err.message);
}

function isForeignKeyViolation(err: unknown): boolean {
  return err instanceof Error && /FOREIGN KEY constraint failed/.test(err.message);
}

/** Every remote, by name. */
export async function listRemotes(db: D1Database): Promise<RemoteRow[]> {
  const { results } = await db.prepare(`SELECT ${COLUMNS} FROM remotes ORDER BY name, id`).all<DbRow>();
  return results.map(toRow);
}

export async function getRemoteRow(db: D1Database, id: string): Promise<RemoteRow | null> {
  const row = await db.prepare(`SELECT ${COLUMNS} FROM remotes WHERE id = ?`).bind(id).first<DbRow>();
  return row === null ? null : toRow(row);
}

/** The row's type and sealed config, as read now. */
interface StoredRow {
  /** As stored: a type this build may not know (`isRemoteType`). */
  type: string;
  config_sealed: string;
}

/** Owner-approved wording (2026-12-18): a change, test or listing of a remote of a type this build does not know. */
export const REMOTE_TYPE_UNKNOWN_MESSAGE =
  "this app does not know this remote's type, so it cannot change, test or list it. Delete it, or deploy a release that includes this type";

/** The same refusal for Run now, Verify and a job's browse: a remote of the job has such a type. */
export const JOB_REMOTE_TYPE_UNKNOWN_MESSAGE =
  "this app does not know the type of a remote this job uses, so it cannot run, verify or browse the job. Deploy a release that includes this type, or delete the job and then the remote";

/** The same refusal for a job saved or imported onto such a remote; `side`: "source" or "destination". */
export const jobSaveRemoteTypeUnknown = (side: "source" | "destination"): string =>
  `this app does not know the type of the ${side} remote, so it cannot save a job that uses it. Choose another remote, or deploy a release that includes this type`;

/**
 * 409 remote_type_unknown for a stored remote of a type this build does not know (the database was
 * written by a newer build): called before its config is opened, so such a row is never unsealed.
 * `message`: the remote's text by default; a job's path passes its own.
 */
export function refuseUnknownType(row: { type: string }, message: string = REMOTE_TYPE_UNKNOWN_MESSAGE): void {
  if (!isRemoteType(row.type)) throw new ApiError(409, "remote_type_unknown", message);
}

const storedRow = (db: D1Database, id: string): Promise<StoredRow | null> =>
  db.prepare("SELECT type, config_sealed FROM remotes WHERE id = ?").bind(id).first<StoredRow>();

/**
 * Opens a row read by `storedRow`: `loadRemote`'s ApiError(500, "sealed_data_invalid") when it does
 * not open; 409 remote_type_unknown, before anything is opened, for a type this build does not know.
 */
async function openStored(keys: AppKeys, id: string, row: StoredRow): Promise<RemoteConfig> {
  refuseUnknownType(row);
  const remote = await open<RemoteConfig>(keys.credentialKey, row.config_sealed, aadOf(id));
  // The type is sealed too; a row whose plain `type` was changed does not load as the other kind.
  if (remote?.type !== row.type || typeof remote.config !== "object" || remote.config === null) {
    throw new ApiError(500, "sealed_data_invalid", "stored data could not be decrypted (was APP_SECRET changed?)");
  }
  return remote;
}

/** `loadRemote`'s error for a stored config that does not open (APP_SECRET changed, tampering, a value moved between rows). */
export const isUnreadable = (err: unknown): boolean => err instanceof ApiError && err.code === "sealed_data_invalid";

/**
 * The remote's typed config, secrets included: for building a Provider only, never for a
 * response. Unknown id → ApiError(404, "not_found"); a type this build does not know →
 * ApiError(409, "remote_type_unknown"), nothing opened (so a run, a browse or an OAuth flow on such
 * a remote stops there); a value that does not open (changed APP_SECRET, tampering, another row's
 * value) → ApiError(500, "sealed_data_invalid").
 */
export async function loadRemote(db: D1Database, keys: AppKeys, id: string): Promise<RemoteConfig> {
  const row = await storedRow(db, id);
  if (row === null) throw notFound();
  return openStored(keys, id, row);
}

/**
 * Builds the provider of remote `remoteId`: `loadRemote` (404, sealed_data_invalid) and
 * `createProvider` with the OAuth deps. It does not `track` the provider: a Workflow step's
 * context tracks what it built (`contextFor`), and callers outside a step close it in a `finally`
 * (with the test seams on, `track` outside a step scope throws for a provider with `close`).
 * `deps` is passed on to `createProvider` (a timed step's `fetch`, src/engine/timing.ts).
 */
export async function providerFor(
  db: D1Database,
  keys: AppKeys,
  remoteId: string,
  deps?: Pick<ProviderDeps, "fetch">,
): Promise<Provider> {
  return (await typedProviderFor(db, keys, remoteId, deps)).provider;
}

/**
 * `providerFor`, with the remote's type from the same read: a Workflow step's context names the
 * destination's type for the item message of a too-large file (src/engine/provider-errors.ts).
 */
export async function typedProviderFor(
  db: D1Database,
  keys: AppKeys,
  remoteId: string,
  deps?: Pick<ProviderDeps, "fetch">,
): Promise<{ provider: Provider; type: RemoteType }> {
  const remote = await loadRemote(db, keys, remoteId);
  const fetchDeps = deps?.fetch === undefined ? {} : { fetch: deps.fetch };
  return { provider: createProvider(remote, { ...fetchDeps, oauth: { db, keys, remoteId } }), type: remote.type };
}

/** Whether a remote named `name` exists (the same comparison as the UNIQUE index). */
export async function remoteNameTaken(db: D1Database, name: string): Promise<boolean> {
  return (await db.prepare("SELECT 1 AS one FROM remotes WHERE name = ?").bind(name).first()) !== null;
}

/**
 * Inserts a remote, audited as `row.createdBy` with `action` (default `remote.create`; the OAuth
 * callback uses `remote.connect`); a taken name → ApiError(409, "name_taken").
 */
export async function insertRemote(
  db: D1Database,
  keys: AppKeys,
  row: RemoteRow & { createdBy: string },
  config: RemoteConfig,
  action = "remote.create",
): Promise<void> {
  if (config.type !== row.type) throw new TypeError("insertRemote: row and config types differ");
  const sealed = await seal(keys.credentialKey, config, aadOf(row.id));
  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(row.id, row.name, row.type, sealed, row.createdBy, row.createdAt, row.updatedAt),
      auditStmt(db, row.createdBy, action, row.id),
    ]);
  } catch (err) {
    if (isUniqueNameViolation(err)) throw nameTaken();
    throw err;
  }
}

/** What an edit changes about the files a remote points at (`locationChange`). */
type Change = "location" | "names" | "none";

/** Config fields that decide where a remote's files are; changing one moves every job using it. */
const LOCATION_FIELDS: Record<RemoteType, readonly string[]> = {
  // The access key id and user name count too: per-user home folders and multi-tenant stores
  // show each identity a different tree under the same URL.
  s3: ["endpoint", "bucket", "prefix", "region", "pathStyle", "accessKeyId"],
  webdav: ["baseUrl", "username"],
  // The host key is not here: a new pin for the same server changes no file (and needs the
  // secret entered again, api/remotes.ts).
  sftp: ["host", "port", "username", "root"],
  // The account or drive: a reconnect must match it (account_mismatch), so it never changes.
  gdrive: ["accountId"],
  onedrive: ["driveId"],
  dropbox: ["accountId"],
  // The account and its region (R20: a reconnect must match both).
  pcloud: ["userId", "region"],
};

/**
 * What an edit changes about the files a remote points at: "location" when a location field
 * changed (other files); "names" when only the name encoding of an S3, Drive or OneDrive remote
 * was turned on or off (the same files, some of them under another standard path); "none"
 * otherwise. Absent `encodeNames` is off, so a config stored before the option existed compares
 * equal to one with it false.
 */
function locationChange(before: RemoteConfig, after: RemoteConfig): Change {
  if (before.type !== after.type) return "location";
  const a = before.config as unknown as Record<string, unknown>;
  const b = after.config as unknown as Record<string, unknown>;
  if (LOCATION_FIELDS[after.type].some((f) => a[f] !== b[f])) return "location";
  if (hasNameSet(after.type) && encodesNames(a) !== encodesNames(b)) return "names";
  return "none";
}

/** No job using remote `?<n>` (as source or destination) has an active run. */
const noActiveRunOnRemote = (n: number) =>
  `NOT EXISTS (SELECT 1 FROM runs JOIN jobs ON jobs.id = runs.job_id
     WHERE (jobs.src_remote_id = ?${n} OR jobs.dst_remote_id = ?${n}) AND runs.status IN (${ACTIVE_STATUS_SQL}))`;

/** Attempts when the stored config changes between reading and writing it. */
const UPDATE_ATTEMPTS = 3;

/** What one attempt writes: the new sealed config and what it changes, or only the name. */
type Write = { type: RemoteType; sealed: string; change: Change } | "rename";

/**
 * The write loop of `updateRemote` and `editRemote`: per attempt, reads the row, asks `plan`
 * what to write onto that read, and writes it only if the stored config is still the one read.
 */
async function writeRemote(
  db: D1Database,
  id: string,
  name: string,
  actor: string,
  plan: (current: StoredRow) => Promise<Write>,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const current = await storedRow(db, id);
    if (current === null) throw notFound();
    const write = await plan(current);
    if (write === "rename") return renameRemote(db, id, name, actor);
    const { change } = write;

    const stmts: D1PreparedStatement[] = [];
    if (change !== "none") {
      stmts.push(
        db
          .prepare(
            `DELETE FROM index_entries
             WHERE job_id IN (SELECT id FROM jobs WHERE src_remote_id = ?1 OR dst_remote_id = ?1)
               AND ${noActiveRunOnRemote(1)}
               AND EXISTS (SELECT 1 FROM remotes WHERE id = ?1 AND config_sealed = ?2)`,
          )
          .bind(id, current.config_sealed),
      );
    }
    if (change === "location") {
      stmts.push(
        db
          .prepare(
            `DELETE FROM file_versions
             WHERE job_id IN (SELECT id FROM jobs WHERE dst_remote_id = ?1)
               AND ${noActiveRunOnRemote(1)}
               AND EXISTS (SELECT 1 FROM remotes WHERE id = ?1 AND config_sealed = ?2)`,
          )
          .bind(id, current.config_sealed),
      );
    }
    stmts.push(
      db
        .prepare(
          `UPDATE remotes SET name = ?2, config_sealed = ?3, updated_at = ?4
           WHERE id = ?1 AND type = ?5 AND config_sealed = ?6 AND ${noActiveRunOnRemote(1)}`,
        )
        .bind(id, name, write.sealed, Date.now(), write.type, current.config_sealed),
      auditStmt(db, actor, "remote.update", id, { ifChanged: true }),
    );

    let changes: number;
    try {
      const results = await db.batch(stmts);
      changes = results[stmts.length - 2]!.meta.changes;
    } catch (err) {
      if (isUniqueNameViolation(err)) throw nameTaken();
      throw err;
    }
    if (changes === 1) return;

    if ((await getRemoteRow(db, id)) === null) throw notFound();
    const active = await db.prepare(`SELECT 1 AS one WHERE NOT ${noActiveRunOnRemote(1)}`).bind(id).first();
    if (active !== null) throw new ApiError(409, "run_active", "a job using this remote has an active run");
    // The stored config changed meanwhile (a concurrent update or reconnect): read it again.
    if (attempt >= UPDATE_ATTEMPTS) throw conflict();
  }
}

/**
 * Renames a remote and replaces its config (the type never changes), audited as `actor`.
 * Unknown id → 404; a name taken by another remote → 409 name_taken; a job using the remote has
 * an active run → 409 run_active (the run reads the remote while it works).
 *
 * When a location field changes (S3 endpoint, bucket, prefix, region, path style or access key
 * id; WebDAV base URL or user name; SFTP host, port, user name or root), the index of every job
 * using the remote is cleared in the same batch: its entries describe files at the old location,
 * and keeping them would skip every unchanged file at the new one. So are the `file_versions`
 * rows of every job whose destination is the remote: their version paths point into the old
 * location. A stored config that no longer opens counts as moved. When only the name encoding of
 * an S3, Drive or OneDrive remote is turned on or off (`encodeNames`), the index is cleared the
 * same way (some names get another standard path; the next run adopts the unchanged copies) but
 * the version rows are kept (final review I-3, ruling (a)): the files and the `.ecs-versions`
 * folder stay where they are, so the versions stay listed, restorable and pruned; a version
 * whose name changed form only shows as missing and is pruned harmlessly. Name, secret key,
 * password, private key or (SFTP) host key changes keep the index and the version rows. The
 * write applies only if the stored config is still the one compared.
 */
export async function updateRemote(
  db: D1Database,
  keys: AppKeys,
  id: string,
  name: string,
  config: RemoteConfig,
  actor: string,
): Promise<void> {
  const sealed = await seal(keys.credentialKey, config, aadOf(id));
  await writeRemote(db, id, name, actor, async (current) => {
    if (current.type !== config.type) throw new ApiError(400, "invalid_config", "type cannot be changed");
    let change: Change = "location";
    try {
      change = locationChange(await open<RemoteConfig>(keys.credentialKey, current.config_sealed, aadOf(id)), config);
    } catch {
      // Unreadable (e.g. APP_SECRET changed): where it pointed is unknown, so assume it moved.
    }
    return { type: config.type, sealed, change };
  });
}

/**
 * Renames a remote and changes its config by `edit`, applied to the config stored at the time
 * of each attempt (never to an older read), audited as `actor`: an OAuth remote's `encodeNames`
 * flip, which must not write back the client secret and refresh token a concurrent reconnect
 * just stored. `edit` answering `null` means no config change: the edit is a rename
 * (`renameRemote`, not blocked by an active run). Otherwise as `updateRemote` (index and version
 * rows cleared by what changed, 404, 409 name_taken, 409 run_active, a compare-and-set on the
 * config read, 409 conflict after `UPDATE_ATTEMPTS`). A stored config that does not open throws
 * `loadRemote`'s ApiError(500, "sealed_data_invalid"); whatever `edit` throws passes through.
 */
export async function editRemote(
  db: D1Database,
  keys: AppKeys,
  id: string,
  name: string,
  edit: (stored: RemoteConfig) => RemoteConfig | null,
  actor: string,
): Promise<void> {
  await writeRemote(db, id, name, actor, async (current) => {
    const stored = await openStored(keys, id, current);
    const next = edit(stored);
    if (next === null) return "rename";
    if (next.type !== current.type) throw new ApiError(400, "invalid_config", "type cannot be changed");
    return { type: next.type, sealed: await seal(keys.credentialKey, next, aadOf(id)), change: locationChange(stored, next) };
  });
}

/**
 * Renames a remote (OAuth types: a `PUT` without `config.encodeNames`), audited as `remote.update`. Unknown
 * id → 404; a taken name → 409 name_taken. Not blocked by an active run: the name is not read by
 * the run.
 */
export async function renameRemote(db: D1Database, id: string, name: string, actor: string): Promise<void> {
  let changes: number;
  try {
    const [res] = await db.batch([
      db.prepare("UPDATE remotes SET name = ?2, updated_at = ?3 WHERE id = ?1").bind(id, name, Date.now()),
      auditStmt(db, actor, "remote.update", id, { ifChanged: true }),
    ]);
    changes = res!.meta.changes;
  } catch (err) {
    if (isUniqueNameViolation(err)) throw nameTaken();
    throw err;
  }
  if (changes !== 1) throw notFound();
}

/**
 * Reconnect of an OAuth remote: replaces the stored config by `edit` (applied to the config stored
 * at the time of each attempt: the caller keeps every field but the client secret, the refresh
 * token and the shown account, and checks the client id and the account or drive id equal, so no
 * location changes) and the token row (`tokens` of the new config; `force`: whatever is stored,
 * the reconnect flag and its time cleared, `refresh_expires_at` = the expiry the exchange reported
 * or NULL, `connected_at` = now: a new token generation), in one batch with the audit row
 * `remote.reconnect`. The config
 * is written only if the stored one is still the one `edit` read (a concurrent `encodeNames` flip
 * is not written back), and the token row only if the remote now holds the new config, so a lost
 * compare-and-set writes nothing; it is tried again up to `UPDATE_ATTEMPTS` times, then
 * ApiError(409, "conflict"). Not blocked by an active run: the run reads the config again at each
 * step. Unknown id, or a remote deleted meanwhile → 404 and nothing is written. A stored config
 * that does not open throws `loadRemote`'s ApiError(500, "sealed_data_invalid"); whatever `edit`
 * or `tokens` throws passes through.
 */
export async function reconnectRemote(
  db: D1Database,
  keys: AppKeys,
  id: string,
  edit: (stored: RemoteConfig) => RemoteConfig,
  tokens: (config: RemoteConfig) => Promise<{ sealed: string; expiresAt: number; refreshExpiresAt: number | null }>,
  actor: string,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const current = await storedRow(db, id);
    if (current === null) throw notFound();
    const next = edit(await openStored(keys, id, current));
    if (next.type !== current.type) throw new TypeError("reconnectRemote: the edit changed the type");
    const sealed = await seal(keys.credentialKey, next, aadOf(id));
    const token = await tokens(next);
    const now = Date.now();
    const [res] = await db.batch([
      db
        .prepare("UPDATE remotes SET config_sealed = ?2, updated_at = ?3 WHERE id = ?1 AND type = ?4 AND config_sealed = ?5")
        .bind(id, sealed, now, next.type, current.config_sealed),
      auditStmt(db, actor, "remote.reconnect", id, { ifChanged: true }),
      // Only onto the config just written (a fresh seal is never equal to another value).
      db
        .prepare(
          `INSERT INTO oauth_tokens (remote_id, token_sealed, expires_at, reconnect, updated_at, refresh_expires_at, connected_at, reconnect_at)
           SELECT ?1, ?2, ?3, NULL, ?4, ?6, ?4, NULL WHERE EXISTS (SELECT 1 FROM remotes WHERE id = ?1 AND config_sealed = ?5)
           ON CONFLICT (remote_id) DO UPDATE SET token_sealed = excluded.token_sealed,
             expires_at = excluded.expires_at, reconnect = NULL, reconnect_at = NULL, updated_at = excluded.updated_at,
             refresh_expires_at = excluded.refresh_expires_at, connected_at = excluded.connected_at`,
        )
        .bind(id, token.sealed, token.expiresAt, now, sealed, token.refreshExpiresAt),
    ]);
    if (res!.meta.changes === 1) return;
    if ((await getRemoteRow(db, id)) === null) throw notFound();
    // The stored config changed meanwhile (a concurrent edit or reconnect): read it again.
    if (attempt >= UPDATE_ATTEMPTS) throw conflict();
  }
}

/**
 * Writes `app.clientSecret` into every remote of `app.type` other than `app.except` whose stored
 * client id is `app.clientId`, each by a compare-and-set on the config read (up to
 * UPDATE_ATTEMPTS), in one batch with its audit row `remote.client_secret` and the clearing of a
 * `client_rejected` reconnect flag. Nothing else of a config changes (refresh token, pCloud's
 * access token, account, region, tenant, encodeNames stay). A remote whose config does not open, or whose write keeps losing,
 * counts as failed; a remote that already holds the secret only has its flag cleared and counts
 * as neither. Never throws for one remote.
 *
 * For a reconnect's `sameApp` (Ruling R7): the caller passes a secret its token exchange just
 * proved, never one that was only typed. A secret belongs to the app (the client id), not to an
 * account or a OneDrive tenant, so remotes of the app with another tenant get it too; a remote
 * of another type or another client id is never written. Each config is opened and sealed again
 * under its own AAD `remote:<id>` (a sealed value cannot be copied between rows). No token row
 * and no refresh token is written: each remote keeps its own sign-in, and only a flag that says
 * the provider refused the client is cleared (a `revoked` flag stays: the account's grant, not
 * the client, was refused). Nothing here logs; the counts carry no value.
 */
export async function shareClientSecret(
  db: D1Database,
  keys: AppKeys,
  app: { type: OAuthType; clientId: string; clientSecret: string; except: string },
  actor: string,
): Promise<{ updated: number; failed: number }> {
  const { results } = await db
    .prepare("SELECT id FROM remotes WHERE type = ?1 AND id <> ?2 ORDER BY id")
    .bind(app.type, app.except)
    .all<{ id: string }>();
  let updated = 0;
  let failed = 0;
  for (const { id } of results) {
    try {
      const outcome = await shareInto(db, keys, id, app, actor);
      if (outcome === "updated") updated++;
      else if (outcome === "failed") failed++;
    } catch {
      // A config that does not open (sealed_data_invalid: its client id is unknown, so it may be
      // of this app), or a failed read or write: counted, never logged (a text could quote a value).
      failed++;
    }
  }
  return { updated, failed };
}

/**
 * Clears remote `id`'s `client_rejected` flag and its time (`reconnect_at`), only while the remote
 * holds the config `sealed`. The expiry and the token generation stay: no new sign-in happened.
 */
const clearClientRejected = (db: D1Database, id: string, sealed: string, now: number): D1PreparedStatement =>
  db
    .prepare(
      `UPDATE oauth_tokens SET reconnect = NULL, reconnect_at = NULL, updated_at = ?2
       WHERE remote_id = ?1 AND reconnect = 'client_rejected'
         AND EXISTS (SELECT 1 FROM remotes WHERE id = ?1 AND config_sealed = ?3)`,
    )
    .bind(id, now, sealed);

/**
 * `stored` with the app's client secret written in, when it is a remote of the app's type and
 * client id: "same" when it holds that secret already, null when it is not of the app. An
 * exhaustive switch (no arm stands for "the other provider").
 */
function withClientSecret(stored: RemoteConfig, app: { type: OAuthType; clientId: string; clientSecret: string }): RemoteConfig | "same" | null {
  if (stored.type !== app.type) return null;
  switch (stored.type) {
    case "gdrive":
    case "onedrive":
    case "dropbox":
    case "pcloud": {
      if (stored.config.clientId !== app.clientId) return null;
      if (stored.config.clientSecret === app.clientSecret) return "same";
      switch (stored.type) {
        case "gdrive":
          return { type: "gdrive", config: { ...stored.config, clientSecret: app.clientSecret } };
        case "onedrive":
          return { type: "onedrive", config: { ...stored.config, clientSecret: app.clientSecret } };
        case "dropbox":
          return { type: "dropbox", config: { ...stored.config, clientSecret: app.clientSecret } };
        case "pcloud":
          return { type: "pcloud", config: { ...stored.config, clientSecret: app.clientSecret } };
        default:
          return unknownProvider(stored);
      }
    }
    // s3, webdav and sftp never get here: `stored.type === app.type`, an OAuth type.
    default:
      return unknownProvider(stored);
  }
}

/**
 * `shareClientSecret` for one remote: "updated" when its config now holds the secret, "skipped"
 * when it is gone, of another app or already holds it, "failed" when every compare-and-set was
 * lost. A config that does not open throws (`openStored`).
 */
async function shareInto(
  db: D1Database,
  keys: AppKeys,
  id: string,
  app: { type: OAuthType; clientId: string; clientSecret: string },
  actor: string,
): Promise<"updated" | "skipped" | "failed"> {
  for (let attempt = 1; ; attempt++) {
    const current = await storedRow(db, id);
    if (current === null) return "skipped"; // deleted meanwhile
    const stored = await openStored(keys, id, current);
    const next = withClientSecret(stored, app);
    if (next === null) return "skipped"; // another type, or another app
    const now = Date.now();
    if (next === "same") {
      // Nothing to write; the proven secret is the one it holds, so the provider's refusal is stale.
      await clearClientRejected(db, id, current.config_sealed, now).run();
      return "skipped";
    }
    const sealed = await seal(keys.credentialKey, next, aadOf(id));
    const [res] = await db.batch([
      db
        .prepare("UPDATE remotes SET config_sealed = ?2, updated_at = ?3 WHERE id = ?1 AND type = ?4 AND config_sealed = ?5")
        .bind(id, sealed, now, next.type, current.config_sealed),
      auditStmt(db, actor, "remote.client_secret", id, { ifChanged: true }),
      // Only onto the config just written (a fresh seal is never equal to another value).
      clearClientRejected(db, id, sealed, now),
    ]);
    if (res!.meta.changes === 1) return "updated";
    // The stored config changed meanwhile (an edit, a reconnect, another share): read it again.
    if (attempt >= UPDATE_ATTEMPTS) return "failed";
  }
}

/**
 * Deletes a remote with its OAuth token and export-size rows (ON DELETE CASCADE), audited as
 * `actor`. Nothing is sent to the provider: for pCloud the app has no way to end a token (the
 * pCloud plan's R20), so only the app's own sealed copy goes and the token stays valid at pCloud.
 * Unknown id → 404; referenced by a job → ApiError(409, "in_use"). Whether a row was
 * deleted is read from `RETURNING`, not `meta.changes`: D1 counts the cascaded rows there too.
 * (The audit's `changes() > 0` is SQLite's own count of the DELETE's rows, cascades aside.)
 */
export async function deleteRemote(db: D1Database, id: string, actor: string): Promise<void> {
  const job = await db
    .prepare("SELECT name FROM jobs WHERE src_remote_id = ?1 OR dst_remote_id = ?1 ORDER BY name LIMIT 1")
    .bind(id)
    .first<{ name: string }>();
  if (job !== null) throw new ApiError(409, "in_use", `remote is used by job ${job.name}`);
  let deleted: number;
  try {
    const [res] = await db.batch([
      db.prepare("DELETE FROM remotes WHERE id = ? RETURNING id").bind(id),
      auditStmt(db, actor, "remote.delete", id, { ifChanged: true }),
    ]);
    deleted = res!.results.length;
  } catch (err) {
    // A job created between the check and the delete.
    if (isForeignKeyViolation(err)) throw new ApiError(409, "in_use", "remote is used by a job");
    throw err;
  }
  if (deleted !== 1) throw notFound();
}
