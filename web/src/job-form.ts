/**
 * The job editor's logic (pure; tested in test/web/job-form.test.ts): the draft the form edits,
 * the request it sends, client-side checks that mirror the server's, which server 400 belongs to
 * which input, and the change detection behind the editor's warnings. Also a new job's
 * destination folder, proposed from its name until the folder is edited, and the two warnings
 * beside that folder (the top of the remote; a folder another job writes to), which never block.
 */
import { MAX_REQUEST_PART_MIB } from "../../shared/request-limit.js";
import {
  unknownType,
  type Job,
  type JobInput,
  type JobKind,
  type JobSchedule,
  type PublicRemote,
  type RemoteType,
  type Run,
  type RunKind,
  type Transform,
} from "./api.js";
import { type CopyGap, copyGapLabel, formatCount, hasCopyGap, isTerminalStatus, type Tone } from "./progress.js";
import { cronToPreset, formatWhen, presetToCron, resolveZone, sameClock, sameZone, validatePreset, type SchedulePreset } from "./schedule.js";

export interface JobDraft {
  name: string;
  srcRemoteId: string;
  srcPath: string;
  dstRemoteId: string;
  dstPath: string;
  transform: Transform;
  kind: JobKind;
  encryptNames: boolean;
  /** "" means none. */
  includeGlob: string;
  excludeGlob: string;
  concurrency: 1 | 2 | 3;
  partSizeMib: number;
  strict: boolean;
  preset: SchedulePreset;
  /** The job's zone, as stored (possibly a legacy alias) or as the browser names it. */
  tz: string;
  enabled: boolean;
  /**
   * The expression the job was saved with. While the preset still means the same schedule it is
   * sent back unchanged, so `0 2 * * 1-5` is not rewritten as `0 2 * * 1,2,3,4,5`.
   */
  storedCron: string | null;
  /** Mirror deletions; only set through the editor's confirmation. */
  mirror: boolean;
  /** Text inputs: "0" keeps no versions; "" days means no age limit. */
  keepVersions: string;
  keepVersionDays: string;
  /**
   * The days input holds text it cannot read as a number ("1e", "--"): a number input then reports
   * "", which must not be saved as "no age limit".
   */
  keepVersionDaysUnreadable: boolean;
  /** "Email me when this job finishes"; editable while a run is active, like `enabled`. */
  notifyOnSuccess: boolean;
}

export type JobFieldErrors = Partial<Record<string, string>>;

/** Part sizes offered (MiB); a stored value outside the list is added to it. */
export const PART_SIZES = [16, 32, 64, 128, 256, 512, 1024] as const;

export function emptyJobDraft(tz: string): JobDraft {
  return {
    name: "",
    srcRemoteId: "",
    srcPath: "",
    dstRemoteId: "",
    dstPath: "",
    transform: "encrypt",
    kind: "backup",
    encryptNames: true,
    includeGlob: "",
    excludeGlob: "",
    concurrency: 2,
    partSizeMib: 256,
    strict: false,
    preset: { kind: "manual" },
    tz,
    enabled: true,
    storedCron: null,
    mirror: false,
    keepVersions: "0",
    keepVersionDays: "",
    keepVersionDaysUnreadable: false,
    notifyOnSuccess: false,
  };
}

/** A stored job as a draft; a job without a schedule keeps `fallbackTz` for when one is added. */
export function draftFromJob(job: Job, fallbackTz = "UTC"): JobDraft {
  return {
    name: job.name,
    srcRemoteId: job.srcRemoteId,
    srcPath: job.srcPath,
    dstRemoteId: job.dstRemoteId,
    dstPath: job.dstPath,
    transform: job.transform,
    kind: job.kind,
    encryptNames: job.encryptNames,
    includeGlob: job.includeGlob ?? "",
    excludeGlob: job.excludeGlob ?? "",
    concurrency: job.concurrency,
    partSizeMib: job.partSizeMib,
    strict: job.strict,
    preset: cronToPreset(job.schedule?.cron ?? null),
    tz: job.schedule?.tz ?? fallbackTz,
    enabled: job.enabled,
    storedCron: job.schedule?.cron ?? null,
    mirror: job.mirror,
    keepVersions: String(job.keepVersions),
    keepVersionDays: job.keepVersionDays === null ? "" : String(job.keepVersionDays),
    keepVersionDaysUnreadable: false,
    notifyOnSuccess: job.notifyOnSuccess,
  };
}

/** The schedule a draft saves: only a backup with a non-manual preset has one. */
export function draftSchedule(d: JobDraft): JobSchedule | null {
  if (d.kind !== "backup") return null;
  const cron = presetToCron(d.preset);
  if (cron === null) return null;
  const same = d.storedCron !== null && presetToCron(cronToPreset(d.storedCron)) === cron;
  return { cron: same && d.storedCron !== null ? d.storedCron : cron, tz: d.tz.trim() };
}

const globOrNull = (g: string) => (g.trim() === "" ? null : g.trim());

export function jobRequest(d: JobDraft): JobInput {
  return {
    name: d.name.trim(),
    srcRemoteId: d.srcRemoteId,
    srcPath: d.srcPath.trim(),
    dstRemoteId: d.dstRemoteId,
    dstPath: d.dstPath.trim(),
    transform: d.transform,
    kind: d.kind,
    encryptNames: d.encryptNames,
    includeGlob: globOrNull(d.includeGlob),
    excludeGlob: globOrNull(d.excludeGlob),
    concurrency: d.concurrency,
    partSizeMib: d.partSizeMib,
    strict: d.strict,
    schedule: draftSchedule(d),
    enabled: d.enabled,
    mirror: d.mirror,
    keepVersions: Number(d.keepVersions.trim()),
    keepVersionDays: d.keepVersionDays.trim() === "" ? null : Number(d.keepVersionDays.trim()),
    notifyOnSuccess: d.notifyOnSuccess,
  };
}

/**
 * The only edit allowed while a run is active (the run never reads these): the schedule, its
 * on/off switch and "Email me when this job finishes".
 */
export function scheduleRequest(d: JobDraft): Pick<JobInput, "schedule" | "enabled" | "notifyOnSuccess"> {
  return { schedule: draftSchedule(d), enabled: d.enabled, notifyOnSuccess: d.notifyOnSuccess };
}

/**
 * The PUT body for a saved job: the full edit, or the schedule-only one while a run is active,
 * always with `ifUpdatedAt`, the `updatedAt` the draft was loaded from. Without it the server
 * saves unconditionally, so a stale tab could switch mirror deletions back on.
 */
export function updateRequest(d: JobDraft, locked: boolean, ifUpdatedAt: number): Partial<JobInput> & { ifUpdatedAt: number } {
  return { ...(locked ? scheduleRequest(d) : jobRequest(d)), ifUpdatedAt };
}

/**
 * Destinations whose names may not be case-sensitive, with the article a sentence uses: the one
 * list behind the mirror rule below and the restore banner's case note (restore.ts). The server
 * decides by the destination's capability (caseSensitiveNames, failing closed for a type it does
 * not know); this list only mirrors it for today's types: S3, Google Drive and pCloud are
 * case-sensitive (pCloud measured: A.txt and a.txt are two files), OneDrive and Dropbox are not (alwaysFoldsCase), WebDAV and SFTP are not assumed to be (no probe yet; a
 * server on macOS or Windows folds case, one on Linux usually does not).
 */
export const CASE_INSENSITIVE_DESTINATIONS: Readonly<Partial<Record<RemoteType, string>>> = {
  webdav: "a WebDAV",
  sftp: "an SFTP",
  onedrive: "a OneDrive",
  dropbox: "a Dropbox",
};

/** Whether names that differ only in letter case may be one file on a destination of this type. */
export const mayFoldCase = (type: RemoteType | undefined): boolean =>
  type !== undefined && Object.hasOwn(CASE_INSENSITIVE_DESTINATIONS, type);

/**
 * Of CASE_INSENSITIVE_DESTINATIONS, the types whose names always fold case (OneDrive, Dropbox), not
 * merely may: a WebDAV or SFTP server folds case only on some systems (macOS, Windows).
 */
const ALWAYS_CASE_INSENSITIVE: ReadonlySet<RemoteType> = new Set<RemoteType>(["onedrive", "dropbox"]);

/** Whether a destination of this type always treats names that differ only in case as one (not merely "may"). */
export const alwaysFoldsCase = (type: RemoteType | undefined): boolean =>
  type !== undefined && mayFoldCase(type) && ALWAYS_CASE_INSENSITIVE.has(type);

/**
 * Why the server would refuse mirror deletions for this draft, or null. A WebDAV or SFTP server,
 * and OneDrive, may treat names that differ only in case as one file, so only lower-case
 * encrypted names are safe there (the server's `mirror_unsupported` rule). The editor's one
 * sentence for that rule: also what it shows for the server's 400 (mirrorUnsupportedText).
 */
export function mirrorBlockedReason(d: JobDraft, dstType: RemoteType | undefined): string | null {
  const where = dstType === undefined ? undefined : CASE_INSENSITIVE_DESTINATIONS[dstType];
  if (where === undefined || (d.transform === "encrypt" && d.encryptNames)) return null;
  return mirrorRule(where);
}

/** The mirror rule's one sentence, for "a WebDAV" (and the others) or, unnamed, "this" destination. */
const mirrorRule = (where: string | undefined) =>
  `On ${where ?? "this"} destination, mirror deletions need Encrypt with file and folder names encrypted: the server may treat A.txt and a.txt as one file.`;

/**
 * What the editor shows under the mirror switch for the server's 400 `mirror_unsupported`: the
 * sentence of mirrorBlockedReason (the message lives once, here), or, for a destination this list
 * does not know, the rule in general words. Never the server's own wording, so the switch never
 * carries the same rule twice.
 */
export function mirrorUnsupportedText(d: JobDraft, dstType: RemoteType | undefined): string {
  return mirrorBlockedReason(d, dstType) ?? mirrorRule(undefined);
}

/** Owner's decision 2 (Plan 3C): what Google Drive does with the files the app deletes. */
export const DRIVE_TRASH_NOTE = "Deleted and pruned files go to the Drive trash and count against your storage until it is emptied.";

/** What Dropbox does with the files the app deletes (Dropbox plan Task 8). */
export const DROPBOX_DELETED_NOTE =
  "Deleted and pruned files go to Dropbox's deleted files and can be restored there for as long as your plan keeps them.";

/** What pCloud does with the files the app deletes (pCloud plan Task 8): its ordinary delete, to the Trash. */
export const PCLOUD_DELETED_NOTE = "Deleted and pruned files go to pCloud's Trash and can be restored there for as long as your plan keeps them.";

/** The note the mirror confirmation and the "Previous versions" hint add for this destination, or null. */
export function deletionNote(dstType: RemoteType | undefined): string | null {
  if (dstType === undefined) return null;
  switch (dstType) {
    case "gdrive":
      return DRIVE_TRASH_NOTE;
    case "dropbox":
      return DROPBOX_DELETED_NOTE;
    case "pcloud":
      return PCLOUD_DELETED_NOTE;
    case "onedrive":
    case "s3":
    case "webdav":
    case "sftp":
      return null;
    default:
      return unknownType(dstType);
  }
}

/**
 * The hint under "Parallel transfers" (plan 2026-11-23 "transfer speed", R3 and R19): the setting
 * governs files over 4 MiB; a batch's first try copies smaller files up to 6 at once, the smaller
 * of the source's and the destination's width (Google Drive 3, OneDrive 4 as a destination;
 * SFTP 6 as a source and 4 as a destination; Dropbox 4 as a source and 1 as a destination; pCloud
 * 4 as a source and 6 as a destination, its `smallReads` and `smallWrites`; S3, WebDAV and
 * OneDrive as a source 6), never fewer than the setting (`smallWidthFor`: so to Dropbox the
 * setting itself), and 1 keeps every file one at a time. pCloud plan 10.4b (E2, 2026-12-17):
 * pCloud's writes are 6, so pCloud is one of the "fewer" as a source only (its reads are 4);
 * owner-approved wording 2026-12-17. Speed plan 2026-12-18, Task 5 (G3a): SFTP reads 6, so SFTP
 * is one of the "fewer" as a destination only (the owner's Q6 wording).
 */
export const CONCURRENCY_HINT =
  "This number applies to files over 4 MiB. Smaller files are copied up to 6 at a time; fewer when the source or the destination is Google Drive, when the source is Dropbox or pCloud, or when the destination is SFTP or OneDrive, but never fewer than this number. To Dropbox, smaller files follow this number. With 1, everything is copied one file at a time.";

/** Plan 2026-11-22, R12 and R15: what an S3-type destination does with a part size over the request cap. */
export const PART_SIZE_CAPPED_NOTE = `The app sends this destination parts of at most ${MAX_REQUEST_PART_MIB} MiB, because Cloudflare limits a request to 100 MiB.`;

/** Plan 2026-12-04: an SFTP destination set to "This server takes whole files only" sends every file in one write. */
export const WHOLE_FILES_PART_NOTE = "This destination takes whole files only: the part size is not used.";

/** The destination as partSizeNote reads it: its type, and for SFTP whether it takes whole files only. */
export interface PartSizeDst {
  type: RemoteType;
  wholeFiles?: boolean;
}

/** A remote of the list as partSizeNote's destination (`wholeFiles` from its config: stored only when true). */
export function partSizeDst(remote: Pick<PublicRemote, "type" | "config"> | undefined): PartSizeDst | undefined {
  if (remote === undefined) return undefined;
  return { type: remote.type, wholeFiles: remote.config?.["wholeFiles"] === true };
}

/**
 * The hint under the part-size select, or null: an S3-type destination (R2, B2 and the other S3
 * presets are all type "s3"), a Dropbox and a pCloud destination send at most MAX_REQUEST_PART_MIB per
 * request, whatever the job's part size (the default is 256 MiB). The job keeps the size it
 * stores; Google Drive and OneDrive cut their own smaller requests and SFTP sends none, so the
 * job's size applies to them in full; WebDAV has no parts. An SFTP destination that takes whole
 * files only uses no part size (WHOLE_FILES_PART_NOTE).
 */
export function partSizeNote(dst: PartSizeDst | undefined, partSizeMib: number): string | null {
  if (dst === undefined) return null;
  const type = dst.type;
  switch (type) {
    case "s3":
    case "dropbox":
    case "pcloud":
      return partSizeMib > MAX_REQUEST_PART_MIB ? PART_SIZE_CAPPED_NOTE : null;
    case "sftp":
      return dst.wholeFiles === true ? WHOLE_FILES_PART_NOTE : null;
    case "webdav":
    case "gdrive":
    case "onedrive":
      return null;
    default:
      return unknownType(type);
  }
}

/**
 * Whether the Jobs page offers "Run now and allow large deletions": the latest run of a mirror job
 * skipped its deletions because there were more than the safety limit, and says how many (the
 * count the approval is for).
 */
export function canApproveLargeDeletion(
  job: Pick<Job, "mirror">,
  latest: Pick<Run, "mirrorState" | "mirrorPending"> | undefined,
): boolean {
  return (
    job.mirror &&
    latest?.mirrorState === "skipped:too_many" &&
    typeof latest.mirrorPending === "number" &&
    latest.mirrorPending > 0
  );
}

/**
 * The "Run now and allow large deletions" request for `latest`, carrying the count its
 * confirmation shows (review I-3: the server approves only that exact count), or null when there
 * is no count to approve.
 */
export function largeDeletionApproval(
  latest: Pick<Run, "mirrorPending"> | undefined,
): { allowLargeDeletion: true; approvedCount: number } | null {
  const n = latest?.mirrorPending;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? { allowLargeDeletion: true, approvedCount: n } : null;
}

/** The large-deletion confirmation: what the approval allows, e.g. "Delete up to 1,234 files". */
export function approveDeletionLabel(count: number): string {
  return `Delete up to ${formatCount(count)} ${count === 1 ? "file" : "files"}`;
}

/** How the server stores a folder: no leading or trailing "/". */
const normPath = (p: string) => p.trim().replace(/^\/+|\/+$/g, "");

/* ------------------------------------------------------------ a new job's destination folder */

/** Characters no storage type takes in a name (Windows' set, which OneDrive shares), and control characters. */
const UNSAFE_IN_FOLDER_NAME = /[\p{Cc}/\\:*?"<>|]/gu;
/** Leading and trailing spaces and dots (Windows and OneDrive drop or refuse them). */
const FOLDER_NAME_EDGES = /^[ .]+|[ .]+$/g;
const FOLDER_NAME_MAX_CODE_POINTS = 100;
const FOLDER_NAME_MAX_BYTES = 200;

const utf8Length = (s: string) => new TextEncoder().encode(s).length;

/**
 * The folder a new job proposes for its name (Ruling R12); "" when nothing usable is left (the
 * placeholder then shows: the top of the remote). Each control character and each of
 * / \ : * ? " < > | becomes "-", runs of white space become one space, leading and trailing
 * spaces and dots go, then at most 100 code points and 200 UTF-8 bytes (whole code points only),
 * and trailing spaces and dots go again. One segment with no "/", never "." or "..": it always
 * passes pathError.
 */
export function folderFromJobName(name: string): string {
  const safe = name.replace(UNSAFE_IN_FOLDER_NAME, "-").replace(/\s+/gu, " ").replace(FOLDER_NAME_EDGES, "");
  const points = Array.from(safe).slice(0, FOLDER_NAME_MAX_CODE_POINTS);
  while (points.length > 0 && utf8Length(points.join("")) > FOLDER_NAME_MAX_BYTES) points.pop();
  // The edges were stripped before the cut, so "." and ".." cannot be left: only a trailing run can appear.
  return points.join("").replace(FOLDER_NAME_EDGES, "");
}

/**
 * One edit of a new job's form: while `following`, a changed name sets the destination folder
 * to folderFromJobName(name); a patch that carries `dstPath` (typed, cleared, or picked with
 * Browse) ends following for good (Ruling R13). Returns the patch to apply and the new flag.
 */
export function followJobName(patch: Partial<JobDraft>, following: boolean): { patch: Partial<JobDraft>; following: boolean } {
  if (!following || Object.hasOwn(patch, "dstPath")) return { patch, following: false };
  if (Object.hasOwn(patch, "name")) return { patch: { ...patch, dstPath: folderFromJobName(patch.name ?? "") }, following: true };
  return { patch, following: true };
}

/** Shown beside the destination folder when it is the top of the remote (owner's text, 2026-11-24). */
export const DST_ROOT_WARNING =
  "This backs up into the top of the remote, next to everything already there. A folder of its own keeps this backup separate and easier to browse and restore.";

/** DST_ROOT_WARNING when a destination remote is chosen and its folder is the top; else null. */
export function dstRootWarning(d: Pick<JobDraft, "dstRemoteId" | "dstPath">): string | null {
  return d.dstRemoteId !== "" && normPath(d.dstPath) === "" ? DST_ROOT_WARNING : null;
}

/**
 * The names of the other jobs (not `selfId`) that write to the draft's destination remote and
 * the same folder (Ruling R15), in the list's order; [] when no remote is chosen. Exact after
 * normalising; without regard to letter case where the destination may fold it (mayFoldCase). A
 * folder inside another job's folder does not count.
 */
export function jobsSharingDst(
  d: Pick<JobDraft, "dstRemoteId" | "dstPath">,
  jobs: readonly Pick<Job, "id" | "name" | "dstRemoteId" | "dstPath">[],
  selfId: string | undefined,
  dstType: RemoteType | undefined,
): string[] {
  if (d.dstRemoteId === "") return [];
  const fold = mayFoldCase(dstType);
  const key = (p: string) => (fold ? normPath(p).normalize("NFC").toLowerCase() : normPath(p));
  const mine = key(d.dstPath);
  return jobs.filter((j) => j.id !== selfId && j.dstRemoteId === d.dstRemoteId && key(j.dstPath) === mine).map((j) => j.name);
}

/**
 * The warning for jobsSharingDst's names, or null for none: one name, two, or the first two and
 * "and N more". Only job names, never a path.
 */
export function dstSharedWarning(names: readonly string[]): string | null {
  const advice = "Give each job its own folder.";
  const [a, b] = names;
  if (a === undefined) return null;
  if (b === undefined) return `Another job, ${a}, writes to this folder. ${advice}`;
  if (names.length === 2) return `Other jobs, ${a} and ${b}, write to this folder. ${advice}`;
  return `Other jobs, ${a}, ${b} and ${names.length - 2} more, write to this folder. ${advice}`;
}

/**
 * The fields whose change clears the job's index (so the next run copies everything again):
 * where and how files are written. Returned as words for the warning, in form order.
 */
export function definingChanges(job: Job, d: JobDraft): string[] {
  const out: string[] = [];
  if (d.srcRemoteId !== job.srcRemoteId) out.push("source remote");
  if (normPath(d.srcPath) !== job.srcPath) out.push("source folder");
  if (d.dstRemoteId !== job.dstRemoteId) out.push("destination remote");
  if (normPath(d.dstPath) !== job.dstPath) out.push("destination folder");
  if (d.transform !== job.transform) out.push("transform");
  if (d.encryptNames !== job.encryptNames) out.push("name encryption");
  return out;
}

/**
 * Whether what a locked job may still save (scheduleRequest) differs from the stored job: the
 * schedule (zones compared via Intl), the on/off switch or "Email me when this job finishes".
 */
export function scheduleChanged(job: Job, d: JobDraft): boolean {
  if (d.enabled !== job.enabled || d.notifyOnSuccess !== job.notifyOnSuccess) return true;
  const next = draftSchedule(d);
  const stored = job.kind === "backup" ? job.schedule : null;
  if (next === null || stored === null) return next !== stored;
  return next.cron !== stored.cron || !sameZone(next.tz, stored.tz);
}

/** Mirrors normalizeRelPath on the server; "" (the remote's root) is fine. */
function pathError(raw: string): string | undefined {
  if (/\p{Cc}/u.test(raw)) return "A folder must not contain control characters";
  const path = normPath(raw);
  if (path === "") return undefined;
  for (const seg of path.split("/")) {
    if (seg === "") return "A folder must not contain empty segments (//)";
    if (seg === "." || seg === "..") return "A folder must not contain . or .. segments";
  }
  return undefined;
}

const ANCHORED_GLOB = "Patterns are relative to the job's source folder — remove the leading / or ./";

function globError(raw: string): string | undefined {
  if (raw.trim() === "") return undefined;
  if (/\p{Cc}/u.test(raw)) return "Patterns must not contain control characters";
  const alternatives = raw.split(",").map((p) => p.trim());
  if (alternatives.some((p) => /^\.?\//.test(p))) return ANCHORED_GLOB;
  // Whole segments only, like the server: `a..b`, `.hidden` and `*.` stay valid.
  if (alternatives.some((p) => p.split("/").some((seg) => seg === "." || seg === ".."))) {
    return "Patterns must not contain . or .. segments";
  }
  return undefined;
}

const WHOLE_NUMBER = /^\d+$/;

/** A whole number from min to max, as typed (surrounding spaces allowed). */
function wholeIn(raw: string, min: number, max: number): boolean {
  const t = raw.trim();
  return WHOLE_NUMBER.test(t) && Number(t) >= min && Number(t) <= max;
}

/** Errors keyed by input name, in form order; empty when the draft can be sent. */
export function validateJobDraft(d: JobDraft): JobFieldErrors {
  const errs: JobFieldErrors = {};
  if (d.name.trim() === "") errs["name"] = "Give the job a name";
  if (d.srcRemoteId === "") errs["srcRemoteId"] = "Choose the remote to copy from";
  const src = pathError(d.srcPath);
  if (src !== undefined) errs["srcPath"] = src;
  if (d.dstRemoteId === "") errs["dstRemoteId"] = "Choose the remote to copy to";
  const dst = pathError(d.dstPath);
  if (dst !== undefined) errs["dstPath"] = dst;
  if (d.kind === "backup" && d.preset.kind !== "manual") {
    Object.assign(errs, validatePreset(d.preset));
    if (resolveZone(d.tz.trim()) === null) errs["tz"] = "Enter a time zone such as Europe/Berlin";
  }
  const inc = globError(d.includeGlob);
  if (inc !== undefined) errs["includeGlob"] = inc;
  const exc = globError(d.excludeGlob);
  if (exc !== undefined) errs["excludeGlob"] = exc;
  if (!wholeIn(d.keepVersions, 0, 100)) errs["keepVersions"] = "Enter a number from 0 to 100";
  // Checked even while versions are off: the server stores (and checks) the value regardless.
  if (d.keepVersionDaysUnreadable || (d.keepVersionDays.trim() !== "" && !wholeIn(d.keepVersionDays, 1, 3650))) {
    errs["keepVersionDays"] = "Enter a number of days from 1 to 3650, or leave it blank";
  }
  return errs;
}

/**
 * The draft keys whose edit clears the errors of other inputs: the days input's "could not read"
 * flag belongs to the days input (clearing "1e" changes only the flag, the value stays ""), and a
 * new frequency replaces the schedule inputs (not the zone).
 */
const ERRORS_CLEARED_BY: Partial<Record<keyof JobDraft, readonly string[]>> = {
  keepVersionDaysUnreadable: ["keepVersionDays"],
  preset: ["minute", "time", "days", "cron"],
};

/**
 * The errors left after an edit: each edited input's error goes (it is checked again at the next
 * save); the others stay. Pure, for the editor's `update`.
 */
export function errorsAfterEdit(errors: JobFieldErrors, patch: Partial<JobDraft>): JobFieldErrors {
  const next = { ...errors };
  for (const key of Object.keys(patch) as (keyof JobDraft)[]) {
    delete next[key];
    for (const field of ERRORS_CLEARED_BY[key] ?? []) delete next[field];
  }
  return next;
}

/** Message prefixes the server uses (capitalised by api.ts) and the input they belong to. */
const FIELD_PREFIXES: [RegExp, string][] = [
  [/^includeglob\b/i, "includeGlob"],
  [/^excludeglob\b/i, "excludeGlob"],
  [/^srcpath\b/i, "srcPath"],
  [/^dstpath\b/i, "dstPath"],
  [/^schedule\.cron\b/i, "cron"],
  [/^schedule\.tz\b/i, "tz"],
  [/^concurrency\b/i, "concurrency"],
  [/^partsizemib\b/i, "partSizeMib"],
  [/^srcremoteid\b|^source remote\b/i, "srcRemoteId"],
  [/^dstremoteid\b|^destination remote\b/i, "dstRemoteId"],
  [/^transform\b/i, "transform"],
  [/^kind\b|^schedule must be null/i, "kind"],
  [/^keepversions\b/i, "keepVersions"],
  [/^keepversiondays\b/i, "keepVersionDays"],
  [/^mirror\b/i, "mirror"],
];

/** The input a server 400 is about, or undefined for a form-level error. */
export function fieldOfJobError(code: string, message: string): string | undefined {
  if (code === "invalid_name" || code === "name_taken") return "name";
  if (code === "overlapping_paths") return "dstPath";
  if (code === "invalid_timezone") return "tz";
  if (code === "invalid_cron") return "cron";
  if (code === "mirror_unsupported") return "mirror";
  for (const [re, field] of FIELD_PREFIXES) if (re.test(message)) return field;
  return undefined;
}

/** The server's message without the field name it starts with ("SrcPath: path must…" → "Path must…"). */
export function messageForField(message: string): string {
  const stripped = message.replace(/^[A-Za-z.]+:\s*/, "");
  return stripped === message ? message : stripped.charAt(0).toUpperCase() + stripped.slice(1);
}

/** `GET /api/runs` as loadLatestRuns needs it (injected for tests). */
export type FetchRuns = (opts: { jobId?: string; limit: number; kind?: RunKind }) => Promise<Run[]>;

/**
 * The latest run of `kind` (transfer unless told otherwise) of each job: one call for the newest
 * `window` runs of that kind of every job, then one call per job missing from it, but only when
 * the window came back full (otherwise it already held every such run there is, and a missing job
 * has none). The Jobs page's last result, its large-deletion approval and its active run read the
 * transfer runs; its verify line reads the verify runs.
 */
export async function loadLatestRuns(
  jobIds: readonly string[],
  fetchRuns: FetchRuns,
  window: number,
  kind: RunKind = "transfer",
): Promise<Map<string, Run>> {
  const latestOf = kind === "verify" ? latestVerifyByJob : latestRunByJob;
  const runs = await fetchRuns({ limit: window, kind });
  const latest = latestOf(runs);
  if (runs.length < window) return latest;
  const missing = jobIds.filter((id) => !latest.has(id));
  const extra = await Promise.all(missing.map((jobId) => fetchRuns({ jobId, limit: 1, kind })));
  for (const list of extra) for (const [id, r] of latestOf(list)) latest.set(id, r);
  return latest;
}

/** The newest run of each job from a newest-first list, of one kind. */
function latestByJob(runs: readonly Run[], verify: boolean): Map<string, Run> {
  const out = new Map<string, Run>();
  for (const r of runs) if ((r.kind === "verify") === verify && !out.has(r.jobId)) out.set(r.jobId, r);
  return out;
}

/** The newest transfer run of each job, from a newest-first list: verify runs are ignored. */
export const latestRunByJob = (runs: readonly Run[]): Map<string, Run> => latestByJob(runs, false);

/** The newest verify run of each job, from a newest-first list: transfer runs are ignored. */
export const latestVerifyByJob = (runs: readonly Run[]): Map<string, Run> => latestByJob(runs, true);

/** The newest finished (terminal) run of `kind` of each job, from a newest-first list. */
export function latestFinishedByJob(runs: readonly Run[], kind: RunKind): Map<string, Run> {
  const verify = kind === "verify";
  const out = new Map<string, Run>();
  for (const r of runs) if ((r.kind === "verify") === verify && isTerminalStatus(r.status) && !out.has(r.jobId)) out.set(r.jobId, r);
  return out;
}

/** The newest finished (terminal) verify run of each job, from a newest-first list. */
export const latestFinishedVerifyByJob = (runs: readonly Run[]): Map<string, Run> => latestFinishedByJob(runs, "verify");

/**
 * The runs of one kind the Jobs page reads: each job's latest (its last result or verify line,
 * its large-deletion approval, its active run) and its latest FINISHED one (the "Needs attention"
 * tile: controller ruling, failures and damage found by the last finished run stay visible while
 * a new run of that kind is active; the finished transfer run's failed files also qualify the
 * verify line, see verifyResultLine). One call for the newest `window` runs of `kind`; when it came
 * back full, one call for the newest two of each job without a finished run in it (a job has at
 * most one active run, so the second of two is a finished one).
 */
export async function loadLatestAndFinishedRuns(
  jobIds: readonly string[],
  fetchRuns: FetchRuns,
  window: number,
  kind: RunKind,
): Promise<{ latest: Map<string, Run>; finished: Map<string, Run> }> {
  const latestOf = (list: readonly Run[]) => latestByJob(list, kind === "verify");
  const runs = await fetchRuns({ limit: window, kind });
  const latest = latestOf(runs);
  const finished = latestFinishedByJob(runs, kind);
  if (runs.length < window) return { latest, finished };
  const missing = jobIds.filter((id) => !finished.has(id));
  const extra = await Promise.all(missing.map((jobId) => fetchRuns({ jobId, limit: 2, kind })));
  for (const list of extra) {
    for (const [id, r] of latestOf(list)) if (!latest.has(id)) latest.set(id, r);
    for (const [id, r] of latestFinishedByJob(list, kind)) finished.set(id, r);
  }
  return { latest, finished };
}

/** loadLatestAndFinishedRuns for verify runs. */
export const loadVerifyRuns = (jobIds: readonly string[], fetchRuns: FetchRuns, window: number) =>
  loadLatestAndFinishedRuns(jobIds, fetchRuns, window, "verify");

/**
 * The Jobs page's line about the job's latest verify run: "Verified <when>: OK", ": N problems"
 * (damaged copies), ": N not verified" (copies that could not be checked, never called problems),
 * "Verify failed <when>", "Verify cancelled <when>", "Verifying now", or "Never verified".
 * `<when>` is on the clock of `tz`. `gap` is attentionOf(the job's latest finished transfer run,
 * undefined): while that run left failed files or failed, the "OK" line reads "Verified <when> ·
 * N failed files in last run" (or "· last run failed"; warn) instead, as the run's page does
 * (runStatusView); no other line reads it.
 */
export function verifyResultLine(run: Run | undefined, now: number, tz: string, gap?: CopyGap | null): { text: string; tone: Tone } {
  if (run === undefined) return { text: "Never verified", tone: "neutral" };
  if (!isTerminalStatus(run.status)) return { text: "Verifying now", tone: "info" };
  const when = formatWhen(run.endedAt ?? run.createdAt, now, tz);
  const problems = `${formatCount(run.filesFailed)} ${run.filesFailed === 1 ? "problem" : "problems"}`;
  // A verify that stopped early still names the damaged copies it found.
  if (run.status === "failed") return { text: `Verify failed ${when}${run.filesFailed > 0 ? `: ${problems}` : ""}`, tone: "danger" };
  if (run.status === "cancelled") {
    return run.filesFailed > 0
      ? { text: `Verify cancelled ${when}: ${problems}`, tone: "danger" }
      : { text: `Verify cancelled ${when}`, tone: "neutral" };
  }
  if (run.filesFailed > 0) return { text: `Verified ${when}: ${problems}`, tone: "danger" };
  if (run.filesSkipped > 0) return { text: `Verified ${when}: ${formatCount(run.filesSkipped)} not verified`, tone: "warn" };
  return hasCopyGap(gap) ? { text: `Verified ${when} · ${copyGapLabel(gap)}`, tone: "warn" } : { text: `Verified ${when}: OK`, tone: "ok" };
}

/**
 * Transfer runs the Run page asks for (newest first, one job) to find the run before a verify:
 * retention keeps KEEP_RUNS (shared/history-limits.ts) per job, so this holds every one there is.
 */
export const LAST_RUNS_WINDOW = 50;

/**
 * "The last run" of a verify, from a newest-first list of the job's runs: the newest finished
 * (terminal) transfer run created no later than the verify. Verify runs and active runs are
 * skipped, and so are runs created after the verify, so the answer stays the same when the report
 * is read after newer runs. The rule is by creation time because a job has one run slot (the
 * server's invariant, not checked here): a transfer run created before the verify had finished
 * before it started.
 */
export function transferBefore(runs: readonly Run[], verify: Pick<Run, "createdAt">): Run | undefined {
  return runs.find((r) => r.kind !== "verify" && isTerminalStatus(r.status) && r.createdAt <= verify.createdAt);
}

/**
 * The verify report's sentence about what the last run before it left uncopied; `when` is
 * formatWhen of that run's end. Failed files are named when there are any, else the failed run.
 * Call only when hasCopyGap(gap): an empty gap would read as a failed run.
 */
export function copyGapSentence(gap: CopyGap, when: string): string {
  const n = gap.failedFiles;
  if (n > 0) {
    return (
      `${formatCount(n)} ${n === 1 ? "file" : "files"} failed in the last run before this verify (${when}). ` +
      "A file that could not be copied has no backup to verify."
    );
  }
  return `The last run before this verify failed (${when}). Files it did not copy have no backup to verify.`;
}

/** The link after copyGapSentence, to that run's page. */
export const COPY_GAP_LINK = "See the run for why and what to do.";

/**
 * A verify run's "Failed in last run" figure (Run page): `text` is shown, `hidden` follows it for
 * screen readers only, and with `linkTo` both are a link (warn tone) to the last run's page.
 * "—" while the last run is not known or there is none in the history, "0" when it left no gap,
 * else its failed files or (with none) "Run failed".
 */
export interface LastRunFigure {
  label: string;
  text: string;
  hidden: string | null;
  linkTo: string | null;
}

export function lastRunFigure(lastRun: Pick<Run, "id"> | null | undefined, gap: CopyGap | null): LastRunFigure {
  const label = "Failed in last run";
  if (lastRun === undefined || lastRun === null) return { label, text: "—", hidden: null, linkTo: null };
  if (!hasCopyGap(gap)) return { label, text: "0", hidden: null, linkTo: null };
  const linkTo = `/runs/${encodeURIComponent(lastRun.id)}`;
  const n = gap.failedFiles;
  if (n > 0) {
    return { label, text: formatCount(n), hidden: ` ${n === 1 ? "failed file" : "failed files"} in the last run: see that run`, linkTo };
  }
  return { label, text: "Run failed", hidden: ": see that run", linkTo };
}

/**
 * What the Verify dialog says about the job's schedule (Plan 3D decision 21, src/scheduler.ts):
 * for a backup with an enabled schedule and an upcoming run, that run's time on the schedule's
 * clock (and on `zone`, the viewer's, when that clock differs, as the job card's "Next:" line
 * does), and what a verify does to it; null otherwise. The scheduler starts a backup that came
 * due during the verify at its first 5-minute check after the verify ends, and only when that
 * check is less than an hour after the backup's time; otherwise that occurrence is skipped.
 */
export function verifyScheduleNote(
  job: Pick<Job, "kind" | "schedule" | "enabled" | "nextRun">,
  now: number,
  zone: string = job.schedule?.tz ?? "UTC",
): string | null {
  if (job.kind !== "backup" || job.schedule === null || !job.enabled || job.nextRun === null) return null;
  const at = Date.parse(job.nextRun);
  if (!Number.isFinite(at)) return null;
  let when = formatWhen(at, now, job.schedule.tz);
  if (!sameClock(job.schedule.tz, zone)) when += ` (${formatWhen(at, now, zone)} your time)`;
  return `Next scheduled backup: ${when}. ${VERIFY_SCHEDULE_RULE}`;
}

/** How a verify meets a scheduled backup (src/scheduler.ts: the deferred-backup rule). */
export const VERIFY_SCHEDULE_RULE =
  "Scheduled backups wait while this runs: one that comes due during the verify starts at the next schedule check after it " +
  "ends, if that is less than an hour after its time; otherwise that one is skipped.";

/** One job's part of the Jobs page's "Needs attention" tile; null when the job needs none. */
export interface Attention {
  /** Failed files of the latest finished transfer run. */
  failedFiles: number;
  /** The latest finished transfer run failed. */
  failedRun: boolean;
  /** Damaged copies the latest finished verify run found (not-verified copies are not counted). */
  damagedCopies: number;
}

/**
 * Whether a job needs attention: its latest finished transfer run failed or has failed files, or
 * its latest finished verify run found damaged copies (`filesFailed` of a verify run). Copies a
 * verify could not check (`filesSkipped`) alone do not count. Runs still active do not count: the
 * page passes each job's latest FINISHED transfer and verify runs (loadLatestAndFinishedRuns), so
 * failures and damage stay shown while a new run is active. With a transfer run alone it is the
 * gap (CopyGap) that keeps a clean verify from reading as a complete backup: on the Jobs page's
 * verify line (verifyResultLine) and on a verify run's page and row (runStatusView, with the run
 * transferBefore finds).
 */
export function attentionOf(transfer: Run | undefined, verify: Run | undefined): Attention | null {
  const t = transfer !== undefined && isTerminalStatus(transfer.status) ? transfer : undefined;
  const v = verify !== undefined && verify.kind === "verify" && isTerminalStatus(verify.status) ? verify : undefined;
  const a: Attention = {
    failedFiles: t?.filesFailed ?? 0,
    failedRun: t?.status === "failed",
    damagedCopies: v?.filesFailed ?? 0,
  };
  return a.failedFiles > 0 || a.failedRun || a.damagedCopies > 0 ? a : null;
}

const plural = (n: number, one: string, many: string) => `${formatCount(n)} ${n === 1 ? one : many}`;

/** The tile's value: "All good", else the failed files (or failed runs) and the damaged copies. */
export function attentionValue(list: readonly Attention[]): string {
  const files = list.reduce((n, a) => n + a.failedFiles, 0);
  const runs = list.filter((a) => a.failedRun).length;
  const damaged = list.reduce((n, a) => n + a.damagedCopies, 0);
  const parts: string[] = [];
  if (files > 0) parts.push(plural(files, "failed file", "failed files"));
  else if (runs > 0) parts.push(plural(runs, "failed run", "failed runs"));
  if (damaged > 0) parts.push(plural(damaged, "damaged copy", "damaged copies"));
  return parts.length === 0 ? "All good" : parts.join(" · ");
}

export const TRANSFORM_LABELS: Record<Job["transform"], string> = {
  encrypt: "Encrypt",
  decrypt: "Decrypt",
  plain: "Plain copy",
};

export const KIND_LABELS: Record<Job["kind"], string> = { migrate: "Migrate once", backup: "Backup" };

/**
 * The Jobs page's sentence about the key, true for the jobs that exist: it names the key
 * ("… key <fingerprint>.") and claims encryption only for the jobs that encrypt. Plain-copy and
 * decrypt jobs write files in the clear, so with any of them the lead is "Encrypting jobs use
 * key" and the note counts them. `jobs` is null while the list is loading.
 */
export function keyLine(jobs: readonly Pick<Job, "transform">[] | null): { lead: string; note: string | null } {
  if (jobs === null || jobs.length === 0) return { lead: "Encrypting jobs use key", note: null };
  const clear = jobs.filter((j) => j.transform !== "encrypt").length;
  if (clear === 0) return { lead: jobs.length === 1 ? "This job encrypts with key" : "All jobs encrypt with key", note: null };
  return {
    lead: "Encrypting jobs use key",
    note: `${clear === jobs.length && clear > 1 ? "All" : clear} ${clear === 1 ? "job writes" : "jobs write"} unencrypted files (plain copy or decrypt).`,
  };
}

/** "Encrypt · names hidden", "Decrypt · names encrypted at source", "Plain copy". */
export function transformLabel(job: Pick<Job, "transform" | "encryptNames">): string {
  if (job.transform === "plain") return TRANSFORM_LABELS.plain;
  if (job.transform === "encrypt") return `Encrypt · ${job.encryptNames ? "names hidden" : "names visible"}`;
  return `Decrypt · ${job.encryptNames ? "names encrypted at source" : "names in clear at source"}`;
}
