/**
 * The Settings page's export and import (Plan 3D decision 16), as plain data: the checks on a
 * chosen file before the server sees it, the words for an import plan and its result, the form a
 * missing remote is added with, and the About line. No React and no I/O, so it is tested in Node.
 *
 * Import creates jobs only (owner decision 4). A remote the file names and this deployment lacks is
 * shown as missing; "Add this remote…" opens the Remotes page with the form pre-filled from the
 * file, passed in `history.state` (never in the URL): the remote form for the types it edits, the
 * Connect form for the connected ones (OWNER QUESTION 1, option A), every secret left for the user
 * to type. Nothing outside the page keeps the import (the connect flag below holds only a
 * constant and a time), so after adding a remote the user chooses the file again.
 *
 * The file's jobs are sent as the file has them, never rewritten here: a job's `notifyOnSuccess`
 * ("Email me when this job finishes") reaches the server unchanged, and the server reads a job
 * without it (an older file) as off (src/engine/settings-file.ts).
 *
 * Every text here is fixed or built from a name and a server sentence; nothing from the file is
 * ever rendered as HTML (the page renders these as text). No remote-type literal: the types are
 * told apart by isFormType and isOAuthType.
 */
import { isOAuthType, type ImportPlan, type ImportPlanJob, type ImportPlanRemote, type ImportResult } from "./api.js";
import { oauthDraftFromImported, TYPE_NAMES, type OAuthDraft } from "./oauth-form.js";
import type { Tone } from "./progress.js";
import { draftFromImported, FORM_TYPE_NAMES, isFormType, type Draft } from "./remote-form.js";

/** The server's limit (src/engine/settings-file.ts MAX_SETTINGS_BYTES). */
export const MAX_SETTINGS_FILE_BYTES = 1024 * 1024;

const SETTINGS_FORMAT = "storagerelay-settings";
/**
 * The id the app wrote under the project's former name. Still read (never written), so a
 * settings file exported before the rename imports; docs/FORMAT.md section 10.
 */
const LEGACY_SETTINGS_FORMAT = "edgecrypt-sync-settings";

export const FILE_TOO_LARGE = "This file is larger than 1 MiB, more than a settings file may hold. Choose a settings file exported by StorageRelay.";
export const FILE_NOT_JSON = "This file is not a settings file: it is not JSON. Choose a settings file exported by StorageRelay.";
export const FILE_NOT_OBJECT = "This file is not a settings file: it does not hold a JSON object. Choose a settings file exported by StorageRelay.";
export const FILE_WRONG_FORMAT = "This JSON file is not a StorageRelay settings file. Choose a settings file exported by StorageRelay.";

/** The check on a chosen file's size, before it is read (File.size). */
export function fileSizeError(size: number): string | null {
  return size > MAX_SETTINGS_FILE_BYTES ? FILE_TOO_LARGE : null;
}

/**
 * The chosen file's text as the JSON object to send: at most 1 MiB, JSON, an object, of the
 * settings format. The server checks everything again. A refusal is a fixed sentence: nothing of
 * the file is repeated.
 */
export function readSettingsFile(text: string): { ok: true; file: unknown } | { ok: false; message: string } {
  if (text.length > MAX_SETTINGS_FILE_BYTES || new TextEncoder().encode(text).byteLength > MAX_SETTINGS_FILE_BYTES) {
    return { ok: false, message: FILE_TOO_LARGE };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, message: FILE_NOT_JSON };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { ok: false, message: FILE_NOT_OBJECT };
  const format = Object.hasOwn(parsed, "format") ? (parsed as Record<string, unknown>)["format"] : undefined;
  if (format !== SETTINGS_FORMAT && format !== LEGACY_SETTINGS_FORMAT) return { ok: false, message: FILE_WRONG_FORMAT };
  return { ok: true, file: parsed };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Shown when the plan's file was written under another master key. */
export const KEY_MISMATCH_WARNING =
  "This file comes from a deployment with another encryption key (another fingerprint). Encrypted backups made there cannot be read here unless both use the same MASTER_KEY.";

/** What the import does to the jobs it creates. */
export const IMPORTED_JOBS_NOTE = "Imported jobs are switched off and have mirror deletions off: review and enable them.";

/**
 * The plan in a few lines: what an import would create and what it would leave, whether it can
 * be applied, and the button's label ("Import 2 jobs"; disabled at 0, with the reason as the last line).
 */
export function planSummary(plan: ImportPlan): { lines: string[]; canApply: boolean; applyLabel: string } {
  const count = (s: ImportPlanJob["status"]) => plan.jobs.filter((j) => j.status === s).length;
  const create = plan.create;
  const already = count("already_there");
  const taken = count("name_taken");
  const blocked = count("blocked_remote");
  const invalid = count("invalid");
  const lines: string[] = [];
  if (create > 0) lines.push(`${plural(create, "job", "jobs")} to create, switched off and with mirror deletions off`);
  if (already > 0) lines.push(`${already} already here`);
  if (blocked > 0) lines.push(`${blocked} waiting for a remote that is not here yet`);
  if (taken > 0) lines.push(`${taken} not created: another job already has the name`);
  if (invalid > 0) lines.push(`${invalid} not valid`);
  const canApply = create > 0;
  if (!canApply) {
    lines.push(
      plan.jobs.length === 0
        ? "Nothing to import: the file holds no jobs."
        : blocked > 0
          ? "Nothing to import yet: add the missing remotes, then choose the file again."
          : already === plan.jobs.length
            ? "Nothing to import: every job in the file is already here."
            : "Nothing to import: no job in the file can be created here.",
    );
  }
  return { lines, canApply, applyLabel: `Import ${plural(create, "job", "jobs")}` };
}

/** "S3-compatible", "Google Drive", …; a type this version does not know as given. */
export function remoteTypeLabel(type: string): string {
  if (isFormType(type)) return FORM_TYPE_NAMES[type];
  if (isOAuthType(type)) return TYPE_NAMES[type];
  return type;
}

/** The form a remote named in a settings file is added with; null for a type neither form knows. */
export type ImportedForm = { kind: "form"; draft: Draft } | { kind: "connect"; draft: OAuthDraft };

/**
 * The remote form (S3, WebDAV, SFTP: draftFromImported) or the Connect form (Google Drive,
 * OneDrive, Dropbox, pCloud: oauthDraftFromImported) pre-filled from the file; null for any other type (the page
 * then says the remote must be added by hand).
 */
export function importedRemoteForm(type: string, name: string, config: Record<string, unknown> | null): ImportedForm | null {
  if (isOAuthType(type)) return { kind: "connect", draft: oauthDraftFromImported(type, name, config) };
  const draft = draftFromImported(type, name, config);
  return draft === null ? null : { kind: "form", draft };
}

/** Shown beside a missing remote that the file holds no settings for (exported with `config: null`). */
export const NO_CONFIG_NOTE =
  "The file holds no settings for this remote (they could not be read when it was exported): the form opens empty, fill it in by hand.";
/** Beside a missing connected remote: connecting leaves the app for the provider's sign-in. */
export const CONNECT_THEN_CHOOSE_AGAIN = "After connecting, choose the file again: signing in leaves this page.";
/** Beside a missing remote added with the remote form. */
export const ADD_THEN_CHOOSE_AGAIN = "After adding it, come back here and choose the file again.";
/** Beside a missing remote neither form can add. */
export const ADD_BY_HAND = "Add it by hand on the Remotes page, then choose the file again.";
/** Beside a remote that is here but differs: the import changes no remote. */
export const DIFFERS_NOTE = "The import does not change it: imported jobs use the remote as it is here.";

export interface RemoteRowView {
  status: string;
  tone: Tone;
  /** "Add this remote…" is offered. */
  canAdd: boolean;
  /** Notes shown under the status, in order. */
  notes: string[];
}

/**
 * One remote row of the plan. `hereType`: the type of the remote of that name here, when known.
 * What differs is said in words, never with a value: "another server or folder" for the form
 * types, "connected to another account or client" for the connected ones.
 */
export function remoteRowView(remote: ImportPlanRemote, hereType?: string): RemoteRowView {
  if (remote.status === "present") return { status: "Here", tone: "ok", canAdd: false, notes: [] };
  if (remote.status === "present_differs") {
    const what =
      hereType !== undefined && hereType !== remote.type
        ? `another type of remote (${remoteTypeLabel(hereType)})`
        : isOAuthType(remote.type)
          ? "connected to another account or client"
          : "another server or folder";
    return { status: `Here, but ${what}`, tone: "warn", canAdd: false, notes: [DIFFERS_NOTE] };
  }
  const form = importedRemoteForm(remote.type, remote.name, remote.config);
  const notes: string[] = [];
  if (form !== null && remote.config === null) notes.push(NO_CONFIG_NOTE);
  notes.push(form === null ? ADD_BY_HAND : form.kind === "connect" ? CONNECT_THEN_CHOOSE_AGAIN : ADD_THEN_CHOOSE_AGAIN);
  return { status: "Missing", tone: "warn", canAdd: form !== null, notes };
}

/** The status words of a remote row (remoteRowView). */
export const remoteStatusText = (remote: ImportPlanRemote, hereType?: string): string => remoteRowView(remote, hereType).status;

/** Server reasons are lowercase sentence fragments. */
const sentenceOf = (s: string) => (s === "" ? s : s.charAt(0).toUpperCase() + s.slice(1));

/** The status words of a job row, with the server's reason where it gave one. */
export function jobStatusText(job: ImportPlanJob): string {
  const why = (fallback: string) => job.reason ?? fallback;
  switch (job.status) {
    case "create":
      return "Will be created, switched off";
    case "already_there":
      return "Already here";
    case "name_taken":
      return `Not created: ${why("another job already has this name")}`;
    case "blocked_remote":
      return `Waiting: ${why("a remote it uses is not here")}`;
    case "invalid":
      return `Not valid: ${why("the job cannot be created")}`;
    default:
      return sentenceOf(String(job.status));
  }
}

export function jobTone(job: ImportPlanJob): Tone {
  switch (job.status) {
    case "create":
      return "info";
    case "already_there":
      return "ok";
    case "blocked_remote":
    case "name_taken":
      return "warn";
    default:
      return "danger";
  }
}

/** The first line of an apply's result. */
export function resultSummary(result: ImportResult): string {
  const n = result.created.length;
  if (n === 0) return "No job was created.";
  return `Created ${plural(n, "job", "jobs")}. ${IMPORTED_JOBS_NOTE}`;
}

/** Shown with the new plan after a 409 import_changed. */
export const IMPORT_CHANGED =
  "The settings here changed since the plan was made. Here is the new plan: review it and import again.";

/** After an apply that failed without an answer the page can trust (a 5xx, or no answer). */
export const APPLY_UNCERTAIN = "The import did not finish: some jobs may have been created. Plan again (Re-check) to see which.";

/**
 * What a failed apply means: `replan` for 409 import_changed (the page plans again and asks
 * again); a server error, a lost answer or an unreadable 2xx may have created some jobs.
 */
export function applyFailure(status: number, code: string, message: string): { text: string; replan: boolean } {
  if (status === 409 && code === "import_changed") return { text: IMPORT_CHANGED, replan: true };
  // No answer, a server error, or a 2xx whose body could not be read: the apply may have run.
  if (status === 0 || status >= 500 || code === "bad_response") return { text: APPLY_UNCERTAIN, replan: false };
  return { text: message, replan: false };
}

/* ------------------------------------------------------------------ history.state */

/** A remote named in a settings file, as the Settings page hands it to the Remotes page. */
export interface ImportedRemote {
  type: string;
  name: string;
  config: Record<string, unknown> | null;
}

const STATE_KEY = "importRemote";
const MAX_NAME = 100;
const MAX_CONFIG_KEYS = 64;
const MAX_VALUE = 4096;

/** The `history.state` that opens the Remotes page with this remote's form pre-filled. */
export function importNavigationState(remote: ImportedRemote): Record<string, unknown> {
  return { [STATE_KEY]: { type: remote.type, name: remote.name, config: remote.config } };
}

function scalarConfig(raw: unknown): Record<string, unknown> | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_CONFIG_KEYS) return undefined;
  for (const [k, v] of entries) {
    if (k === "__proto__") return undefined;
    const ok =
      v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && v.length <= MAX_VALUE);
    if (!ok) return undefined;
  }
  return Object.fromEntries(entries);
}

/**
 * The remote `history.state` carries (importNavigationState), checked; null when the state holds
 * none, is malformed, or names a type neither form can add.
 */
export function importedRemoteFromState(state: unknown): ImportedRemote | null {
  if (typeof state !== "object" || state === null || !Object.hasOwn(state, STATE_KEY)) return null;
  const raw = (state as Record<string, unknown>)[STATE_KEY];
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const { type, name } = r;
  if (typeof type !== "string" || typeof name !== "string" || name === "" || [...name].length > MAX_NAME) return null;
  const config = scalarConfig(r["config"]);
  if (config === undefined) return null;
  if (importedRemoteForm(type, name, config) === null) return null;
  return { type, name, config };
}

/** The Remotes page's top notice while a form is pre-filled from a settings file. */
export const IMPORT_FORM_NOTICE = "The form below is filled in from the settings file — check it and save.";
/**
 * The same notice for a Google Drive or OneDrive form. It stays neutral: the form itself asks for
 * a client secret, or says none is needed when it reuses an existing remote's app.
 */
export const IMPORT_CONNECT_NOTICE =
  "The form below is filled in from the settings file — check it, then connect.";

/** Added once a remote of a settings file was added or connected: the import itself was not kept. */
export const IMPORT_CHOOSE_AGAIN = "To import the file's jobs, open Settings and choose the settings file again.";

/* ------------------------------------------------------------------ the connect flag */

/**
 * Connecting a Google Drive or OneDrive remote from a settings file leaves the app for the
 * provider's sign-in; the provider's return lands on /remotes?connected=<id>. A sessionStorage flag
 * remembers only that such a connect was started, and when: a constant and a timestamp, never the
 * file, a name or a config. It is read once on the return: a success appends IMPORT_CHOOSE_AGAIN
 * and clears it; an error keeps it (the user may connect again); after an hour it is void.
 */
export const IMPORT_CONNECT_KEY = "storagerelay.import-connect";
const IMPORT_CONNECT_MARK = "settings-import-connect";
export const IMPORT_CONNECT_TTL_MS = 60 * 60 * 1000;

/** The part of Storage the flag uses; every access may throw (storage disabled or full). */
export interface FlagStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Records that a connect from a settings file was started now. Never throws. */
export function markImportConnect(store: FlagStore | null, now: number): void {
  try {
    store?.setItem(IMPORT_CONNECT_KEY, JSON.stringify({ m: IMPORT_CONNECT_MARK, at: now }));
  } catch {
    // No storage: the advice was shown before leaving.
  }
}

function flagFresh(raw: string | null, now: number): boolean {
  if (raw === null) return false;
  try {
    const v = JSON.parse(raw) as unknown;
    if (typeof v !== "object" || v === null) return false;
    const { m, at } = v as { m?: unknown; at?: unknown };
    return m === IMPORT_CONNECT_MARK && typeof at === "number" && Number.isFinite(at) && now >= at && now - at <= IMPORT_CONNECT_TTL_MS;
  } catch {
    return false;
  }
}

/**
 * Reads the flag on the provider's return. `connected`: true when a fresh flag was set (the
 * notice then adds IMPORT_CHOOSE_AGAIN), and the flag is cleared. `error`: false; a fresh flag is
 * kept for the next attempt, a stale or malformed one cleared. Never throws.
 */
export function takeImportConnect(store: FlagStore | null, outcome: "connected" | "error", now: number): boolean {
  if (store === null) return false;
  let fresh = false;
  try {
    fresh = flagFresh(store.getItem(IMPORT_CONNECT_KEY), now);
  } catch {
    return false;
  }
  if (outcome === "connected" || !fresh) {
    try {
      store.removeItem(IMPORT_CONNECT_KEY);
    } catch {
      // Expires on its own.
    }
  }
  return outcome === "connected" && fresh;
}

/* ------------------------------------------------------------------ about */

const MIB = 1024 * 1024;

/** "StorageRelay 0.1.0 · file format ECS1 v1 · 1 MiB chunks". */
export function aboutLine(s: { version: string; formatVersion: number; chunkSize: number }): string {
  const chunk = s.chunkSize % MIB === 0 ? `${s.chunkSize / MIB} MiB` : s.chunkSize % 1024 === 0 ? `${s.chunkSize / 1024} KiB` : `${s.chunkSize} B`;
  return `StorageRelay ${s.version} · file format ECS1 v${s.formatVersion} · ${chunk} chunks`;
}
