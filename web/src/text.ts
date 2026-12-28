/**
 * Fixed texts the Run and Jobs pages show, the one-user line of the Setup and Settings pages, the
 * Remotes page's note on a remote of an unknown type and the heading of a settings export's notes
 * (pure; tested in test/web/text.test.ts). Server messages are lowercase sentence fragments;
 * every text here is rendered by React as text, never as HTML, and no path or email address is
 * part of any of them, except the visitor's own address in `signedInLine`.
 *
 * A verify run's findings arrive as run items whose `error` is the fixed sentence of the
 * finding's code and whose `status` says what kind of finding it is (failed = damaged, skipped =
 * not verified). The sentences and the not-verified codes come from shared/verify-findings.ts,
 * the list the Worker uses too; the page shows only those sentences, any other text gets a
 * generic one.
 */
import { KEEP_RUNS } from "../../shared/history-limits.js";
import { FINDING_TEXT, NOT_VERIFIED_CODES } from "../../shared/verify-findings.js";
import type { Identity, Job, Run, RunItem } from "./api.js";

/**
 * Under the name of a stored remote whose type this build does not know (Remotes page;
 * owner-approved 2026-12-18).
 */
export const UNKNOWN_TYPE_NOTE =
  "This app does not know this remote's type, so it cannot read, test or use the remote. Its saved settings are kept as they are. Deploy a release that includes this type to use it, or delete it here.";

/** Above the notes of a saved settings export, the file's `warnings` (Settings page; owner-approved 2026-12-18). */
export const EXPORT_NOTES_HEADING = "The settings file was saved with these notes:";

/** Capitalises a server fragment shown on its own; only the first letter, and never an empty string. */
export const sentence = (s: string): string => (s === "" ? s : s.charAt(0).toUpperCase() + s.slice(1));

/** Shown for a finding whose text is not one of the fixed sentences. */
export const FINDING_GENERIC_DAMAGED = "A problem was found";
export const FINDING_GENERIC_NOT_VERIFIED = "Not verified";

const KNOWN_FINDINGS: ReadonlySet<string> = new Set(Object.values(FINDING_TEXT));
const NOT_VERIFIED_TEXTS: ReadonlySet<string> = new Set(NOT_VERIFIED_CODES.map((c) => FINDING_TEXT[c]));

export type FindingKind = "damaged" | "not_verified";

type FindingLike = Pick<RunItem, "status" | "error">;

/**
 * Whether a finding is damage or "not verified". Only a failed item is damage, and never one
 * whose fixed sentence belongs to a not-verified code: a "not verified" finding is never
 * presented as damage, whatever status it arrives with.
 */
export function findingKind(item: FindingLike): FindingKind {
  if (item.status !== "failed") return "not_verified";
  return item.error !== null && NOT_VERIFIED_TEXTS.has(item.error) ? "not_verified" : "damaged";
}

/** The finding's fixed sentence, capitalised; a generic one for any other text. */
export function findingText(item: FindingLike): string {
  if (item.error !== null && KNOWN_FINDINGS.has(item.error)) return sentence(item.error);
  return findingKind(item) === "damaged" ? FINDING_GENERIC_DAMAGED : FINDING_GENERIC_NOT_VERIFIED;
}

/** Under a verify report: what "verified" means, and where the files a run could not copy are. */
export const VERIFY_EXPLAINER =
  "Verified means every byte of an encrypted copy was authenticated (full) or its header and size were checked (quick). " +
  "A copy stored unencrypted is checked for presence, size and, in full mode, readability only. " +
  "Verify checks what this job has copied: files a run could not copy (failed items, documents the provider could not export) are listed on that run.";

/** Shown on a verify run's page when it found damaged copies. */
export const VERIFY_REPAIR_NOTE =
  "The next run of this job copies again, from the source, each current copy listed here as missing or damaged. " +
  "It does not replace a folder that is in a file's place, an item that is not a stored copy, or a previous version: clear those at the storage. " +
  "Then run Verify again: Needs attention clears when a verify finds no damaged copy.";

/** The two depths, as the Verify dialog and the report name them. */
export const VERIFY_MODES = {
  quick: {
    label: "Quick",
    hint: "Checks that every stored copy is there with the size recorded and, when encrypted, that its header opens under this key.",
  },
  full: {
    label: "Full",
    hint: "Also reads every byte: each encrypted copy is authenticated, a copy stored unencrypted is read to its end. Reads the whole backup.",
  },
} as const;

/** A deletion item of a transfer run: "Deleted", or its fixed `not deleted: …` text. */
export function deletionText(item: FindingLike): string {
  if (item.status === "done") return "Deleted";
  if (item.error !== null && item.error !== "") return sentence(item.error);
  return item.status === "failed" ? "Not deleted: the deletion failed" : "Not deleted";
}

/**
 * A copy run's figures (Gate A of the Dropbox plan). The files figure counts the files processed
 * (copied, skipped or failed) of the total, so "10 / 10" with 4 failed is true; Copied (the run's
 * `filesDone`: files written this run), Skipped and Failed beside it say what became of them.
 */
export const TRANSFER_FIGURES = {
  files: "Files processed",
  copied: "Copied",
  skipped: "Skipped (unchanged)",
  failed: "Failed",
} as const;

/**
 * The heading of a copy run's Deletions card: the job's destination remote by name, so mirror
 * deletions are never read as source files deleted. Without a name (not loaded, or the remote is
 * gone): "the destination". A remote's name is the user's own label, shown as text.
 */
export function deletionsHeading(destinationName: string | null): string {
  return destinationName === null || destinationName === ""
    ? "Deletions at the destination"
    : `Deletions at ${destinationName} (the destination)`;
}

/** Under the Deletions heading: what mirror deletions remove, and that the source is never changed. */
export const DELETIONS_NOTE =
  "Mirror deletions remove copies at the destination whose source file is gone. They never change the source. A skipped deletion left the copy in place; the reason is given for each file.";

/**
 * Under a copy run's figures when its file list was shortened (Run.itemsTrimmed). Unchanged files
 * are never listed, on any run (plan 2026-12-02 "fewer D1 writes", owner's answer Q4a): the scan
 * counts them without storing an item.
 */
export const ITEMS_TRIMMED_NOTE =
  "This is an older run, so its file list is shortened: files the run did not reach are not listed for older runs. Unchanged files are counted, never listed. The figures above still count every file.";

/**
 * A copy run's cancel texts (Run page). A file sent in parts that the cancel stopped half way
 * counts nothing (its parts are dropped, Data shows none of it) and is sent again from its start
 * by the next run (Gate B, FINDING 7: the page said only that copied files stay).
 */
export const PARTLY_SENT_RESTARTS = "A file that was only partly sent is not counted and starts again from the beginning in the next run.";
export const RUN_CANCELLED_NOTE = `The run was cancelled. Files already copied stay at the destination; the next run carries on from there. ${PARTLY_SENT_RESTARTS}`;
export const RUN_STOP_QUESTION = `Stop this run? Files already copied stay at the destination; the next run carries on from there. ${PARTLY_SENT_RESTARTS}`;
export const RUN_STOPPING_NOTE = "Stopping — the run ends after the files in progress.";

/** A verify run's cancel texts (Run page). */
export const VERIFY_CANCELLED_NOTE =
  "The verify was cancelled. Nothing at the destination was changed; the problems found so far stay listed.";
export const VERIFY_STOPPING_NOTE = "Stopping — the verify ends after the objects being checked.";

/**
 * The Run page's cancel note, or null for none. A cancelling run says it is stopping and a
 * cancelled run what that left, on every page of the run, also after a reload or from another
 * tab (Gate B of the Dropbox plan, FINDING 9: the cancelled note showed only in the tab that sent
 * the cancel). "Ended before the cancel took effect" only right after a cancel sent from this
 * page (`requestedHere`), for a run that has ended otherwise; `endedLabel` is its status label.
 */
export function cancelNote(run: Pick<Run, "status" | "kind">, requestedHere: boolean, endedLabel: string, active: boolean): string | null {
  const verify = run.kind === "verify";
  if (run.status === "cancelling") return verify ? VERIFY_STOPPING_NOTE : RUN_STOPPING_NOTE;
  if (run.status === "cancelled") return verify ? VERIFY_CANCELLED_NOTE : RUN_CANCELLED_NOTE;
  if (requestedHere && !active) return `The run ended before the cancel took effect (${endedLabel.toLowerCase()}).`;
  return null;
}

/**
 * The destination folder of a run that restored files under their decrypted names, or null: a run
 * of a decrypt job with encrypted names. A run does not record its job's settings, so only when
 * the job was not edited after the run began (an edit may have changed the transform or the
 * folder), as for the Deletions heading. Gate B of the Dropbox plan, FINDING 12.
 */
export function decryptedRoot(
  run: Pick<Run, "createdAt">,
  job: Pick<Job, "transform" | "encryptNames" | "updatedAt" | "dstPath"> | null,
): string | null {
  if (job === null || job.transform !== "decrypt" || !job.encryptNames || job.updatedAt > run.createdAt) return null;
  return job.dstPath;
}

/**
 * The names a failed file is listed under. In a run that restored under decrypted names (`root`,
 * decryptedRoot), the name it was being restored under (its destination path, which the plan
 * records once the name is decrypted, below `root`) and its stored, encrypted name second. Else,
 * or without such a destination path, the stored name alone. For display only, never a path to
 * act on.
 */
export function itemNames(item: Pick<RunItem, "path" | "dstPath">, root: string | null): { name: string; stored: string | null } {
  const alone = { name: item.path, stored: null };
  if (root === null || item.dstPath === null) return alone;
  const rel = root === "" ? item.dstPath : item.dstPath.startsWith(`${root}/`) ? item.dstPath.slice(root.length + 1) : "";
  return rel === "" || rel === item.path ? alone : { name: rel, stored: item.path };
}

/** Why a run may be gone, for "Run not found". */
export const RUN_GONE_REASON = `it may have been deleted with its job, or removed from the history (each job keeps its ${KEEP_RUNS} most recent copy runs and its ${KEEP_RUNS} most recent verify runs)`;

/**
 * Setup step 1 and Settings → Access: the app has one user. `throughAccess` is false in the
 * local development bypass, where nobody is signed in. Never an address.
 */
export function oneUserLine(allowedEmailSet: boolean, throughAccess: boolean): string {
  if (!allowedEmailSet) {
    return "ALLOWED_EMAILS is not set or not valid: the deployed app shows “Setup required” to everyone until it holds exactly one address.";
  }
  return throughAccess
    ? "This app has one user: you. Only the address in ALLOWED_EMAILS gets in, and everything here (remotes, jobs, backups) belongs to this deployment, not to a person."
    : "This app has one user: only the address in ALLOWED_EMAILS gets into the deployed app.";
}

/** Setup step 1's title, by how the visitor got in; the bare name when that is not known. */
export function accessStepTitle(identity: Identity | null): string {
  if (identity === null) return "Cloudflare Access";
  return identity.mode === "access" ? "Protected by Cloudflare Access" : "Cloudflare Access is not checked here";
}

/** A piece of a line, and how the page marks it up: the address strong, a host name as code. */
export interface TextPart {
  text: string;
  as?: "strong" | "code";
}

/** Setup step 1: who is signed in, and through what. Empty when that is not known. */
export function signedInLine(identity: Identity | null): readonly TextPart[] {
  if (identity === null) return [];
  if (identity.mode === "dev") {
    return [{ text: "Development mode — signed in through the local bypass, not Cloudflare Access." }];
  }
  return [
    { text: "Signed in as " },
    { text: identity.email, as: "strong" },
    { text: " through " },
    identity.teamDomain === null ? { text: "Cloudflare Access" } : { text: identity.teamDomain, as: "code" },
  ];
}

/** Setup step 1 in the dev bypass: what the deployed app needs. Null for any other visitor. */
export function devBypassLine(identity: Identity | null): string | null {
  return identity?.mode === "dev"
    ? "You are in through the local development bypass. Before you deploy, turn on Cloudflare Access for the Worker and set ALLOWED_EMAILS, or the deployed app refuses every request."
    : null;
}

/** Settings → Access: the two optional variables. The domain is shown only as the identity has it. */
export function accessRow(identity: Identity | null, accessConfigured: boolean): { teamDomain: TextPart; audience: string } {
  const none = "Not set (not needed)";
  const domain = identity?.mode === "access" ? identity.teamDomain : null;
  return {
    teamDomain: domain === null ? { text: accessConfigured ? "Set" : none } : { text: domain, as: "code" },
    audience: accessConfigured ? "Set ✓" : none,
  };
}

/**
 * Settings → Access: the one-user line for how the visitor got in, or null when that is not known
 * (no identity). Through Access the value is always valid (otherwise the request got a 503). In
 * the dev bypass it never says the variable is missing: a local preview needs no ALLOWED_EMAILS,
 * and that says nothing about the deployed app.
 */
export function accessCardUserLine(mode: Identity["mode"] | null, allowedEmailSet: boolean): string | null {
  if (mode === null) return null;
  return mode === "access" ? oneUserLine(allowedEmailSet, true) : oneUserLine(true, false);
}
