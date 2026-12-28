/**
 * /api/settings: what the Settings page shows, and the settings file (Plan 3D decision 16).
 *
 * - `GET /` → fingerprint, Access status, app version, ECS1 format version, chunk size, identity,
 *   and whether ALLOWED_EMAILS holds its one valid address (a boolean, never the address).
 * - `GET /export` → the settings file (src/engine/settings-file.ts) as a download, audited
 *   `settings.export`. Each remote's config is its public config (`publicConfig`, what
 *   `GET /api/remotes` shows) without the type's secret keys, so no credential, token, account
 *   id or drive id is in it; `oauth_tokens` is never read. A HEAD or any other method is 405 and
 *   audits nothing (Hono hands HEAD to GET routes). A deployment whose file would be refused by
 *   the import (over 200 remotes, 1000 jobs or 1 MiB) is 409 settings_too_large: every export imports.
 *   A stored remote of a type this build does not know (`isRemoteType`) is left out of the file,
 *   with every job that uses it, each named in the file's `warnings` (the import refuses an
 *   unknown type); nothing of it is unsealed. A file that would hold more warnings than the import
 *   takes (200; left-out ones count) is settings_too_large as well (`tooManyNotes`), checked once
 *   the other limits hold.
 * - `POST /import/plan` `{ file }` → the ImportPlan. Writes nothing.
 * - `POST /import/apply` `{ file, planHash }` → recomputes the plan; another hash → 409
 *   import_changed. Audited `settings.import` before the first insert. Each `create` job goes
 *   through validateJob with its remotes resolved by name, `enabled` and `mirror` forced off (every
 *   other field, `notifyOnSuccess` included, as the file has it; with it on, only runs that end
 *   after the import are mailed, since src/db/jobs.ts stamps `notify_success_at`), and is
 *   inserted only while no job has its name (two applies racing create it once; the loser reports
 *   it `name_taken`); one that fails validation is skipped as `invalid` with the validation
 *   message and does not stop the others.
 *
 * Import creates jobs only (owner decision 4; OWNER QUESTION 1, option A): nothing here inserts,
 * updates or deletes a remote or an `oauth_tokens` row, or changes an existing job. A request body
 * is at most MAX_SETTINGS_BYTES + 4 KiB and the file in it at most MAX_SETTINGS_BYTES (413
 * too_large); bodies are never logged.
 */
import { DEFAULT_CHUNK_SIZE, VERSION as FORMAT_VERSION } from "@storagerelay/crypto";
import { Hono, type Context } from "hono";
import { isAccessConfigured } from "../auth/access.js";
import { parseAllowedEmails } from "../auth/allowed-emails.js";
import { audit } from "../db/audit.js";
import { insertJobIfNameFree, listJobs, type Job } from "../db/jobs.js";
import { isUnreadable, listRemotes, loadRemote } from "../db/remotes.js";
import {
  buildSettingsFile,
  exportChanged,
  MAX_SETTINGS_BYTES,
  MAX_SETTINGS_JOBS,
  MAX_SETTINGS_REMOTES,
  NAME_TAKEN,
  parseSettingsFile,
  planImport,
  type DeploymentRemote,
  type ImportPlan,
  type SettingsFile,
} from "../engine/settings-file.js";
import type { AppEnv, Env, Identity } from "../env.js";
import { ApiError } from "../http/errors.js";
import { isRemoteType } from "../providers/registry.js";
import { getAppKeys, type AppKeys } from "../secrets.js";
import { VERSION } from "../version.js";
import { validateJob } from "./jobs.js";
import { publicConfig } from "./remotes.js";

export interface Settings {
  /** Fingerprint of MASTER_KEY (hex of its 8-byte key id), never the key itself. */
  fingerprint: string;
  /**
   * True when ACCESS_TEAM_DOMAIN and ACCESS_AUD are both set (token mode). False says nothing about
   * whether Access protects the app: `identity.mode` does.
   */
  accessConfigured: boolean;
  version: string;
  /** The ECS1 file format version this build writes. */
  formatVersion: number;
  chunkSize: number;
  /**
   * Who is signed in: the verified Access email and the team domain (null in platform mode), or `{ mode: "dev" }` for the
   * localhost dev bypass (no verified identity, so no email). Never a token.
   */
  identity: Identity | null;
  /**
   * True when ALLOWED_EMAILS holds exactly one valid address. Never the address. False only
   * reaches the browser through the local dev bypass: through Access an invalid value is a 503.
   */
  allowedEmailSet: boolean;
}

/** Whether ALLOWED_EMAILS holds exactly one valid address (the app's one user). */
function allowedEmailSet(env: Env): boolean {
  return parseAllowedEmails(env.ALLOWED_EMAILS).ok;
}

/** Jobs validated and inserted at a time by an import. */
const IMPORT_BATCH = 25;
const PLAN_HASH = /^[0-9a-fA-F]{64}$/;

/** Only the fields meant for display, whatever else the variable might carry. */
function identityView(identity: Identity | undefined): Identity | null {
  if (identity === undefined) return null;
  if (identity.mode === "dev") return { mode: "dev" };
  return { mode: "access", email: identity.email, teamDomain: identity.teamDomain };
}

/**
 * The most a request body may hold: the file (MAX_SETTINGS_BYTES, checked again on its own once
 * parsed) and room for `planHash` and the JSON around it, so a compact file of exactly 1 MiB fits.
 */
const MAX_BODY_BYTES = MAX_SETTINGS_BYTES + 4096;

const tooLarge = (what: string, limit: number) => new ApiError(413, "too_large", `${what} is larger than ${limit} bytes`);
const own = (obj: Record<string, unknown>, k: string): unknown => (Object.hasOwn(obj, k) ? obj[k] : undefined);

/** The JSON object body, refused with 413 past MAX_BODY_BYTES (declared, or counted while read). */
async function readLimitedBody(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  const declared = Number(c.req.header("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw tooLarge("the request", MAX_BODY_BYTES);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const stream = c.req.raw.body;
  if (stream !== null) {
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw tooLarge("the request", MAX_BODY_BYTES);
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    body = undefined;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ApiError(400, "invalid_json", "request body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

/** The compact JSON of `raw`. A value nested too deeply to stringify (JSON.parse takes any depth) → 400. */
function jsonOf(raw: unknown): string {
  try {
    return JSON.stringify(raw);
  } catch (err) {
    if (err instanceof RangeError) throw new ApiError(400, "invalid_settings_file", "the settings file is nested too deeply");
    throw err;
  }
}

/** The body's `file`, at most MAX_SETTINGS_BYTES as JSON, parsed. */
function fileOf(body: Record<string, unknown>): SettingsFile {
  const raw = own(body, "file");
  if (raw !== undefined && new TextEncoder().encode(jsonOf(raw)).byteLength > MAX_SETTINGS_BYTES) {
    throw tooLarge("the settings file", MAX_SETTINGS_BYTES);
  }
  return parseSettingsFile(raw);
}

/** The export's refusal when its file would hold more notes than the import takes (owner-approved 2026-12-18). */
export const tooManyNotes = (n: number) =>
  `The settings file would hold ${n} notes about left-out or unreadable items, and a file can hold at most ${MAX_SETTINGS_REMOTES}. Delete the remote that cannot be read, or the jobs that use it, then export again.`;

/**
 * The remotes of this deployment with their public config (null when it does not open). With
 * `names`, only those remotes: a plan needs no other. A remote deleted after it was listed is left
 * out of a plan (it is missing now) and fails an export (409 export_changed), whose jobs may name
 * it. A remote of a type this build does not know is never unsealed: it comes with a null config
 * and `unknownType` (a plan finds a file's remote of that name of another type; an export leaves
 * it out, buildSettingsFile). Builds no provider, reads no token.
 */
async function deploymentRemotes(
  db: D1Database,
  keys: AppKeys,
  opts: { names?: ReadonlySet<string>; whenGone: "skip" | "refuse" },
): Promise<DeploymentRemote[]> {
  const out: DeploymentRemote[] = [];
  for (const row of await listRemotes(db)) {
    if (opts.names !== undefined && !opts.names.has(row.name)) continue;
    const storedType: string = row.type;
    if (!isRemoteType(storedType)) {
      out.push({ id: row.id, name: row.name, type: storedType, config: null, unknownType: true });
      continue;
    }
    let config: Record<string, unknown> | null = null;
    try {
      config = publicConfig(await loadRemote(db, keys, row.id));
    } catch (err) {
      if (err instanceof ApiError && err.code === "not_found") {
        if (opts.whenGone === "skip") continue;
        throw exportChanged();
      }
      if (!isUnreadable(err)) throw err;
    }
    out.push({ id: row.id, name: row.name, type: row.type, config });
  }
  return out;
}

async function planFor(env: Env, file: SettingsFile): Promise<{ plan: ImportPlan; remotes: DeploymentRemote[] }> {
  const keys = await getAppKeys(env);
  const remotes = await deploymentRemotes(env.DB, keys, { names: new Set(file.remotes.map((r) => r.name)), whenGone: "skip" });
  const jobs = await listJobs(env.DB);
  return { plan: await planImport(file, { remotes, jobs, fingerprint: keys.subkeys.fingerprint }), remotes };
}

/** YYYYMMDD in UTC. */
const dateStamp = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, "");

function methodNotAllowed(c: Context<AppEnv>): Response {
  return c.json({ error: { code: "method_not_allowed", message: "use GET" } }, 405, { Allow: "GET" });
}

export const settings = new Hono<AppEnv>()
  .get("/", async (c) => {
    const { subkeys } = await getAppKeys(c.env);
    const body: Settings = {
      fingerprint: subkeys.fingerprint,
      accessConfigured: isAccessConfigured(c.env),
      version: VERSION,
      formatVersion: FORMAT_VERSION,
      chunkSize: DEFAULT_CHUNK_SIZE,
      identity: identityView(c.var.identity),
      allowedEmailSet: allowedEmailSet(c.env),
    };
    return c.json(body);
  })

  .get("/export", async (c) => {
    // Hono hands HEAD to GET routes: only a real GET exports and audits.
    if (c.req.method !== "GET") return methodNotAllowed(c);
    const keys = await getAppKeys(c.env);
    // Jobs first: a remote cannot be deleted while a job uses it, so every job read here finds its remote.
    const jobs = await listJobs(c.env.DB);
    const remotes = await deploymentRemotes(c.env.DB, keys, { whenGone: "refuse" });
    const now = new Date();
    const file = buildSettingsFile({ remotes, jobs, fingerprint: keys.subkeys.fingerprint, now });
    const text = JSON.stringify(file, null, 2);
    // Every export imports: a file the import would refuse is not written.
    const bytes = new TextEncoder().encode(text).byteLength;
    const over = [
      file.remotes.length > MAX_SETTINGS_REMOTES ? `${file.remotes.length} remotes (at most ${MAX_SETTINGS_REMOTES})` : null,
      file.jobs.length > MAX_SETTINGS_JOBS ? `${file.jobs.length} jobs (at most ${MAX_SETTINGS_JOBS})` : null,
      bytes > MAX_SETTINGS_BYTES ? `${bytes} bytes (at most ${MAX_SETTINGS_BYTES})` : null,
    ].filter((x): x is string => x !== null);
    if (over.length > 0) {
      throw new ApiError(409, "settings_too_large", `the settings are too large for one file: ${over.join(", ")}`);
    }
    // The import takes at most MAX_SETTINGS_REMOTES warnings (parseSettingsFile), left-out ones
    // included. Checked once the limits above hold: past the remote limit the notes about unreadable
    // remotes (one per remote) only follow from the remote count, which is the cause to fix.
    const notes = file.warnings?.length ?? 0;
    if (notes > MAX_SETTINGS_REMOTES) throw new ApiError(409, "settings_too_large", tooManyNotes(notes));
    await audit(c.env.DB, c.var.actor, "settings.export");
    return c.body(text, 200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="storagerelay-settings-${dateStamp(now)}.json"`,
    });
  })
  .all("/export", (c) => methodNotAllowed(c))

  .post("/import/plan", async (c) => {
    const file = fileOf(await readLimitedBody(c));
    return c.json((await planFor(c.env, file)).plan);
  })

  .post("/import/apply", async (c) => {
    const body = await readLimitedBody(c);
    const planHash = own(body, "planHash");
    if (typeof planHash !== "string" || !PLAN_HASH.test(planHash)) {
      throw new ApiError(400, "invalid_plan_hash", "planHash must be 64 hexadecimal characters");
    }
    const file = fileOf(body);
    const { plan, remotes } = await planFor(c.env, file);
    // The statuses the user confirmed, not only their count: a count would accept another plan of the same size.
    if (plan.planHash !== planHash.toLowerCase()) {
      throw new ApiError(409, "import_changed", "the settings here changed since the plan was made — review the plan again");
    }

    // Audited before the first insert, so an apply that fails midway is on record too; each job
    // created has its own job.create row.
    await audit(c.env.DB, c.var.actor, "settings.import");

    const idOf = new Map(remotes.map((r) => [r.name, r.id]));
    const created: { index: number; id: string; name: string }[] = [];
    const skipped: ImportPlan["jobs"] = plan.jobs.filter((j) => j.status !== "create");
    const todo = plan.jobs.filter((j) => j.status === "create");
    const now = Date.now();
    for (let i = 0; i < todo.length; i += IMPORT_BATCH) {
      const group = todo.slice(i, i + IMPORT_BATCH);
      const results = await Promise.allSettled(
        group.map(async (entry) => {
          const { srcRemote, dstRemote, ...fields } = file.jobs[entry.index]!;
          const validated = await validateJob(c.env.DB, {
            ...fields,
            srcRemoteId: idOf.get(srcRemote),
            dstRemoteId: idOf.get(dstRemote),
            enabled: false,
            mirror: false,
          });
          const job: Job = { id: crypto.randomUUID(), ...validated, createdBy: c.var.actor, createdAt: now, updatedAt: now };
          // Two applies of one plan racing (a double click, a retry): the name goes to one of them.
          if (!(await insertJobIfNameFree(c.env.DB, job))) return null;
          return { index: entry.index, id: job.id, name: job.name };
        }),
      );
      const failures: unknown[] = [];
      for (const [k, r] of results.entries()) {
        const entry = group[k]!;
        if (r.status === "fulfilled") {
          if (r.value !== null) created.push(r.value);
          else skipped.push({ index: entry.index, name: entry.name, status: "name_taken", reason: NAME_TAKEN });
        }
        // A validation message names fields and rules, never values.
        else if (r.reason instanceof ApiError && r.reason.status < 500) {
          skipped.push({ index: entry.index, name: entry.name, status: "invalid", reason: r.reason.message });
        } else failures.push(r.reason);
      }
      // A D1 or other unexpected failure: the jobs created so far stay (each audited job.create).
      if (failures.length > 0) throw failures[0];
    }
    skipped.sort((a, b) => a.index - b.index);
    return c.json({ created, skipped });
  });
