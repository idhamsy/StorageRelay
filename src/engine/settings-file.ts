/**
 * The settings file (Plan 3D decision 16): the remotes and jobs of a deployment, without a
 * credential, so they can be moved to another deployment. Pure: no D1, no provider, no
 * remote-type literal. The API (src/api/settings.ts) reads the deployment and calls these.
 *
 * - Remotes are named, with their public config without its secret keys (`withoutSecrets` of
 *   `publicConfig`): never a password, a key, a client secret, a token, an account id or a drive
 *   id. A remote whose stored config could not be opened is exported with `config: null` and
 *   named in `warnings`; such a file still imports. A remote of a type this build does not know
 *   (`unknownType`: the database was written by a newer build) is left out, and so is every job
 *   that uses it, each named in `warnings` (the import refuses an unknown type, and every export
 *   imports).
 * - Jobs refer to remotes by name. A job's `notifyOnSuccess` (email notifications v1, R17) is
 *   exported, imported as the file has it, and compared by `planImport`; a file without it (any
 *   export older than the field) reads as false, so the file's version stays 1. When the switch
 *   was turned on (`notify_success_at`, migration 0017) is the server's own and is not exported.
 * - Import creates jobs only (owner decision 4; OWNER QUESTION 1, option A): a remote of the file
 *   is matched by name and shown as present, present but different, or missing; a missing one is
 *   added by hand from a form the UI pre-fills with the file's config. `planImport` says what an
 *   import would do; apply is bound to the plan's hash (`canonicalPlan`).
 * - A remote matches when every field of the file's config has the same value here. A flag its
 *   type stores only when true (`TRUE_ONLY_FIELDS` of registry.ts, e.g. SFTP's `wholeFiles`) is
 *   compared as `=== true` on both sides instead, in both directions: absent and false are the
 *   same value, and a remote with the flag on differs from a file without it. For any other type
 *   such a key is an ordinary field.
 *
 * Errors of `parseSettingsFile` are ApiError(400, "invalid_settings_file") naming the field and
 * the rule, never the value.
 */
import type { Job, JobFields, JobKind, JobSchedule, Transform } from "../db/jobs.js";
import { ApiError } from "../http/errors.js";
import { MAX_FIELD_LENGTH, SECRET_FIELDS, shownStoredType, TRUE_ONLY_FIELDS, type RemoteType } from "../providers/registry.js";
import { VERSION } from "../version.js";

export const SETTINGS_FORMAT = "storagerelay-settings";
/**
 * The id the app wrote under the project's former name. Still read (never written), so a
 * settings file exported before the rename imports; docs/FORMAT.md section 10.
 */
export const LEGACY_SETTINGS_FORMAT = "edgecrypt-sync-settings";
export const SETTINGS_VERSION = 1;
export const MAX_SETTINGS_BYTES = 1024 * 1024;
export const MAX_SETTINGS_REMOTES = 200;
export const MAX_SETTINGS_JOBS = 1000;

/** A remote as the settings file holds it. */
export interface SettingsRemote {
  name: string;
  type: string;
  /** null: the stored config could not be opened at export (named in `warnings`). */
  config: Record<string, unknown> | null;
}

/** A remote of this deployment with its public config (`publicConfig`), or null when it could not be opened. */
export interface DeploymentRemote extends SettingsRemote {
  id: string;
  /** Its stored type is one this build does not know: never opened (config null); an export leaves it out. */
  unknownType?: true;
}

export type SettingsJob = Omit<JobFields, "srcRemoteId" | "dstRemoteId"> & { srcRemote: string; dstRemote: string };

export interface SettingsFile {
  format: typeof SETTINGS_FORMAT;
  version: 1;
  exportedAt: string;
  appVersion: string;
  keyFingerprint: string;
  /**
   * config: publicConfig(remote) with every SECRET_FIELDS key of the type removed (decision 16).
   * For an OAuth type that leaves clientId, account, encodeNames, and for OneDrive tenant and
   * driveType: no token, no account or drive id. S3, Drive and OneDrive always carry
   * `encodeNames`; an older file without it is matched on its other fields.
   */
  remotes: SettingsRemote[];
  /** Fixed sentences with a remote name, e.g. "remote <name>: stored settings could not be read". Optional. */
  warnings?: string[];
  jobs: SettingsJob[];
}

export type RemoteStatus = "present" | "present_differs" | "missing";
export type JobStatus = "create" | "already_there" | "name_taken" | "blocked_remote" | "invalid";

export interface ImportPlan {
  keyMatches: boolean;
  remotes: { name: string; type: string; status: RemoteStatus; config: Record<string, unknown> | null }[];
  jobs: { index: number; name: string; status: JobStatus; reason?: string }[];
  create: number;
  /** Hex SHA-256 of canonicalPlan(plan): what apply is bound to. */
  planHash: string;
}

const TRANSFORMS: readonly Transform[] = ["encrypt", "decrypt", "plain"];
const KINDS: readonly JobKind[] = ["migrate", "backup"];
const MAX_NAME_LENGTH = 100;
const MAX_PATH_LENGTH = 4096;
const MAX_TEXT_LENGTH = 1024;
const MAX_CONFIG_KEYS = 64;
const FINGERPRINT = /^[0-9a-f]{16}$/;
const CONTROL_CHARS = /\p{Cc}/u;

export const UNREADABLE_WARNING = (name: string) => `remote ${name}: stored settings could not be read`;
/** A remote of a type this build does not know, left out of an export (owner-approved 2026-12-18). */
export const UNKNOWN_TYPE_WARNING = (name: string, type: string) =>
  `remote ${name}: left out, because this app does not know its type (${shownStoredType(type)})`;
/** A job left out of an export with its remote (owner-approved 2026-12-18). */
export const JOB_LEFT_OUT_WARNING = (job: string, remote: string) => `job ${job}: left out, because it uses remote ${remote}, which was left out`;
/** A remote or job changed between the reads of one export. */
export const exportChanged = () => new ApiError(409, "export_changed", "the settings changed during the export — try again");
export const DUPLICATE_JOB_NAME = "the file names this job twice";
export const NAME_TAKEN = "another job already has this name";

/** The secret config keys of `type`; none for a type this build does not know. */
function secretFieldsOf(type: string): readonly string[] {
  return Object.hasOwn(SECRET_FIELDS, type) ? SECRET_FIELDS[type as RemoteType] : [];
}

/** The config flags of `type` stored only when true; none for a type without them or unknown. */
function trueOnlyFieldsOf(type: string): readonly string[] {
  return (Object.hasOwn(TRUE_ONLY_FIELDS, type) ? TRUE_ONLY_FIELDS[type as RemoteType] : undefined) ?? [];
}

/** `config` without the secret keys of `type`: what the settings file holds of a remote. */
export function withoutSecrets(type: string, config: Record<string, unknown>): Record<string, unknown> {
  const secret = secretFieldsOf(type);
  return Object.fromEntries(Object.entries(config).filter(([k]) => !secret.includes(k)));
}

/** The export: remotes in the given order, jobs with their remotes by name. */
export function buildSettingsFile(input: {
  remotes: DeploymentRemote[];
  jobs: Job[];
  fingerprint: string;
  now: Date;
}): SettingsFile {
  const nameOf = new Map(input.remotes.map((r) => [r.id, r.name]));
  const remoteName = (id: string): string => {
    const name = nameOf.get(id);
    // A job's remote exists (foreign key); only a change between the two reads lands here.
    if (name === undefined) throw exportChanged();
    return name;
  };
  const warnings: string[] = [];
  const remotes: SettingsRemote[] = [];
  /** id → name of the remotes left out (a type this build does not know). */
  const leftOut = new Map<string, string>();
  for (const r of input.remotes) {
    if (r.unknownType === true) {
      leftOut.set(r.id, r.name);
      warnings.push(UNKNOWN_TYPE_WARNING(r.name, r.type));
      continue;
    }
    if (r.config === null) warnings.push(UNREADABLE_WARNING(r.name));
    remotes.push({ name: r.name, type: r.type, config: r.config === null ? null : withoutSecrets(r.type, r.config) });
  }
  const kept = input.jobs.filter((j) => {
    const gone = leftOut.get(j.srcRemoteId) ?? leftOut.get(j.dstRemoteId);
    if (gone === undefined) return true;
    warnings.push(JOB_LEFT_OUT_WARNING(j.name, gone));
    return false;
  });
  const jobs: SettingsJob[] = kept.map((j) => ({
    // Field by field: the id, the creator and the timestamps stay in this deployment.
    name: j.name,
    srcRemote: remoteName(j.srcRemoteId),
    srcPath: j.srcPath,
    dstRemote: remoteName(j.dstRemoteId),
    dstPath: j.dstPath,
    transform: j.transform,
    kind: j.kind,
    encryptNames: j.encryptNames,
    includeGlob: j.includeGlob,
    excludeGlob: j.excludeGlob,
    concurrency: j.concurrency,
    partSizeMib: j.partSizeMib,
    strict: j.strict,
    schedule: j.schedule === null ? null : { cron: j.schedule.cron, tz: j.schedule.tz },
    enabled: j.enabled,
    mirror: j.mirror,
    keepVersions: j.keepVersions,
    keepVersionDays: j.keepVersionDays,
    notifyOnSuccess: j.notifyOnSuccess,
  }));
  const file: SettingsFile = {
    format: SETTINGS_FORMAT,
    version: SETTINGS_VERSION,
    exportedAt: input.now.toISOString(),
    appVersion: VERSION,
    keyFingerprint: input.fingerprint,
    remotes,
    jobs,
  };
  if (warnings.length > 0) file.warnings = warnings;
  return file;
}

// ------------------------------------------------------------------------------------- parse

const bad = (message: string) => new ApiError(400, "invalid_settings_file", message);
const own = (obj: Record<string, unknown>, k: string): unknown => (Object.hasOwn(obj, k) ? obj[k] : undefined);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function object(field: string, raw: unknown): Record<string, unknown> {
  if (!isObject(raw)) throw bad(`${field} must be an object`);
  return raw;
}

function text(field: string, raw: unknown, max = MAX_TEXT_LENGTH): string {
  if (typeof raw !== "string" || raw.length > max) throw bad(`${field} must be a string of at most ${max} characters`);
  return raw;
}

/** As the API stores names: 1–100 characters, no control characters, no surrounding spaces. */
function name(field: string, raw: unknown): string {
  if (
    typeof raw !== "string" ||
    raw === "" ||
    raw !== raw.trim() ||
    [...raw].length > MAX_NAME_LENGTH ||
    CONTROL_CHARS.test(raw)
  ) {
    throw bad(`${field} must be 1 to ${MAX_NAME_LENGTH} characters without control characters or surrounding spaces`);
  }
  return raw;
}

function bool(field: string, raw: unknown): boolean {
  if (typeof raw !== "boolean") throw bad(`${field} must be true or false`);
  return raw;
}

function int(field: string, raw: unknown): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw)) throw bad(`${field} must be a whole number`);
  return raw;
}

function oneOf<T extends string>(field: string, raw: unknown, allowed: readonly T[]): T {
  if (typeof raw !== "string" || !(allowed as readonly string[]).includes(raw)) {
    throw bad(`${field} must be one of ${allowed.join(", ")}`);
  }
  return raw as T;
}

function textOrNull(field: string, raw: unknown): string | null {
  return raw === null ? null : text(field, raw);
}

function intOrNull(field: string, raw: unknown): number | null {
  return raw === null ? null : int(field, raw);
}

function schedule(field: string, raw: unknown): JobSchedule | null {
  if (raw === null) return null;
  const obj = object(field, raw);
  return { cron: text(`${field}.cron`, own(obj, "cron")), tz: text(`${field}.tz`, own(obj, "tz")) };
}

/**
 * A remote's config: flat, scalar values only, the type's secret keys dropped (before any other
 * check, so a hand-written secret of any length is simply ignored). A string value may be as long
 * as the remotes API accepts (MAX_FIELD_LENGTH), so every export imports. A field named
 * `__proto__` is refused: the UI may copy the config into a form draft.
 */
function remoteConfig(field: string, type: string, raw: unknown): Record<string, unknown> | null {
  if (raw === null) return null;
  const entries = Object.entries(withoutSecrets(type, object(field, raw)));
  if (entries.length > MAX_CONFIG_KEYS) throw bad(`${field} must have at most ${MAX_CONFIG_KEYS} fields`);
  for (const [k, v] of entries) {
    if (k.length > MAX_TEXT_LENGTH) throw bad(`${field} has a field name longer than ${MAX_TEXT_LENGTH} characters`);
    if (k === "__proto__") throw bad(`${field} must not have a field named __proto__`);
    const scalar = v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));
    if (!scalar && !(typeof v === "string" && v.length <= MAX_FIELD_LENGTH)) {
      throw bad(`${field} values must be strings of at most ${MAX_FIELD_LENGTH} characters, numbers, true, false or null`);
    }
  }
  return Object.fromEntries(entries);
}

function parseRemote(i: number, raw: unknown): SettingsRemote {
  const field = `remotes[${i}]`;
  const obj = object(field, raw);
  const remoteName = name(`${field}.name`, own(obj, "name"));
  const type = own(obj, "type");
  if (typeof type !== "string" || !Object.hasOwn(SECRET_FIELDS, type)) {
    throw bad(`${field}.type must be one of ${Object.keys(SECRET_FIELDS).join(", ")}`);
  }
  return { name: remoteName, type, config: remoteConfig(`${field}.config`, type, own(obj, "config")) };
}

function parseJob(i: number, raw: unknown, remoteNames: ReadonlySet<string>): SettingsJob {
  const field = `jobs[${i}]`;
  const obj = object(field, raw);
  const f = (k: string) => `${field}.${k}`;
  const remote = (k: string): string => {
    const n = name(f(k), own(obj, k));
    if (!remoteNames.has(n)) throw bad(`${f(k)} must name a remote listed in the file`);
    return n;
  };
  // Added in email notifications v1 (R17) without a new file version: a file without it (every
  // older export) reads as off; a value that is there must be a boolean.
  const notify = own(obj, "notifyOnSuccess");
  // Field by field: an unknown field (a secret written by hand included) is dropped.
  return {
    name: name(f("name"), own(obj, "name")),
    srcRemote: remote("srcRemote"),
    srcPath: text(f("srcPath"), own(obj, "srcPath"), MAX_PATH_LENGTH),
    dstRemote: remote("dstRemote"),
    dstPath: text(f("dstPath"), own(obj, "dstPath"), MAX_PATH_LENGTH),
    transform: oneOf(f("transform"), own(obj, "transform"), TRANSFORMS),
    kind: oneOf(f("kind"), own(obj, "kind"), KINDS),
    encryptNames: bool(f("encryptNames"), own(obj, "encryptNames")),
    includeGlob: textOrNull(f("includeGlob"), own(obj, "includeGlob")),
    excludeGlob: textOrNull(f("excludeGlob"), own(obj, "excludeGlob")),
    // Ranges are validateJob's (at apply); here only the types.
    concurrency: int(f("concurrency"), own(obj, "concurrency")) as JobFields["concurrency"],
    partSizeMib: int(f("partSizeMib"), own(obj, "partSizeMib")),
    strict: bool(f("strict"), own(obj, "strict")),
    schedule: schedule(f("schedule"), own(obj, "schedule")),
    enabled: bool(f("enabled"), own(obj, "enabled")),
    mirror: bool(f("mirror"), own(obj, "mirror")),
    keepVersions: int(f("keepVersions"), own(obj, "keepVersions")),
    keepVersionDays: intOrNull(f("keepVersionDays"), own(obj, "keepVersionDays")),
    notifyOnSuccess: notify === undefined ? false : bool(f("notifyOnSuccess"), notify),
  };
}

/** ApiError(400, "invalid_settings_file", <field and rule, never a value>) on anything else, including version > 1. */
export function parseSettingsFile(raw: unknown): SettingsFile {
  const obj = object("the settings file", raw);
  const format = own(obj, "format");
  if (format !== SETTINGS_FORMAT && format !== LEGACY_SETTINGS_FORMAT) throw bad(`format must be ${SETTINGS_FORMAT}`);
  if (own(obj, "version") !== SETTINGS_VERSION) {
    throw bad(`version must be ${SETTINGS_VERSION} (a newer version needs a newer app)`);
  }
  const exportedAt = text("exportedAt", own(obj, "exportedAt"), 64);
  const appVersion = text("appVersion", own(obj, "appVersion"), 64);
  const keyFingerprint = own(obj, "keyFingerprint");
  if (typeof keyFingerprint !== "string" || !FINGERPRINT.test(keyFingerprint)) {
    throw bad("keyFingerprint must be 16 lower-case hexadecimal characters");
  }

  const rawRemotes = own(obj, "remotes");
  if (!Array.isArray(rawRemotes)) throw bad("remotes must be a list");
  if (rawRemotes.length > MAX_SETTINGS_REMOTES) throw bad(`remotes must hold at most ${MAX_SETTINGS_REMOTES} remotes`);
  const remotes = rawRemotes.map((r, i) => parseRemote(i, r));
  const remoteNames = new Set<string>();
  remotes.forEach((r, i) => {
    if (remoteNames.has(r.name)) throw bad(`remotes[${i}].name occurs twice in the file`);
    remoteNames.add(r.name);
  });

  const rawJobs = own(obj, "jobs");
  if (!Array.isArray(rawJobs)) throw bad("jobs must be a list");
  if (rawJobs.length > MAX_SETTINGS_JOBS) throw bad(`jobs must hold at most ${MAX_SETTINGS_JOBS} jobs`);
  const jobs = rawJobs.map((j, i) => parseJob(i, j, remoteNames));

  const file: SettingsFile = {
    format: SETTINGS_FORMAT,
    version: SETTINGS_VERSION,
    exportedAt,
    appVersion,
    keyFingerprint,
    remotes,
    jobs,
  };
  const rawWarnings = own(obj, "warnings");
  if (rawWarnings !== undefined) {
    if (!Array.isArray(rawWarnings) || rawWarnings.length > MAX_SETTINGS_REMOTES) {
      throw bad(`warnings must be a list of at most ${MAX_SETTINGS_REMOTES} entries`);
    }
    file.warnings = rawWarnings.map((w, i) => text(`warnings[${i}]`, w));
  }
  return file;
}

// -------------------------------------------------------------------------------------- plan

/** The same value: scalars by identity (the configs hold nothing else), anything else by its JSON. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function remoteStatus(file: SettingsRemote, here: DeploymentRemote | undefined): RemoteStatus {
  if (here === undefined) return "missing";
  if (here.type !== file.type) return "present_differs";
  // Matched by name alone when either side's config is not known.
  if (file.config === null || here.config === null) return "present";
  const exported = withoutSecrets(here.type, here.config);
  // Absent and false are the same value of these, on either side.
  const flags = trueOnlyFieldsOf(here.type);
  for (const k of flags) {
    if ((own(file.config, k) === true) !== (own(exported, k) === true)) return "present_differs";
  }
  // SFTP's `hostKeyType` is not compared, on either side: the pin identifies the key, the type only orders the offer.
  const ignored: readonly string[] = here.type === "sftp" ? ["hostKeyType"] : [];
  for (const [k, v] of Object.entries(file.config)) {
    if (flags.includes(k) || ignored.includes(k)) continue;
    if (!Object.hasOwn(exported, k) || !same(exported[k], v)) return "present_differs";
  }
  return "present";
}

/** Every field an import sets, except `enabled` and `mirror` (forced off). */
function identical(job: Job, f: SettingsJob, srcId: string, dstId: string): boolean {
  return (
    job.name === f.name &&
    job.srcRemoteId === srcId &&
    job.dstRemoteId === dstId &&
    job.srcPath === f.srcPath &&
    job.dstPath === f.dstPath &&
    job.transform === f.transform &&
    job.kind === f.kind &&
    job.encryptNames === f.encryptNames &&
    job.includeGlob === f.includeGlob &&
    job.excludeGlob === f.excludeGlob &&
    job.concurrency === f.concurrency &&
    job.partSizeMib === f.partSizeMib &&
    job.strict === f.strict &&
    (job.schedule === null
      ? f.schedule === null
      : f.schedule !== null && job.schedule.cron === f.schedule.cron && job.schedule.tz === f.schedule.tz) &&
    job.keepVersions === f.keepVersions &&
    job.keepVersionDays === f.keepVersionDays &&
    job.notifyOnSuccess === f.notifyOnSuccess
  );
}

function blockedReason(src: boolean, dst: boolean): string {
  if (!src && !dst) return "the source and destination remotes are not in this deployment";
  return src ? "the destination remote is not in this deployment" : "the source remote is not in this deployment";
}

/** "v1\n" + one line per remote "r\t<name>\t<status>" + one per job "j\t<index>\t<status>", in file order. */
export function canonicalPlan(plan: Omit<ImportPlan, "planHash">): string {
  const lines = ["v1"];
  for (const r of plan.remotes) lines.push(`r\t${r.name}\t${r.status}`);
  for (const j of plan.jobs) lines.push(`j\t${j.index}\t${j.status}`);
  return `${lines.join("\n")}\n`;
}

async function sha256Hex(s: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * What importing `file` here would do. Rules per job, in this order: a name used more than once
 * in the file → invalid; a remote that does not exist here → blocked_remote; an identical existing
 * job → already_there; any other existing job of that name → name_taken; else create. Names are
 * compared exactly, as the remotes table's UNIQUE index does.
 */
export async function planImport(
  file: SettingsFile,
  existing: { remotes: DeploymentRemote[]; jobs: Job[]; fingerprint: string },
): Promise<ImportPlan> {
  const here = new Map(existing.remotes.map((r) => [r.name, r]));
  const remotes = file.remotes.map((r) => ({
    name: r.name,
    type: r.type,
    status: remoteStatus(r, here.get(r.name)),
    config: r.config,
  }));

  const timesNamed = new Map<string, number>();
  for (const j of file.jobs) timesNamed.set(j.name, (timesNamed.get(j.name) ?? 0) + 1);
  const jobsNamed = new Map<string, Job[]>();
  for (const j of existing.jobs) jobsNamed.set(j.name, [...(jobsNamed.get(j.name) ?? []), j]);

  const jobs = file.jobs.map((f, index): ImportPlan["jobs"][number] => {
    if ((timesNamed.get(f.name) ?? 0) > 1) return { index, name: f.name, status: "invalid", reason: DUPLICATE_JOB_NAME };
    const src = here.get(f.srcRemote);
    const dst = here.get(f.dstRemote);
    if (src === undefined || dst === undefined) {
      return { index, name: f.name, status: "blocked_remote", reason: blockedReason(src !== undefined, dst !== undefined) };
    }
    const named = jobsNamed.get(f.name) ?? [];
    if (named.some((j) => identical(j, f, src.id, dst.id))) return { index, name: f.name, status: "already_there" };
    if (named.length > 0) return { index, name: f.name, status: "name_taken", reason: NAME_TAKEN };
    return { index, name: f.name, status: "create" };
  });

  const plan: Omit<ImportPlan, "planHash"> = {
    keyMatches: file.keyFingerprint === existing.fingerprint,
    remotes,
    jobs,
    create: jobs.filter((j) => j.status === "create").length,
  };
  return { ...plan, planHash: await sha256Hex(canonicalPlan(plan)) };
}
