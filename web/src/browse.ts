/**
 * Browse's logic (pure; tested in test/web/browse.test.ts): the breadcrumb, how an entry and a
 * previous version are shown, what a download offers, the fixed line for a remote that cannot be
 * opened, and the folder kept in `history.state` (never in the URL).
 *
 * Names come from storage servers: they are returned as text for React to render (never HTML),
 * through `visibleName`, so a bidi control cannot make one name look like another.
 */
import {
  ApiFailure,
  type BrowseEntry,
  type BrowsePage,
  type DisplaySegment,
  type Inspection,
  type InspectionProblem,
  type UnsupportedEntry,
  type VersionReason,
  type VersionState,
  type VersionView,
} from "./api.js";
import { visibleName } from "./listing.js";
import { formatBytes } from "./progress.js";
import { resolveZone } from "./schedule.js";

/** The largest single download (the server's MAX_DOWNLOAD_BYTES): plaintext size of an encrypted file. */
export const MAX_DOWNLOAD_BYTES = 1024 ** 3;

/** One breadcrumb button: what it shows and the stored path it opens. */
export interface Crumb {
  label: string;
  path: string;
  decrypted: boolean;
}

/**
 * The breadcrumb of a folder: the root first ("Root" for a remote, the job's destination folder
 * as stored for a job), then one crumb per segment below it, labelled with its display name.
 * `segments` is the server's breadcrumb of the folder shown, from the remote's root. A segment's
 * `stored` may hold "/": a long encrypted name stored as nested piece folders is one segment whose
 * `stored` is its whole group, so a crumb opens the full stored path. The server never groups the
 * root's own segments, so the root's "/"-separated segments are the ones skipped.
 */
export function crumbs(root: string, segments: readonly DisplaySegment[]): Crumb[] {
  const skip = root === "" ? 0 : root.split("/").length;
  const out: Crumb[] = [{ label: root === "" ? "Root" : visibleName(root), path: root, decrypted: false }];
  for (let i = skip; i < segments.length; i++) {
    out.push({
      label: visibleName(segments[i]!.name),
      path: segments
        .slice(0, i + 1)
        .map((s) => s.stored)
        .join("/"),
      decrypted: segments[i]!.decrypted,
    });
  }
  return out;
}

/** How a listed entry is shown: its name, marks ("decrypted", "exported when downloaded", "previous versions") and size. */
export interface EntryLabel {
  name: string;
  marks: string[];
  size: string;
}

export function entryLabel(entry: Pick<BrowseEntry, "name" | "isDir" | "size" | "nameDecrypted" | "exported" | "reserved">): EntryLabel {
  const marks: string[] = [];
  if (entry.nameDecrypted) marks.push("decrypted");
  if (entry.exported) marks.push("exported when downloaded");
  if (entry.reserved) marks.push("previous versions");
  const size = entry.isDir ? "—" : entry.exported ? `about ${formatBytes(entry.size)}` : formatBytes(entry.size);
  return { name: visibleName(entry.name), marks, size };
}

/**
 * A previous-versions folder name (`.ecs-versions`, or a variant a case-folding server may give
 * it), as the server's isReservedVersionsName tells it: NFKC, lower case, trailing dots and
 * spaces stripped. Only used to withhold "Restore…" there, never to resolve a path.
 */
export const isVersionsFolderName = (name: string): boolean =>
  name.normalize("NFKC").toLowerCase().replace(/[. ]+$/, "") === ".ecs-versions";

/**
 * The folder shown is a previous-versions folder or inside one: no restore is offered there. A
 * long name's group (`stored` holding "/") is one segment and never a versions folder name.
 */
export const insideVersionsFolder = (segments: readonly Pick<DisplaySegment, "stored">[]): boolean =>
  segments.some((s) => isVersionsFolderName(s.stored));

/** Whether "Restore…" is offered for an entry of a folder (never for a versions folder or inside one). */
export const canRestoreEntry = (entry: Pick<BrowseEntry, "reserved">, segments: readonly Pick<DisplaySegment, "stored">[]): boolean =>
  !entry.reserved && !insideVersionsFolder(segments);

/**
 * The file whose first bytes tell a bare remote's restore whether to decrypt: the first listed
 * file that has bytes and is not an exported document. Null when there is none.
 */
export function probeCandidate<E extends Pick<BrowseEntry, "isDir" | "exported" | "size" | "reserved">>(entries: readonly E[]): E | null {
  return entries.find((e) => !e.isDir && !e.exported && !e.reserved && e.size > 0) ?? null;
}

/** A folder as Browse shows it: the pages listed so far, and the cursor of the next one. */
export interface FolderView {
  path: string;
  root: string;
  segments: DisplaySegment[];
  entries: BrowseEntry[];
  unsupported: UnsupportedEntry[];
  cursor: string | undefined;
}

/**
 * The folder shown once `page` of `path` is listed: the next page of the folder shown (`cursor`
 * given) is appended to it; any other page starts the folder over. A page may hold no entry and
 * still a cursor (it listed only piece folders of long names that held nothing to show): only a
 * page without a cursor ends the folder.
 */
export function withPage(prev: FolderView | null, path: string, cursor: string | undefined, page: BrowsePage): FolderView {
  const more = cursor !== undefined && prev !== null && prev.path === path;
  return {
    path,
    root: page.root,
    segments: page.segments,
    entries: more ? [...prev.entries, ...page.entries] : page.entries,
    unsupported: more ? [...prev.unsupported, ...(page.unsupported ?? [])] : (page.unsupported ?? []),
    cursor: page.cursor,
  };
}

/** "Load more" is offered while the server has a next page, whatever this page held. */
export const hasMorePages = (folder: Pick<FolderView, "cursor">): boolean => folder.cursor !== undefined;

/** "This folder is empty." only once the whole folder is listed and nothing in it is shown. */
export const folderIsEmpty = (folder: Pick<FolderView, "entries" | "unsupported" | "cursor">): boolean =>
  folder.entries.length === 0 && folder.unsupported.length === 0 && !hasMorePages(folder);

/** The key of a folder's own message among the row messages (a path never holds a control character). */
export const folderNoteKey = (path: string): string => `\u0000${path}`;

/** Whether a folder view holds decrypted names (the page header says so). */
export const showsDecryptedNames = (entries: readonly Pick<BrowseEntry, "nameDecrypted">[], segments: readonly DisplaySegment[]) =>
  entries.some((e) => e.nameDecrypted) || segments.some((s) => s.decrypted);

/**
 * A file in the backup of a job that encrypts, which is not an encrypted file of this app (the
 * server's `not_encrypted`): the job did not write it, or it was replaced at the storage.
 */
export const NOT_ENCRYPTED_LEAD = "Not encrypted by this app, although this job encrypts: it may have been replaced at the storage.";
/** The full warning for such a file, with what to do (controller ruling, Plan 3D final review A I-2). */
export const NOT_ENCRYPTED_TEXT = `${NOT_ENCRYPTED_LEAD} Download it as stored only if you trust it.`;
/** The same file over 1 GiB: no download serves it. */
export const NOT_ENCRYPTED_TOO_LARGE = `${NOT_ENCRYPTED_LEAD} It is larger than 1 GiB, so it cannot be downloaded here: copy it with your storage provider's own tools, only if you trust it.`;

const PROBLEM_TEXT: Record<Exclude<InspectionProblem, "not_encrypted">, string> = {
  wrong_key: "This file was encrypted with another key, so it cannot be decrypted here.",
  bad_header: "This file starts like an encrypted file, but its header does not open.",
  corrupt: "This encrypted file is damaged, so it cannot be decrypted.",
};

/** The 1 GiB sentence: a larger file is restored with a restore job. */
export const TOO_LARGE_FILE = "Larger than 1 GiB: restore it with a restore job (Restore…).";
/** The same for a previous version: the offline tool restores it. */
export const TOO_LARGE_VERSION =
  "Larger than 1 GiB: restore this version with the offline tool (storagerelay versions restore).";

/**
 * A file over 1 GiB that cannot be decrypted here, or asked for as stored: no download serves it
 * and a restore job would decrypt it, so only a copy made outside the app is left.
 */
export const TOO_LARGE_AS_STORED =
  "It is larger than 1 GiB, so it cannot be downloaded here even as stored: copy it with your storage provider's own tools, then use the offline tool (storagerelay) on that copy.";

/**
 * What a download of one inspected item offers (Plan 3D decision 5), from the server's verdict
 * (`downloadable`, `reason`): `allowed` with what the download will be, or why not. A file whose
 * inspection reports a problem is not decrypted, but can be downloaded as stored
 * (`offerAsStored`), unless its stored size is over 1 GiB too. `problem` names the sentence;
 * the server's message is never read. A file that is not encrypted although the job encrypts
 * (`not_encrypted`) is a warning with its own sentence, and `notEncrypted` (its stored bytes are
 * plain, not "still encrypted").
 */
export function downloadChoice(i: Inspection): { allowed: boolean; text: string; offerAsStored: boolean; notEncrypted?: true } {
  if (i.downloadable) {
    if (i.exported) {
      return { allowed: true, text: "The storage provider exports this document as it downloads; its size is an estimate.", offerAsStored: false };
    }
    if (i.encrypted) return { allowed: true, text: "Decrypted as it downloads.", offerAsStored: false };
    return { allowed: true, text: "Not encrypted by this app: downloaded as it is stored.", offerAsStored: false };
  }
  switch (i.reason) {
    case "is_folder":
      return { allowed: false, text: "A folder cannot be downloaded: restore it with Restore this folder…", offerAsStored: false };
    case "too_large":
      return { allowed: false, text: TOO_LARGE_FILE, offerAsStored: false };
    case "problem": {
      if (i.problem === "not_encrypted") {
        if (i.size > MAX_DOWNLOAD_BYTES) return { allowed: false, text: NOT_ENCRYPTED_TOO_LARGE, offerAsStored: false, notEncrypted: true };
        return { allowed: false, text: NOT_ENCRYPTED_TEXT, offerAsStored: true, notEncrypted: true };
      }
      const why = i.problem === undefined ? "This file cannot be decrypted here." : PROBLEM_TEXT[i.problem];
      if (i.size > MAX_DOWNLOAD_BYTES) return { allowed: false, text: `${why} ${TOO_LARGE_AS_STORED}`, offerAsStored: false };
      return { allowed: false, text: `${why} You can download it as stored, still encrypted.`, offerAsStored: true };
    }
    default:
      return { allowed: false, text: "This file cannot be downloaded here.", offerAsStored: false };
  }
}

/**
 * The fixed line for a remote that cannot be opened, instead of a table or in a row's message
 * (the page adds a link to the Remotes page), or null for any other error code.
 */
export function remoteProblem(code: string): string | null {
  switch (code) {
    case "remote_auth_failed":
      return "This remote refused its sign-in or credentials. Reconnect this remote on the Remotes page.";
    case "remote_credentials_unreadable":
      return "The saved credentials of this remote cannot be read (the app secret may have changed). Enter them again on the Remotes page.";
    case "host_key_changed":
      return "This SFTP server's host key changed since it was saved, so the app does not connect. Check the key on the Remotes page.";
    case "host_not_allowed":
      return "This remote's host is not one the app may connect to: it must be public (private, loopback, link-local and local addresses and names are refused, and for SFTP also Cloudflare addresses). Enter a public host for it on the Remotes page.";
    default:
      return null;
  }
}

const STATE_TEXT: Record<VersionState, string> = {
  present: "Stored",
  unrecorded: "Stored (not in the job's records)",
  missing: "Missing from storage",
  duplicate: "Two stored copies share this name: none can be picked",
  unchecked: "Not checked",
};

const REASON_TEXT: Record<VersionReason, string> = {
  replaced: "Replaced by a newer copy",
  deleted: "File deleted at the source",
};

export const versionReasonText = (reason: VersionReason | null): string => (reason === null ? "" : REASON_TEXT[reason]);

/**
 * A row of the all-versions list as text: the visible display names joined with " › ", not "/",
 * since a display name can hold "/" (a Google Drive name such as 2023/24 stays one name).
 */
export function versionPathText(segments: readonly Pick<DisplaySegment, "name">[]): string {
  return segments.map((s) => visibleName(s.name)).join(" › ");
}

/** The line under a cut-short versions list (`incomplete`): never "missing" for what was not checked. */
export const VERSIONS_INCOMPLETE =
  "The list of stored versions was cut short; the versions marked “Not checked” could not be checked.";

/** The versions panel's fixed sentence (owner's decision: a version is restored by download only). */
export const VERSIONS_HOW_TO_RESTORE =
  "A version is restored by downloading it. For many versions or large ones use the offline tool: storagerelay versions restore.";

/** The wall-clock time of a version, with the year: "11 Nov 2026 09:30:05" (UTC for an unknown zone). */
export function formatVersionTime(at: number, tz: string): string {
  const when = new Date(at);
  if (!Number.isFinite(when.getTime())) return "—";
  const resolved = resolveZone(tz);
  const zone = resolved ?? "UTC";
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(when)
      .map((p) => [p.type, p.value]),
  );
  const text = `${parts["day"]} ${parts["month"]} ${parts["year"]} ${parts["hour"]}:${parts["minute"]}:${parts["second"]}`;
  return resolved === null ? `${text} UTC` : text;
}

export interface VersionRowView {
  key: string;
  at: number;
  time: string;
  size: string;
  state: string;
  reason: string;
  /** Present, unrecorded and unchecked versions can be downloaded (an unchecked one may be gone: the download then says so). */
  download: boolean;
}

/**
 * The rows of a file's versions panel, in the server's order (newest first). A download is
 * offered for what is or may be stored (present, unrecorded, unchecked), never for a missing or
 * an ambiguous (duplicate) one. Times are shown with the year, on the clock of `tz`.
 */
export function versionRows(views: readonly VersionView[], tz = "UTC"): VersionRowView[] {
  return views.map((v, i) => ({
    key: `${i}:${v.stamp}:${v.state}`,
    at: v.at,
    time: formatVersionTime(v.at, tz),
    size: v.state === "duplicate" ? "—" : formatBytes(v.size),
    state: STATE_TEXT[v.state],
    reason: versionReasonText(v.reason),
    download: v.state === "present" || v.state === "unrecorded" || v.state === "unchecked",
  }));
}

/** The longest folder path kept in `history.state` (the API's path limit). */
const MAX_STATE_PATH = 4096;

/**
 * Whether `state` is exactly what Browse writes to `history.state`: a plain object whose only
 * key is `path`, a string of at most 4096 characters without control characters. Anything else
 * (another page's state, a crafted one) is ignored.
 */
export function isSafeHistoryState(state: unknown): state is { path: string } {
  if (typeof state !== "object" || state === null || Array.isArray(state)) return false;
  const proto = Object.getPrototypeOf(state) as unknown;
  if (proto !== Object.prototype && proto !== null) return false;
  const keys = Object.keys(state);
  if (keys.length !== 1 || keys[0] !== "path") return false;
  const path = (state as { path: unknown }).path;
  return typeof path === "string" && path.length <= MAX_STATE_PATH && !/\p{Cc}/u.test(path);
}

/** The folder a reload within the session returns to, or null (start at the root). */
export function browseState(state: unknown): string | null {
  return isSafeHistoryState(state) ? state.path : null;
}

/** `path` is `root` or inside it ("" is a remote's root): a folder the scope may open. */
export const insideRoot = (root: string, path: string): boolean => root === "" || path === root || path.startsWith(`${root}/`);

/* ------------------------------------------------------------------ messages of a failed download */

/**
 * What a versions list that could not be loaded says (a file's versions panel, or the job's
 * all-versions list), by code: a remote that cannot be opened (with the Remotes link), a job that
 * is gone, a file the job could not have written; else the server's message.
 */
export function versionsListFailure(err: unknown, what: "file" | "job"): RowNote {
  if (err instanceof ApiFailure) {
    const problem = remoteProblem(err.code);
    if (problem !== null) return { text: problem, tone: "warn", remotesLink: true };
    if (err.code === "not_found") return { text: "This job no longer exists (it may have been deleted): go back to Browse.", tone: "warn" };
    if (err.code === "invalid_path" && what === "file") {
      return { text: "This file is not one the job wrote, so it has no previous versions here.", tone: "warn" };
    }
    return { text: err.message, tone: "error" };
  }
  return { text: "Something went wrong — reload the page", tone: "error" };
}

/** A row's message: next to its row, announced once by the page. */
export interface RowNote {
  text: string;
  tone: "info" | "warn" | "error";
  /** Offer "Download as stored" (the file does not open under this key, or is not encrypted at all). */
  asStored?: boolean;
  /** The stored bytes are not encrypted (`not_encrypted`): a download as stored is not called "still encrypted". */
  notEncrypted?: boolean;
  /** Over 1 GiB: the sentence replaces the Download button. */
  tooLarge?: boolean;
  /** A remote that cannot be opened: the message links to the Remotes page. */
  remotesLink?: boolean;
}

/**
 * What a refused ticket request says, decided by the error code only (the server's message is
 * shown only for a code this list does not know). `what`: a file of the folder, a version from a
 * file's versions panel, or a row of the job's all-versions list (whose file may lie in a former
 * destination folder of the job). `asStored`: the request was for the stored bytes.
 */
export function downloadFailure(err: unknown, what: "file" | "version" | "jobVersion", asStored = false): RowNote {
  const version = what !== "file";
  if (err instanceof ApiFailure) {
    const problem = remoteProblem(err.code);
    if (problem !== null) return { text: problem, tone: "warn", remotesLink: true };
    switch (err.code) {
      case "not_found":
        return { text: version ? "This version is no longer stored." : "This file is no longer there: reload the folder.", tone: "warn" };
      case "too_large":
        if (asStored) return { text: TOO_LARGE_AS_STORED, tone: "warn", tooLarge: true };
        return { text: version ? TOO_LARGE_VERSION : TOO_LARGE_FILE, tone: "warn", tooLarge: true };
      case "not_decryptable":
        // The code alone does not say which problem it was (another key, damaged, or a file that is
        // not encrypted although the job encrypts), so the sentence covers each, and never says
        // "still encrypted".
        return {
          text: `${version ? "This version" : "This file"} cannot be decrypted here: it does not open with this deployment's key, or it is not encrypted by this app. Download it as stored only if you trust it.`,
          tone: "warn",
          asStored: true,
        };
      case "is_folder":
        return { text: "This is a folder: restore it with Restore this folder…", tone: "warn" };
      case "changed":
        return { text: "The file changed while the download started: start it again.", tone: "warn" };
      case "invalid_path":
        if (what === "jobVersion") {
          return {
            text: "This version was kept under a former destination folder of the job, so it cannot be downloaded from here: use the offline tool (storagerelay versions restore).",
            tone: "warn",
          };
        }
        if (what === "version") return { text: "This file is not one the job wrote, so it has no previous versions here.", tone: "warn" };
        break;
    }
    return { text: err.message, tone: "error" };
  }
  return { text: "Something went wrong — reload the page", tone: "error" };
}
