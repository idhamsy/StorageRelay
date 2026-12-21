/**
 * /api/jobs: what to copy from which remote and folder to which, and how (encrypt, decrypt or
 * plain), plus "Run now" (`POST /:id/run`). A backup job may carry a schedule (`{ cron, tz }`,
 * see src/engine/cron.ts) and an `enabled` switch; every job view adds `nextRun`, the next
 * scheduled start as a UTC ISO string (null without an enabled schedule). `mirror` (default
 * false), `keepVersions` (0 to 100, default 0 = off) and `keepVersionDays` (1 to 3650 or null,
 * the default) set mirror deletions and previous versions. A mirror job writing plaintext names
 * is allowed only to a destination whose remote type declares `caseSensitiveNames === true`
 * (S3); any other type, WebDAV or one this build does not know, is refused
 * (`mirror_unsupported`). `notifyOnSuccess` (default false; email notifications v1, R17) also
 * emails a run of the job that succeeded, from the moment it is turned on (a run that ended before
 * is never mailed; the time is kept server-side, src/db/jobs.ts `notify_success_at`); like
 * `schedule` and `enabled`, it may be changed while a run is active (src/db/jobs.ts updateJob).
 * Every job view also adds `lastSkip` (Task 8, R13): `{ at, count, why, remoteName }` for the
 * job's last skipped scheduled occurrence, until a transfer run of the job is created after it
 * (src/db/jobs.ts jobSkips), else null; it is read-only.
 *
 * `PUT /:id` takes an optional `ifUpdatedAt` (the `updatedAt` the client last read): the edit
 * then applies only while the stored job still has it, else 409 job_changed. `POST /:id/run`
 * takes an optional body `{ allowLargeDeletion?: boolean, approvedCount?: number }` (true only on
 * a mirror job). The approval is bound to the count the user confirmed (review I-3):
 * `approvedCount`, a positive integer, is required with `allowLargeDeletion: true` and refused
 * without it (400 invalid_run); the run is created only when the job's latest finished run
 * skipped exactly that many deletions as too many, else 409 nothing_to_approve; the new run may
 * then delete at most that many (`allowDeleteMax` on the run, see src/db/runs.ts createRun).
 *
 * `POST /:id/verify` `{ mode: "quick" | "full", versions?: boolean }` (versions default true)
 * starts a verify run of the job's destination (Plan 3D): 202 `{ runId }` as Run now; anything
 * else in the body → 400 invalid_run; an active run of the job → 409 run_active; nothing in the
 * job's index (and, with versions, no previous version) → 409 nothing_to_verify.
 *
 * Neither starts a run on a remote that needs a reconnect (email notifications v1, R12):
 * `refuseIfReconnectNeeded` answers 409 reconnect_needed, "Reconnect <name> first", when the remote
 * is flagged or past an expiry the provider reported (`blocksRuns`, src/oauth/expiry.ts). Run now
 * checks the source, then the destination, after the body checks and the 404 and before
 * `startRun`, so a job with an active run and a blocked remote answers reconnect_needed; a verify
 * checks the destination only, after its run_active check.
 */
import { isPieceSegment } from "@storagerelay/crypto";
import { Hono, type Context } from "hono";
import {
  deleteJob,
  getJob,
  insertJob,
  jobSkips,
  listJobs,
  updateJob,
  type Job,
  type JobFields,
  type JobSchedule,
  type JobSkip,
} from "../db/jobs.js";
import { countEntries } from "../db/index-entries.js";
import { listAccessStates } from "../db/oauth.js";
import { JOB_REMOTE_TYPE_UNKNOWN_MESSAGE, getRemoteRow, jobSaveRemoteTypeUnknown, refuseUnknownType } from "../db/remotes.js";
import { getActiveRun, type VerifyMode } from "../db/runs.js";
import { sumVersions } from "../db/versions.js";
import { canonicalTimeZone, nextRuns, parseCron } from "../engine/cron.js";
import { clashKey } from "../engine/paths.js";
import { VERSIONS_DIR, isReservedVersionsName } from "../engine/versions.js";
import type { AppEnv } from "../env.js";
import { ApiError } from "../http/errors.js";
import { firstBlocking } from "../oauth/expiry.js";
import { isRemoteType, staticCapabilitiesOf } from "../providers/registry.js";
import { normalizeRelPath, validateName } from "./remotes.js";
import { startRun } from "./runs.js";

/**
 * The refusal of a decrypt job with encrypted names whose source folder ends in a piece of a long
 * encrypted name (docs/FORMAT.md 6.6; plan 2026-12-04 Ruling 20). A fixed text: no name in it.
 */
export const PIECE_SOURCE_FOLDER =
  "srcPath: this folder is one piece of a long encrypted name (a folder named 0…). Choose the folder above it, or the folder named 1… at the end of the name";

const TRANSFORMS = ["encrypt", "decrypt", "plain"] as const;
const KINDS = ["migrate", "backup"] as const;
const DEFAULTS = {
  encryptNames: true,
  includeGlob: null,
  excludeGlob: null,
  concurrency: 2,
  partSizeMib: 256,
  strict: false,
  schedule: null,
  enabled: true,
  mirror: false,
  keepVersions: 0,
  keepVersionDays: null,
  notifyOnSuccess: false,
};
const MAX_GLOB_LENGTH = 1024;
/**
 * The smallest part size a job may have. It must stay above `MAX_EXPORT_BYTES` (10 MiB,
 * src/providers/gdrive-export.ts): an exported Google document then never goes up in parts, each
 * of which would export it afresh (exports are not byte-stable). A test pins it.
 */
export const MIN_PART_SIZE_MIB = 16;
const CONTROL_CHARS = /\p{Cc}/u;

/**
 * Whether a mirror job may write plaintext names to a destination of this remote type: only when
 * the type declares `caseSensitiveNames === true` (the value its Provider declares, which the
 * engine checks too). Fails closed: WebDAV, and any type this build does not know, may treat
 * `A.txt` and `a.txt` as one file.
 */
export function plainNameMirrorAllowed(type: string): boolean {
  return staticCapabilitiesOf(type)?.caseSensitiveNames === true;
}

/** Run now with `allowLargeDeletion: true` must say which count it approves (review I-3). */
export const APPROVED_COUNT_REQUIRED = "allowLargeDeletion needs approvedCount, the number of deletions approved (a whole number of at least 1)";
export const APPROVED_COUNT_WITHOUT_APPROVAL = "approvedCount is only allowed with allowLargeDeletion: true";
export const NOTHING_TO_VERIFY = "nothing to verify: the job has not stored any file yet";
const VERIFY_MODES: readonly VerifyMode[] = ["quick", "full"];
const VERIFY_FIELDS: readonly string[] = ["mode", "versions"];
const invalidRun = (message: string) => new ApiError(400, "invalid_run", message);

/** The body of `POST /:id/verify`: `{ mode, versions? }` and nothing else. */
function verifyOptions(body: Record<string, unknown>): { mode: VerifyMode; versions: boolean } {
  if (Object.keys(body).some((k) => !VERIFY_FIELDS.includes(k))) throw invalidRun("only mode and versions are allowed");
  const mode = own(body, "mode");
  if (typeof mode !== "string" || !(VERIFY_MODES as readonly string[]).includes(mode)) {
    throw invalidRun(`mode must be one of ${VERIFY_MODES.join(", ")}`);
  }
  // Defaults to true only when absent: null is not a choice.
  const versions = Object.hasOwn(body, "versions") ? own(body, "versions") : true;
  if (typeof versions !== "boolean") throw invalidRun("versions must be true or false");
  return { mode: mode as VerifyMode, versions };
}

function jsonObject(body: unknown): Record<string, unknown> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ApiError(400, "invalid_json", "request body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

export async function readBody(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    body = undefined;
  }
  return jsonObject(body);
}

/**
 * Like `readBody`, but an empty or whitespace-only body is `{}` (no options). Only for routes
 * whose whole body is optional; every other route keeps refusing an empty body.
 */
async function readOptionalBody(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    const text = await c.req.text();
    if (text.trim() === "") return {};
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return jsonObject(body);
}

const own = (obj: Record<string, unknown>, k: string): unknown => (Object.hasOwn(obj, k) ? obj[k] : undefined);
const invalid = (message: string) => new ApiError(400, "invalid_job", message);

function oneOf<T extends string>(field: string, raw: unknown, allowed: readonly T[]): T {
  if (typeof raw !== "string" || !(allowed as readonly string[]).includes(raw)) {
    throw invalid(`${field} must be one of ${allowed.join(", ")}`);
  }
  return raw as T;
}

function intIn(field: string, raw: unknown, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    throw invalid(`${field} must be an integer from ${min} to ${max}`);
  }
  return raw;
}

function bool(field: string, raw: unknown): boolean {
  if (typeof raw !== "boolean") throw invalid(`${field} must be true or false`);
  return raw;
}

/**
 * null, or a non-empty pattern without control characters ("" means none). Patterns are matched
 * (case-sensitively, see src/engine/glob.ts) against paths relative to the job's source folder,
 * so an alternative anchored with "/" or "./" could never match and is refused, and so is one
 * with a "." or ".." segment (`../x`, `a/./b`).
 */
function glob(field: string, raw: unknown): string | null {
  if (raw === null || raw === "") return null;
  if (typeof raw !== "string") throw invalid(`${field} must be a string or null`);
  if (raw.length > MAX_GLOB_LENGTH) throw invalid(`${field} must be at most ${MAX_GLOB_LENGTH} characters`);
  if (CONTROL_CHARS.test(raw)) throw invalid(`${field} must not contain control characters`);
  const alternatives = raw.split(",").map((p) => p.trim());
  if (alternatives.some((p) => /^\.?\//.test(p))) {
    throw new ApiError(
      400,
      "invalid_glob",
      `${field}: patterns are relative to the job's source folder — remove the leading / or ./`,
    );
  }
  // Whole segments only: `**`, `*.`, `a..b` and `.hidden` stay valid.
  if (alternatives.some((p) => p.split("/").some((seg) => seg === "." || seg === ".."))) {
    throw new ApiError(400, "invalid_glob", `${field}: patterns must not contain . or .. segments`);
  }
  return raw;
}

/** A folder path; an invalid one → ApiError(400, "invalid_path") naming `field`. */
function relPath(field: string, raw: unknown): string {
  if (typeof raw !== "string") throw new ApiError(400, "invalid_path", `${field} is required`);
  try {
    return normalizeRelPath(raw);
  } catch (err) {
    if (err instanceof ApiError) throw new ApiError(400, err.code, `${field}: ${err.message}`);
    throw err;
  }
}

function remoteId(field: string, raw: unknown): string {
  if (typeof raw !== "string" || raw === "") throw new ApiError(400, "invalid_remote", `${field} is required`);
  return raw;
}

/**
 * A cron expression from the client: ApiError(400, "invalid_cron") naming `field` (and, from
 * parseCron, which of the 5 cron fields is wrong).
 */
export function cronField(field: string, raw: unknown): string {
  if (typeof raw !== "string") throw new ApiError(400, "invalid_cron", `${field} must be a 5-field cron expression`);
  try {
    parseCron(raw);
  } catch (err) {
    if (err instanceof ApiError) throw new ApiError(400, err.code, `${field}: ${err.message}`);
    throw err;
  }
  return raw.trim().split(/\s+/).join(" ");
}

/**
 * An IANA time zone from the client, canonicalised (`asia/jakarta` → `Asia/Jakarta`):
 * ApiError(400, "invalid_timezone") naming `field`.
 */
export function tzField(field: string, raw: unknown): string {
  try {
    if (typeof raw !== "string") throw new Error();
    return canonicalTimeZone(raw);
  } catch {
    throw new ApiError(400, "invalid_timezone", `${field} must be an IANA time zone such as Europe/Berlin`);
  }
}

function schedule(raw: unknown): JobSchedule | null {
  if (raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw invalid("schedule must be null or { cron, tz }");
  const obj = raw as Record<string, unknown>;
  return { cron: cronField("schedule.cron", own(obj, "cron")), tz: tzField("schedule.tz", own(obj, "tz")) };
}

/** null (no age limit) or 1 to 3650 days. */
function keepVersionDays(raw: unknown): number | null {
  return raw === null ? null : intIn("keepVersionDays", raw, 1, 3650);
}

/** A PUT's optional `ifUpdatedAt` (the `updatedAt` the client read); not a job field. */
function ifUpdatedAtOf(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
    throw invalid("ifUpdatedAt must be a non-negative integer");
  }
  return raw;
}

/** `a` is `b` or inside it, or the other way round ("" is a remote's root). */
function overlaps(a: string, b: string): boolean {
  return a === b || a === "" || b === "" || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** The overlap refusal when the two paths overlap as they are written. */
export const OVERLAPPING_PATHS = "source and destination are on the same remote and one folder contains the other";
/** The overlap refusal when they overlap only once folded (`foldedOverlap`; owner's text, 2026-12-16). */
export const OVERLAPPING_PATHS_FOLDED =
  "source and destination are on the same remote and one folder contains the other: on this storage type the app treats names that differ only in letter case as the same folder";

const overlappingPaths = (message: string) => new ApiError(400, "overlapping_paths", message);

/**
 * Whether a job's two folders on one remote of this type overlap once folded as the engine folds
 * names for clashes (`clashKey`: `Photos` and `photos/backup` are one folder on OneDrive, Dropbox,
 * WebDAV, SFTP); never on a type that declares `caseSensitiveNames === true`, where the exact
 * compare alone decides. Fails closed like `plainNameMirrorAllowed`: a type this build does not
 * know is folded. Two remote rows for one storage are not compared (a known limit).
 */
function foldedOverlap(type: string, a: string, b: string): boolean {
  return staticCapabilitiesOf(type)?.caseSensitiveNames !== true && overlaps(clashKey(a), clashKey(b));
}

/**
 * The job's fields from a request body. On update, `base` is the stored job and absent fields
 * keep its values; on create, absent optional fields take their defaults.
 */
export async function validateJob(db: D1Database, body: Record<string, unknown>, base?: JobFields): Promise<JobFields> {
  const pick = (k: keyof JobFields): unknown => {
    const v = own(body, k);
    if (v !== undefined) return v;
    if (base !== undefined) return base[k];
    return (DEFAULTS as Record<string, unknown>)[k];
  };
  const f: JobFields = {
    name: validateName(pick("name")),
    srcRemoteId: remoteId("srcRemoteId", pick("srcRemoteId")),
    srcPath: relPath("srcPath", pick("srcPath")),
    dstRemoteId: remoteId("dstRemoteId", pick("dstRemoteId")),
    dstPath: relPath("dstPath", pick("dstPath")),
    transform: oneOf("transform", pick("transform"), TRANSFORMS),
    kind: oneOf("kind", pick("kind"), KINDS),
    encryptNames: bool("encryptNames", pick("encryptNames")),
    includeGlob: glob("includeGlob", pick("includeGlob")),
    excludeGlob: glob("excludeGlob", pick("excludeGlob")),
    concurrency: intIn("concurrency", pick("concurrency"), 1, 3) as 1 | 2 | 3,
    partSizeMib: intIn("partSizeMib", pick("partSizeMib"), MIN_PART_SIZE_MIB, 1024),
    strict: bool("strict", pick("strict")),
    schedule: schedule(pick("schedule")),
    enabled: bool("enabled", pick("enabled")),
    mirror: bool("mirror", pick("mirror")),
    keepVersions: intIn("keepVersions", pick("keepVersions"), 0, 100),
    keepVersionDays: keepVersionDays(pick("keepVersionDays")),
    notifyOnSuccess: bool("notifyOnSuccess", pick("notifyOnSuccess")),
  };
  if (f.kind === "migrate" && f.schedule !== null) {
    throw invalid("schedule must be null for a migrate job (only backup jobs run on a schedule)");
  }
  // The exact compare first (it needs no remote row); the folded one once the type is known.
  if (f.srcRemoteId === f.dstRemoteId && overlaps(f.srcPath, f.dstPath)) throw overlappingPaths(OVERLAPPING_PATHS);
  // Folded like the engine does (".ECS-Versions", ".ecs-versions.", NFKC variants), any segment.
  if (f.dstPath.split("/").some(isReservedVersionsName)) {
    throw new ApiError(400, "invalid_path", `dstPath: must not be inside ${VERSIONS_DIR}`);
  }
  // A decrypt job's mapper reads nothing of its source folder, so a source folder ending in a
  // piece would cut a long name in two: its children would never decrypt (Ruling 20). The shape
  // alone decides (a plain folder named "0" + 142 base32 characters is refused as well).
  if (f.transform === "decrypt" && f.encryptNames && isPieceSegment(f.srcPath.slice(f.srcPath.lastIndexOf("/") + 1))) {
    throw new ApiError(400, "invalid_path", PIECE_SOURCE_FOLDER);
  }
  // A remote of a type this build does not know (409 remote_type_unknown): nothing could run on it,
  // so a job is never created, imported or pointed at one. An edit that keeps the remote it had is
  // let through (review of audit A L1): the owner can still disable or rename such a job.
  const remoteRow = async (field: "source" | "destination", id: string, baseId: string | undefined) => {
    const row = await getRemoteRow(db, id);
    if (row === null) throw new ApiError(400, "invalid_remote", `${field} remote not found`);
    if (id !== baseId) refuseUnknownType(row, jobSaveRemoteTypeUnknown(field));
    return row;
  };
  await remoteRow("source", f.srcRemoteId, base?.srcRemoteId);
  const dst = await remoteRow("destination", f.dstRemoteId, base?.dstRemoteId);
  // Reached with a destination of an unknown type only by an edit that keeps it (above): its two
  // type-dependent checks are skipped, so such a job can still be disabled or renamed. It cannot
  // run (Run now, Verify and the scheduler refuse it), and pointing it elsewhere checks again.
  const typeKnown = isRemoteType(dst.type);
  if (typeKnown && f.srcRemoteId === f.dstRemoteId && foldedOverlap(dst.type, f.srcPath, f.dstPath)) {
    throw overlappingPaths(OVERLAPPING_PATHS_FOLDED);
  }
  // On a destination that folds case, a source rename Report.txt → report.txt would write the
  // new name and then delete the old one: the same file. Encrypted names never collide so.
  const plaintextNames = !(f.transform === "encrypt" && f.encryptNames);
  if (typeKnown && f.mirror && plaintextNames && !plainNameMirrorAllowed(dst.type)) {
    throw new ApiError(
      400,
      "mirror_unsupported",
      "mirror deletions on this destination need encrypted names (it may treat A.txt and a.txt as one file)",
    );
  }
  return f;
}

/** The next scheduled start, or null without an enabled schedule. */
function nextRunOf(job: Job, now: Date): string | null {
  if (job.schedule === null || !job.enabled || job.kind !== "backup") return null;
  try {
    const [next] = nextRuns(parseCron(job.schedule.cron), job.schedule.tz, now, 1);
    return next === undefined ? null : next.toISOString();
  } catch {
    // A stored expression this build no longer accepts: no next run rather than a failed list.
    return null;
  }
}

/**
 * A job as the API answers it: the stored job, `nextRun`, and `lastSkip` (Task 8, R13: the job's
 * last skipped scheduled occurrence while no transfer run of it was created since, from `jobSkips`; null
 * otherwise).
 */
const view = (job: Job, skips: ReadonlyMap<string, JobSkip>, now = new Date()) => ({
  ...job,
  nextRun: nextRunOf(job, now),
  lastSkip: skips.get(job.id) ?? null,
});

/**
 * Refuses a run on a remote of a type this build does not know (409 remote_type_unknown, audit A
 * L1), then on a remote that needs a reconnect (R12): throws ApiError(409, "reconnect_needed",
 * "Reconnect <name> first") for the first of `remoteIds`, in the order given, that `blocksRuns`
 * (flagged, or past an expiry the provider reported). A remote without a token row (not OAuth, or
 * none written yet) never blocks. One read of each remote's row and one of the access states,
 * nothing unsealed. The scheduler applies the same tests (Task 8b: the same `firstBlocking`,
 * src/oauth/expiry.ts; the type: `unknownTypeRemote`, src/scheduler.ts).
 */
export async function refuseIfReconnectNeeded(db: D1Database, remoteIds: string[], now: number): Promise<void> {
  // First, the type (audit A L1): a remote of a type this build does not know answers 409
  // remote_type_unknown, and no run is created. Nothing is unsealed.
  for (const id of remoteIds) {
    const row = await getRemoteRow(db, id);
    if (row !== null) refuseUnknownType(row, JOB_REMOTE_TYPE_UNKNOWN_MESSAGE);
  }
  const states = new Map((await listAccessStates(db)).map((s) => [s.remoteId, s]));
  const blocking = firstBlocking(states, remoteIds, now);
  if (blocking !== null) throw new ApiError(409, "reconnect_needed", `Reconnect ${blocking.name} first`);
}

function fieldsOf(job: Job): JobFields {
  const { id: _id, createdBy: _by, createdAt: _at, updatedAt: _up, ...fields } = job;
  return fields;
}

export const jobs = new Hono<AppEnv>()
  .get("/", async (c) => {
    const now = new Date();
    const [all, skips] = await Promise.all([listJobs(c.env.DB), jobSkips(c.env.DB)]);
    return c.json(all.map((j) => view(j, skips, now)));
  })

  .post("/", async (c) => {
    const fields = await validateJob(c.env.DB, await readBody(c));
    const now = Date.now();
    const job: Job = { id: crypto.randomUUID(), ...fields, createdBy: c.var.actor, createdAt: now, updatedAt: now };
    await insertJob(c.env.DB, job);
    // A new job has never been skipped.
    return c.json(view(job, new Map()), 201);
  })

  .get("/:id", async (c) => {
    const job = await getJob(c.env.DB, c.req.param("id"));
    if (job === null) throw new ApiError(404, "not_found", "job not found");
    return c.json(view(job, await jobSkips(c.env.DB)));
  })

  .put("/:id", async (c) => {
    const id = c.req.param("id");
    const body = await readBody(c);
    const stored = await getJob(c.env.DB, id);
    if (stored === null) throw new ApiError(404, "not_found", "job not found");
    const ifUpdatedAt = ifUpdatedAtOf(own(body, "ifUpdatedAt"));
    const fields = await validateJob(c.env.DB, body, fieldsOf(stored));
    const job = await updateJob(c.env.DB, id, fields, c.var.actor, ifUpdatedAt);
    // An edit never clears the note: the answer carries it like GET does.
    return c.json(view(job, await jobSkips(c.env.DB)));
  })

  .delete("/:id", async (c) => {
    await deleteJob(c.env.DB, c.req.param("id"), c.var.actor);
    return c.body(null, 204);
  })

  .post("/:id/run", async (c) => {
    const id = c.req.param("id");
    const body = await readOptionalBody(c);
    const allowLargeDeletion = own(body, "allowLargeDeletion");
    if (allowLargeDeletion !== undefined && typeof allowLargeDeletion !== "boolean") {
      throw new ApiError(400, "invalid_run", "allowLargeDeletion must be true or false");
    }
    const approvedCount = own(body, "approvedCount");
    if (allowLargeDeletion === true) {
      if (typeof approvedCount !== "number" || !Number.isSafeInteger(approvedCount) || approvedCount < 1) {
        throw new ApiError(400, "invalid_run", APPROVED_COUNT_REQUIRED);
      }
    } else if (approvedCount !== undefined) {
      throw new ApiError(400, "invalid_run", APPROVED_COUNT_WITHOUT_APPROVAL);
    }
    const job = await getJob(c.env.DB, id);
    if (job === null) throw new ApiError(404, "not_found", "job not found");
    if (allowLargeDeletion === true && !job.mirror) {
      throw new ApiError(400, "invalid_run", "allowLargeDeletion needs a job with mirror deletions on");
    }
    // Before startRun, so it also answers a job whose run is active (R12).
    await refuseIfReconnectNeeded(c.env.DB, [job.srcRemoteId, job.dstRemoteId], Date.now());
    const run = await startRun(
      c.env,
      id,
      c.var.actor,
      "manual",
      allowLargeDeletion === true ? { allowLargeDelete: true, approvedCount: approvedCount as number } : {},
    );
    return c.json({ runId: run.id }, 202);
  })

  .post("/:id/verify", async (c) => {
    const id = c.req.param("id");
    const verify = verifyOptions(await readOptionalBody(c));
    const db = c.env.DB;
    const job = await getJob(db, id);
    if (job === null) throw new ApiError(404, "not_found", "job not found");
    // An active run answers run_active first, whatever the index holds (createRun enforces it too).
    if ((await getActiveRun(db, id)) !== null) throw new ApiError(409, "run_active", "job already has an active run");
    // A verify reads the destination only.
    await refuseIfReconnectNeeded(db, [job.dstRemoteId], Date.now());
    const kept = verify.versions ? (await sumVersions(db, id)).files : 0;
    if ((await countEntries(db, id)) === 0 && kept === 0) throw new ApiError(409, "nothing_to_verify", NOTHING_TO_VERIFY);
    const run = await startRun(c.env, id, c.var.actor, "manual", { verify });
    return c.json({ runId: run.id }, 202);
  });
