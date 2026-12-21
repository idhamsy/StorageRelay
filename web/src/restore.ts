/**
 * "Restore…" from Browse (Plan 3D decision 9), pure; tested in test/web/restore.test.ts.
 *
 * A restore is an ordinary job, pre-filled and never saved on its own: it copies the browsed
 * folder (or one file of it, as an include glob of its stored name) from the backup to a NEW
 * folder, decrypting when the backup is encrypted. Migrate once, no schedule, mirror deletions
 * off, no previous versions. There is no in-place variant (controller ruling I2): the
 * destination is never the backup job's original source folder, nor a folder that overlaps the
 * restore's own source. The draft reaches the editor through `history.state`, never the URL,
 * with what the editor's banner needs: the backup job's name and source (to warn when the chosen
 * destination lies inside what that job backs up) and, from a bare remote, how Decrypt or Plain
 * copy was chosen.
 */
import type { Inspection, Job, RemoteType } from "./api.js";
import { alwaysFoldsCase, emptyJobDraft, mayFoldCase, type JobDraft } from "./job-form.js";
import { resolveZone } from "./schedule.js";

export interface RestoreSource {
  /** The remote browsed: the restore's source. */
  remoteId: string;
  /** The stored folder shown (or the file's folder): the restore's source folder. */
  folder: string;
  /**
   * One file below `folder` (its stored name, relative to `folder`), or absent for the whole
   * folder. A long encrypted name stored as nested piece folders holds "/": its whole group.
   */
  fileStoredName?: string;
  /** Names in this folder are encrypted under this key (some were decrypted). */
  namesEncrypted: boolean;
  /** The file (or the folder's files, as far as was looked) is encrypted under this key. */
  encrypted: boolean;
  /** The job whose backup is browsed, when Browse was opened from one. */
  job?: Pick<Job, "id" | "name" | "srcRemoteId" | "srcPath" | "transform" | "encryptNames">;
  /**
   * Without a job: how `encrypted` was found. "probed": one file's first bytes were read;
   * "unknown": no file could be looked at (`encrypted` is then false).
   */
  looked?: "probed" | "unknown";
}

/** The fields of a job a restore needs. */
export type RestoreJob = NonNullable<RestoreSource["job"]>;

/**
 * Builds the RestoreSource of what Browse shows. With a job, its transform decides and nothing
 * is probed. Without one, `probe` is the inspection of one file of the folder (or of the file
 * itself), or null when there was none to read: a file that starts like an encrypted file (it
 * opens, or it reports a problem other than `not_encrypted`) counts as encrypted.
 */
export function restoreSourceFor(
  base: { remoteId: string; folder: string; fileStoredName?: string; namesEncrypted: boolean },
  job: RestoreJob | null,
  probe: Pick<Inspection, "encrypted" | "problem"> | null,
): RestoreSource {
  const src: RestoreSource = {
    remoteId: base.remoteId,
    folder: base.folder,
    namesEncrypted: base.namesEncrypted,
    encrypted: false,
    ...(base.fileStoredName === undefined ? {} : { fileStoredName: base.fileStoredName }),
  };
  if (job !== null) {
    return {
      ...src,
      encrypted: job.transform === "encrypt",
      job: {
        id: job.id,
        name: job.name,
        srcRemoteId: job.srcRemoteId,
        srcPath: job.srcPath,
        transform: job.transform,
        encryptNames: job.encryptNames,
      },
    };
  }
  if (probe === null) return { ...src, looked: "unknown" };
  const startsEncrypted = probe.problem !== undefined && probe.problem !== "not_encrypted";
  return { ...src, encrypted: probe.encrypted || startsEncrypted, looked: "probed" };
}

/**
 * The source folder and the stored name of one file restored on its own (plan 2026-12-04 Ruling
 * 12): the entry's stored path less "/" + its stored name. For a long encrypted name stored as
 * nested piece folders the stored name is the whole group, and the folder listed may be one of its
 * pieces: the source folder is then the folder above the group, never the folder listed (a decrypt
 * job's source folder never ends in a piece). For any other entry it is the folder listed.
 * `listed` (the folder listed) is used only for a path that does not end in the stored name.
 */
export function fileRestoreBase(entry: { path: string; storedName: string }, listed: string): { folder: string; fileStoredName: string } {
  const { path, storedName } = entry;
  if (path === storedName) return { folder: "", fileStoredName: storedName };
  if (storedName !== "" && path.endsWith(`/${storedName}`)) {
    return { folder: path.slice(0, path.length - storedName.length - 1), fileStoredName: storedName };
  }
  return { folder: listed, fileStoredName: storedName };
}

/** The jobs API's longest include pattern (MAX_GLOB_LENGTH in src/api/jobs.ts). */
const MAX_GLOB_LENGTH = 1024;
/** The editor's longest job name (its input's maxLength). */
const MAX_JOB_NAME = 100;

/**
 * The stored name as an include glob, or null when the glob syntax or the jobs API cannot take it
 * literally: it contains `*`, `?` or `,`, starts or ends with a space, starts with `/` or `./`,
 * contains a control character (\p{Cc}), or is longer than 1024 characters (the API's glob limit).
 * Every other character is literal in a pattern (src/engine/glob.ts), "/" included: a pattern
 * matches a whole path relative to the restore's source folder. An ordinary stored name has no
 * "/", so the pattern matches exactly that file directly inside the source folder; a long
 * encrypted name stored as nested piece folders is its whole group ("0…/0…/1…", every segment
 * of the base32 alphabet behind its marker), so the pattern matches exactly that one path below
 * it. A group of more than 1024 characters (a name of 603 bytes or more) gives null: restore its
 * folder instead (Ruling 12).
 */
export function globForExactName(name: string): string | null {
  if (name === "" || name.length > MAX_GLOB_LENGTH) return null;
  if (/[*?,]/.test(name) || /\p{Cc}/u.test(name)) return null;
  if (name !== name.trim()) return null;
  if (name.startsWith("/") || name.startsWith("./")) return null;
  // "." and ".." are segments the API refuses; neither can be a file's name anyway.
  if (name === "." || name === "..") return null;
  return name;
}

/** The wall clock of `now` in `tz` (UTC for a zone this browser does not know). */
function wallClock(now: Date, tz: string): { y: string; mo: string; d: string; h: string; mi: string } {
  const zone = resolveZone(tz) ?? "UTC";
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return { y: parts["year"] ?? "", mo: parts["month"] ?? "", d: parts["day"] ?? "", h: parts["hour"] ?? "", mi: parts["minute"] ?? "" };
}

/** "20261111-0930": `now` on the clock of `tz` (UTC by default). */
export function restoreStamp(now: Date, tz = "UTC"): string {
  const c = wallClock(now, tz);
  return `${c.y}${c.mo}${c.d}-${c.h}${c.mi}`;
}

/** "<srcPath>-restored-20261111-0930", or "restored-20261111-0930" at the root. */
export function restoreFolderName(srcPath: string, now: Date, tz = "UTC"): string {
  const base = srcPath.replace(/^\/+|\/+$/g, "");
  const suffix = `restored-${restoreStamp(now, tz)}`;
  return base === "" ? suffix : `${base}-${suffix}`;
}

/**
 * How the jobs API stores a folder: no leading or trailing "/". White space is kept, as the server
 * keeps it (a stored folder may start or end with a space).
 */
const normPath = (p: string) => p.replace(/^\/+|\/+$/g, "");

/** `a` is `b` or inside it, or the other way round ("" is a remote's root), as the jobs API checks it. */
function overlaps(a: string, b: string): boolean {
  return a === b || a === "" || b === "" || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** Cut to `max` characters, by whole code points. */
function cut(text: string, max: number): string {
  const points = [...text];
  return points.length <= max ? text : points.slice(0, max).join("");
}

/** Why one file cannot be restored on its own, with what to do instead. */
export const INEXPRESSIBLE_NAME =
  "This file's name can't be used as a restore filter (it holds *, ?, a comma, a control character or spaces at either end, or is very long). Restore its folder instead, or download the file.";

/**
 * A JobDraft for a new restore job: decrypt (or plain), migrate, no schedule, mirror off,
 * keepVersions 0, a new folder.
 *
 * - From a job's backup: decrypt with the job's name setting when the job encrypts; a plain copy
 *   when it does not (a plain or decrypt job's destination holds plaintext). The destination is
 *   the job's source remote, folder `<job's source folder>-restored-<stamp>`; when the job backs
 *   up its remote's whole root, any folder there is inside what it backs up, so the remote is left
 *   for the user to choose (the folder stays `restored-<stamp>`). A decrypt job's source remote
 *   holds the encrypted backup it reads: a plain copy is never pre-filled there, so the remote is
 *   left for the user to choose too (controller ruling, Plan 3D final review A I-1), and the
 *   banner says why (RESTORE_DECRYPT_JOB_NOTE).
 * - From a remote: decrypt when the names or the file are encrypted (names decrypted only when
 *   they were), else a plain copy. The destination remote is left for the user to choose; the
 *   folder is a new `restored-<stamp>` one.
 * - Never a destination overlapping the restore's own source on the same remote (then the
 *   destination remote is left empty instead), never mirror. `<srcPath>-restored-<stamp>` is a
 *   sibling of the job's source folder, never that folder nor inside it.
 * - One file: its folder plus an include glob of its stored name; a name the glob cannot express
 *   is `{ blocked }` with the reason.
 */
export function restoreDraft(src: RestoreSource, now: Date, tz: string): JobDraft | { blocked: string } {
  let includeGlob = "";
  if (src.fileStoredName !== undefined) {
    const glob = globForExactName(src.fileStoredName);
    if (glob === null) return { blocked: INEXPRESSIBLE_NAME };
    includeGlob = glob;
  }

  const job = src.job;
  let transform: JobDraft["transform"];
  let encryptNames: boolean;
  if (job !== undefined) {
    transform = job.transform === "encrypt" ? "decrypt" : "plain";
    encryptNames = job.transform === "encrypt" && job.encryptNames;
  } else {
    transform = src.namesEncrypted || src.encrypted ? "decrypt" : "plain";
    encryptNames = transform === "decrypt" && src.namesEncrypted;
  }

  const srcPath = normPath(src.folder);
  const jobSrc = job === undefined ? "" : normPath(job.srcPath);
  // A job that backs up its remote's root: any folder there is inside what it backs up. A decrypt
  // job's source remote is the encrypted store: plain files are never pre-filled onto it.
  let dstRemoteId = job === undefined || jobSrc === "" || job.transform === "decrypt" ? "" : job.srcRemoteId;
  const dstPath = restoreFolderName(jobSrc, now, tz);
  // Never a folder overlapping the restore's source on the same remote: the user picks instead.
  if (dstRemoteId === src.remoteId && overlaps(dstPath, srcPath)) dstRemoteId = "";

  const stamp = restoreStamp(now, tz);
  const what = job !== undefined ? job.name : "files";
  const name = cut(`Restore ${what} ${stamp}`, MAX_JOB_NAME);

  return {
    ...emptyJobDraft(tz),
    name,
    srcRemoteId: src.remoteId,
    srcPath,
    dstRemoteId,
    dstPath,
    transform,
    kind: "migrate",
    encryptNames,
    includeGlob,
    excludeGlob: "",
    preset: { kind: "manual" },
    storedCron: null,
    mirror: false,
    keepVersions: "0",
    keepVersionDays: "",
    keepVersionDaysUnreadable: false,
  };
}

/**
 * The banner's extra line for a destination whose names may not be case-sensitive (the same list
 * of types as `mirrorBlockedReason` in job-form.ts, CASE_INSENSITIVE_DESTINATIONS), else null.
 * Definite where the type always folds case (alwaysFoldsCase); conditional where it only may (a
 * WebDAV or SFTP server: some fold case, some do not).
 */
export function restoreCaseNote(dstType: RemoteType | undefined): string | null {
  if (!mayFoldCase(dstType)) return null;
  if (alwaysFoldsCase(dstType)) return "Names that differ only in capital letters cannot both be restored here: the second one fails.";
  return "If this server treats capital and small letters as the same (some do), two names that differ only in capital letters become one file: only one of them is restored.";
}

/** The banner's fixed line: a restore never replaces what a chosen folder already holds by a newer or different file. */
export const RESTORE_NEW_FOLDER_NOTE =
  "Files are restored into a new folder. If you pick a folder that already has files, a file of the same size that is not older is kept as it is, not replaced.";

/**
 * The banner's line for a restore from a decrypt job's output: its files are plain, and its source
 * remote (the encrypted store) is not pre-filled as the destination.
 */
export const RESTORE_DECRYPT_JOB_NOTE =
  "This job decrypts: the files here are plain. Choose where to restore them; to put them back on encrypted storage, choose Encrypt.";

/** What the editor's banner needs besides the draft. */
export interface RestoreContext {
  /** The job whose backup is restored (job scope), to warn when the destination is inside its source. */
  backupJob: { name: string; srcRemoteId: string; srcPath: string } | null;
  /** A bare remote: how Decrypt or Plain copy was chosen. Null with a job (its transform decides). */
  guess: "probed" | "unknown" | null;
  /** The backup job decrypts (its output is plain): the banner shows RESTORE_DECRYPT_JOB_NOTE. */
  decryptJob: boolean;
}

export function restoreContextOf(src: RestoreSource): RestoreContext {
  if (src.job !== undefined) {
    return {
      backupJob: { name: src.job.name, srcRemoteId: src.job.srcRemoteId, srcPath: src.job.srcPath },
      guess: null,
      decryptJob: src.job.transform === "decrypt",
    };
  }
  return { backupJob: null, guess: src.looked ?? "unknown", decryptJob: false };
}

/**
 * The banner's line when the chosen destination is the backup job's source remote and the folder
 * is that job's source folder or inside it (its next run would back up the restored files), else
 * null. Recomputed from the draft as the user changes the remote or the folder. Paths compared
 * exactly, as the server does (decision 25), after the jobs API's trimming of "/".
 */
export function restoreInsideSourceNote(backupJob: RestoreContext["backupJob"], dstRemoteId: string, dstPath: string): string | null {
  if (backupJob === null || dstRemoteId === "" || dstRemoteId !== backupJob.srcRemoteId) return null;
  const src = normPath(backupJob.srcPath);
  // What the user typed is saved trimmed (jobRequest), so it is compared as it will be saved.
  const dst = normPath(dstPath.trim());
  if (src !== "" && dst !== src && !dst.startsWith(`${src}/`)) return null;
  return `This folder is inside the folder that job "${backupJob.name}" backs up, so its next run will back up the restored files too. Choose another remote or folder, or exclude it in that job first.`;
}

/** The banner's line for a restore from a bare remote: how Decrypt or Plain copy was chosen. */
export function restoreGuessNote(guess: RestoreContext["guess"]): string | null {
  if (guess === "probed") {
    return "Only one file was looked at to choose Decrypt or Plain copy: check “What should happen to the files?” before saving.";
  }
  if (guess === "unknown") {
    return "No file could be looked at to choose Decrypt or Plain copy: check “What should happen to the files?” before saving.";
  }
  return null;
}

/* ------------------------------------------------------------------ handing the draft to the editor */

const STATE_KEY = "restoreDraft";

/** What "Restore…" hands the editor: the draft and its banner's context. */
export interface RestorePrefill {
  draft: JobDraft;
  context: RestoreContext;
}

/**
 * `history.state` for the editor: only the fields a restore sets, and the context. The editor
 * rebuilds the rest (restorePrefillFromState), so a state from anywhere can never turn mirror
 * deletions on, add a schedule, or keep versions.
 */
export function restoreNavigationState(p: RestorePrefill): Record<string, unknown> {
  const d = p.draft;
  return {
    [STATE_KEY]: {
      name: d.name,
      srcRemoteId: d.srcRemoteId,
      srcPath: d.srcPath,
      dstRemoteId: d.dstRemoteId,
      dstPath: d.dstPath,
      transform: d.transform === "decrypt" ? "decrypt" : "plain",
      encryptNames: d.transform === "decrypt" && d.encryptNames,
      includeGlob: d.includeGlob,
      backupJob: p.context.backupJob === null ? null : { ...p.context.backupJob },
      guess: p.context.guess,
      decryptJob: p.context.decryptJob,
    },
  };
}

const MAX_FIELD = 4096;
const isText = (v: unknown, max = MAX_FIELD): v is string => typeof v === "string" && v.length <= max;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The backup job of a state: null, or `{ name, srcRemoteId, srcPath }` of checked text; undefined when malformed. */
function backupJobOf(raw: unknown): RestoreContext["backupJob"] | undefined {
  if (raw === null) return null;
  if (!isRecord(raw)) return undefined;
  const { name, srcRemoteId, srcPath } = raw;
  if (!isText(name, MAX_JOB_NAME) || !isText(srcRemoteId) || srcRemoteId === "" || !isText(srcPath)) return undefined;
  return { name, srcRemoteId, srcPath };
}

/**
 * The restore `history.state` carries (restoreNavigationState), checked, its draft rebuilt as a
 * restore: migrate, no schedule, mirror off, no versions. Null when the state holds none or is
 * malformed (then the editor starts empty).
 */
export function restorePrefillFromState(state: unknown, tz: string): RestorePrefill | null {
  if (!isRecord(state) || !Object.hasOwn(state, STATE_KEY)) return null;
  const r = state[STATE_KEY];
  if (!isRecord(r)) return null;
  const { name, srcRemoteId, srcPath, dstRemoteId, dstPath, transform, encryptNames, includeGlob, guess, decryptJob } = r;
  if (!isText(name, MAX_JOB_NAME) || !isText(srcRemoteId) || srcRemoteId === "" || !isText(srcPath) || !isText(dstRemoteId)) return null;
  if (!isText(dstPath) || !isText(includeGlob, MAX_GLOB_LENGTH)) return null;
  if ((transform !== "decrypt" && transform !== "plain") || typeof encryptNames !== "boolean") return null;
  const backupJob = backupJobOf(r["backupJob"]);
  if (backupJob === undefined) return null;
  if (guess !== null && guess !== "probed" && guess !== "unknown") return null;
  // A restore from a job is never a guess, and a guess never has a job.
  if ((backupJob === null) === (guess === null)) return null;
  // Only a job can be a decrypt job; its output is restored by a plain copy to a remote the user picks.
  if (typeof decryptJob !== "boolean") return null;
  if (decryptJob && (backupJob === null || transform !== "plain" || dstRemoteId !== "")) return null;
  const draft: JobDraft = {
    ...emptyJobDraft(tz),
    name,
    srcRemoteId,
    srcPath,
    dstRemoteId,
    dstPath,
    transform,
    kind: "migrate",
    encryptNames: transform === "decrypt" && encryptNames,
    includeGlob,
    excludeGlob: "",
    preset: { kind: "manual" },
    storedCron: null,
    mirror: false,
    keepVersions: "0",
    keepVersionDays: "",
    keepVersionDaysUnreadable: false,
  };
  return { draft, context: { backupJob, guess, decryptJob } };
}
