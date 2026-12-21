/**
 * The emails' texts (email notifications v1, plan R3): plain text, English, times in UTC, no HTML
 * part. An email holds only the job's or remote's name, counts, a status word, times, a failed
 * run's reason (`runReason`, below) and a link to the app, never a path, any other error text, a
 * provider's text or an account (plan, Global Constraints). Every name passes `cleanName` first,
 * so it can never add a header or a line.
 *
 * - `renderTest`: the test email (Task 3).
 * - `renderRun`: a run that failed, ended with failed files, or (Task 5) finished (Task 4). It is
 *   given the run's counters, kind, status and times, the job's name and, for a failed run, its
 *   reason (`runReason`); never `runs.warning`. The reason line (owner, 2026-11-30, Dropbox plan
 *   Gate A finding 6) is the only exception to "never an error text": `runReason` passes on only
 *   the fixed run errors of shared/run-errors.ts and shared/item-messages.ts and the Workflow's
 *   "the run stopped: … (<code>)" texts (lowercase words and one code word: no path, host, token
 *   or provider text can match), names a refused remote by its name and storage type, and says
 *   "See the run page" for anything else.
 * - `renderExpiry` and `renderReconnect` (Task 6): an OAuth remote's access ends or has ended, or
 *   the provider refused it. They are given the remote's name and type, the expiry and the names
 *   of the scheduled jobs on it, nothing else: never the flag's reason code, a client ID or an
 *   account. The time left is worded by `timeLeft` (shared/expiry-text.ts), as on the Remotes page.
 *   The job list names at most JOBS_SHOWN jobs, one per line, then "and N more"; with no job it
 *   is left out.
 * - `renderSkipped` (Task 8): a scheduled job skipped three times in a row because its previous run
 *   is still running. It is given the job's name, the count, when that run started and the two
 *   ids for the links, nothing else of the run.
 * - `renderReconnectSkip` (Task 8b): a scheduled run not started because the job's remote needs a
 *   reconnect. It is given the job's and the remote's names, the remote's type and the job id.
 */
import { PROVIDER_LABEL, timeLeft } from "../../shared/expiry-text.js";
import { LINK_LOOP, NAMES_NOT_ENCRYPTED, NONE_ENCRYPTED_BY_THIS_KEY, PCLOUD_FOLDER_TOO_LARGE } from "../../shared/item-messages.js";
import {
  HOST_KEY_CHANGED,
  SOURCE_FOLDER_NOT_FOUND,
  START_FAILED,
  STOPPED_UNEXPECTEDLY,
  VERIFY_ACCESS_REFUSED,
  VERIFY_KEPT_FAILING,
  VERIFY_NOTHING_READ,
  refusedAccess,
} from "../../shared/run-errors.js";
import { expiryStep } from "./expiry-steps.js";
import type { Email } from "./send.js";

export const FOOTER = "You get this email because notifications are on in StorageRelay (Settings → Notifications).";

/**
 * Every email's last paragraph: FOOTER, then a link to the notification card of the Settings page
 * (its `id="notifications"`, components/NotificationsCard.tsx), on the saved origin like the
 * email's other links (Gate B of the Dropbox plan, FINDING 11).
 */
export const footer = (origin: string): string => `${FOOTER}\nChange them: ${origin}/settings#notifications`;

/** Paragraphs, one blank line between them. */
const body = (...paragraphs: string[]) => paragraphs.join("\n\n");

/**
 * The test email (POST /api/settings/notifications/test): `origin` is the saved one. Its link opens
 * the app; the footer's goes to Settings → Notifications (one link to Settings, not two).
 */
export function renderTest(origin: string): Email {
  return {
    subject: "StorageRelay: test email",
    text: body("This is a test email from StorageRelay.", `If you can read it, notifications work. Open the app: ${origin}/`, footer(origin)),
  };
}

/** The longest name an email shows, in characters. */
const NAME_MAX = 100;

/**
 * Removed from names: every control character (CR and LF among them, so a name cannot add a
 * header), the bidi controls (U+061C, U+200E, U+200F, U+202A–U+202E, U+2066–U+2069: they could
 * make a name read as something else), and the line and paragraph separators U+2028 and U+2029
 * (not in \p{Cc}, and a mail client may break a line at them).
 */
const UNSAFE = /[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\u2028\u2029]/gu;

/**
 * A name as an email shows it: the characters above removed, runs of whitespace collapsed to one
 * space, trimmed, cut to 100 characters (code points, so a pair is never split); an empty result
 * is `(no name)`.
 */
export function cleanName(name: string): string {
  const collapsed = name.replace(UNSAFE, "").replace(/\s+/g, " ").trim();
  const cut = Array.from(collapsed).slice(0, NAME_MAX).join("").trimEnd();
  return cut === "" ? "(no name)" : cut;
}

/** "2026-11-24 02:05 UTC". */
export function utc(ms: number): string {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

export interface RunFacts {
  jobName: string;
  kind: "transfer" | "verify";
  status: "failed" | "succeeded_with_errors" | "succeeded";
  filesDone: number;
  filesSkipped: number;
  filesFailed: number;
  startedAt: number | null;
  endedAt: number;
  runId: string;
  /** A failed run's reason (`runReason`); shown on a failed run only, left out when null or absent. */
  reason?: string | null;
}

/** The remote a refused access names (`refusedSide`): its name and storage type, as the Remotes page shows them. */
export interface ReasonRemote {
  name: string;
  type: string;
}

/** The fixed run errors shown as they are (first letter in upper case). */
const FIXED_REASONS: ReadonlySet<string> = new Set([
  HOST_KEY_CHANGED,
  LINK_LOOP,
  NAMES_NOT_ENCRYPTED,
  NONE_ENCRYPTED_BY_THIS_KEY,
  PCLOUD_FOLDER_TOO_LARGE,
  SOURCE_FOLDER_NOT_FOUND,
  START_FAILED,
  STOPPED_UNEXPECTEDLY,
  VERIFY_ACCESS_REFUSED,
  VERIFY_KEPT_FAILING,
  VERIFY_NOTHING_READ,
]);

/**
 * The Workflow's "the run stopped: <words> (<code>)" (src/workflows/transfer-run.ts: a step that
 * failed or kept failing, an internal error): lowercase words and spaces, then one code word, the
 * same form as the Workflow's `safeCode`. A ".", "/", ":" after the prefix or a digit in the words
 * never matches, so no host, path or provider text can pass.
 */
const STOPPED_REASON = /^the run stopped: [a-z ]{1,80} \([A-Za-z][\w-]{0,63}\)$/;

/** A strict job's failure (src/workflows/transfer-run.ts finalize). */
const STRICT_REASON = /^[1-9]\d{0,9} files? failed \(strict job\)$/;

const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const isAccessType = (type: string): type is AccessType => Object.hasOwn(PROVIDER_LABEL, type);

/** The side a run's error says refused access ("source refused access — reconnect the remote"), or null. */
export function refusedSide(error: string | null): "source" | "destination" | null {
  if (error === refusedAccess("source")) return "source";
  if (error === refusedAccess("destination")) return "destination";
  return null;
}

/**
 * The reason line of a failed run's email, from the run's stored `error`, without "Reason: ";
 * null when the run stored none. `remote`: the remote of the side that refused access
 * (`refusedSide`), when the caller could tell which one it was (the job not edited since the run
 * began), else null. Only fixed texts pass (see the header); anything else is "See the run page".
 */
export function runReason(error: string | null, remote: ReasonRemote | null): string | null {
  if (error === null) return null;
  const side = refusedSide(error);
  if (side !== null) {
    if (remote === null) return `The ${side} refused access — reconnect the ${side} remote (Remotes)`;
    const name = cleanName(remote.name);
    if (isAccessType(remote.type)) {
      const label = PROVIDER_LABEL[remote.type];
      return `${label} refused access — reconnect the ${label} remote "${name}" (Remotes → Reconnect)`;
    }
    return `The ${side} remote "${name}" refused access — check its sign-in details (Remotes → Edit)`;
  }
  if (FIXED_REASONS.has(error) || STOPPED_REASON.test(error) || STRICT_REASON.test(error)) return upperFirst(error);
  return "See the run page (link below)";
}

/** Ends every failure email (plan R20: later failures of the job wait). */
const REPEAT_NOTE = "More failures of this job are emailed at most once in 24 hours, until a run succeeds.";

/** "1 failed file", "3 failed files". */
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The subject's words after "StorageRelay: " and the `Result:` word, by kind and status. */
function outcome(f: RunFacts, name: string): { subject: string; result: string } {
  if (f.kind === "verify") {
    switch (f.status) {
      case "failed":
        return { subject: `verify of "${name}" failed`, result: "failed" };
      case "succeeded_with_errors":
        return {
          subject: `verify of "${name}" found ${count(f.filesFailed + f.filesSkipped, "problem", "problems")}`,
          result: "problems found",
        };
      default:
        return { subject: `verify of "${name}" found no problems`, result: "no problems" };
    }
  }
  switch (f.status) {
    case "failed":
      return { subject: `"${name}" failed`, result: "failed" };
    case "succeeded_with_errors":
      return { subject: `"${name}" finished with ${count(f.filesFailed, "failed file", "failed files")}`, result: "finished with failed files" };
    default:
      return { subject: `"${name}" finished`, result: "finished" };
  }
}

/** The email for a finished run; `origin` is the saved one (`notify.origin`). */
export function renderRun(f: RunFacts, origin: string): Email {
  const name = cleanName(f.jobName);
  const { subject, result } = outcome(f, name);
  const counters =
    f.kind === "verify"
      ? `Checked: ${f.filesDone}   Not verified: ${f.filesSkipped}   Damaged: ${f.filesFailed}`
      : `Copied: ${f.filesDone}   Skipped: ${f.filesSkipped}   Failed: ${f.filesFailed}`;
  const reason = f.status === "failed" && typeof f.reason === "string" ? [`Reason: ${f.reason}`] : [];
  const facts = [
    `Job: ${name}`,
    `Result: ${result}`,
    ...reason,
    counters,
    ...(f.startedAt === null ? [] : [`Started: ${utc(f.startedAt)}`]),
    `Ended: ${utc(f.endedAt)}`,
  ].join("\n");
  const link = `Open the run: ${origin}/runs/${encodeURIComponent(f.runId)}`;
  return {
    subject: `StorageRelay: ${subject}`,
    text: f.status === "succeeded" ? body(facts, link, footer(origin)) : body(facts, link, REPEAT_NOTE, footer(origin)),
  };
}

/** The OAuth storage types an access email is about (src/db/oauth.ts OAuthProviderType). */
export type AccessType = keyof typeof PROVIDER_LABEL;

export interface ExpiryFacts {
  remoteName: string;
  type: AccessType;
  /** The refresh token's expiry the provider reported, ms. */
  expiresAt: number;
  now: number;
  /** The scheduled jobs on the remote (src/db/jobs.ts scheduledJobsUsingRemote), by name. */
  jobs: string[];
}

export interface ReconnectFacts {
  remoteName: string;
  type: AccessType;
  jobs: string[];
}

/** The most job names an access email lists. */
const JOBS_SHOWN = 10;

/**
 * The job paragraph, or none when no scheduled job uses the remote: a heading line, then one name
 * per line ("- " first), then "and N more" after the tenth. One name per line keeps every line
 * far under RFC 5322's 998 octets (a name is 100 characters at most; review M4).
 */
function jobLine(jobs: string[]): string[] {
  if (jobs.length === 0) return [];
  const lines = ["Scheduled jobs that use it:", ...jobs.slice(0, JOBS_SHOWN).map((j) => `- ${cleanName(j)}`)];
  if (jobs.length > JOBS_SHOWN) lines.push(`and ${jobs.length - JOBS_SHOWN} more`);
  return [lines.join("\n")];
}

const reconnectLink = (origin: string) => `Reconnect it: ${origin}/remotes`;

/**
 * The reminder for a remote whose access ends (before `expiresAt`) or has ended (from it on); on
 * the last step (`day3`) it says it is the last. `origin` is the saved one (`notify.origin`).
 */
export function renderExpiry(f: ExpiryFacts, origin: string): Email {
  const name = cleanName(f.remoteName);
  const access = `${PROVIDER_LABEL[f.type]} access for "${name}"`;
  const at = utc(f.expiresAt);
  if (f.now < f.expiresAt) {
    const left = timeLeft(f.expiresAt - f.now);
    return {
      subject: `StorageRelay: ${access} ends in ${left}`,
      text: body(
        `${access} ends in ${left} (${at}).\nAfter that, runs that use it do not work until you reconnect it.`,
        reconnectLink(origin),
        ...jobLine(f.jobs),
        footer(origin),
      ),
    };
  }
  const lines = [`${access} ended ${timeLeft(f.now - f.expiresAt)} ago (${at}).`, "Runs that use it do not work until you reconnect it."];
  if (expiryStep(f.expiresAt, f.now) === "day3") lines.push("This is the last reminder.");
  return {
    subject: `StorageRelay: ${access} has ended: reconnect it`,
    text: body(lines.join("\n"), reconnectLink(origin), ...jobLine(f.jobs), footer(origin)),
  };
}

export interface SkippedFacts {
  jobName: string;
  /** Skips in a row against the same run (SKIP_STREAK when the email is made). */
  skips: number;
  /** When the run in the way started (its creation time while it was still queued). */
  runStartedAt: number;
  runId: string;
  jobId: string;
}

/** Task 8: a scheduled job skipped `skips` times in a row because its previous run is still running. */
export function renderSkipped(f: SkippedFacts, origin: string): Email {
  const name = cleanName(f.jobName);
  return {
    subject: `StorageRelay: "${name}" was skipped ${f.skips} times in a row`,
    text: body(
      `The scheduled job "${name}" was skipped ${f.skips} times in a row because its previous run is still running.\nThat run started ${utc(f.runStartedAt)}.`,
      `Open the run: ${origin}/runs/${encodeURIComponent(f.runId)}\nOpen the job: ${origin}/jobs/${encodeURIComponent(f.jobId)}`,
      footer(origin),
    ),
  };
}

export interface ReconnectSkipFacts {
  jobName: string;
  remoteName: string;
  type: AccessType;
  jobId: string;
}

/**
 * Task 8b (R19): a scheduled run of the job was not started because the remote needs a reconnect.
 * Sent once per job and remote until it is reconnected (the row's key), as the text says. Given the
 * two names, the remote's type and the job id, nothing else: never the flag's reason code, a client
 * ID or an account.
 */
export function renderReconnectSkip(f: ReconnectSkipFacts, origin: string): Email {
  const job = cleanName(f.jobName);
  const remote = cleanName(f.remoteName);
  return {
    subject: `StorageRelay: "${job}" was not started: "${remote}" needs a reconnect`,
    text: body(
      `The scheduled run of "${job}" was not started: ${PROVIDER_LABEL[f.type]} access for "${remote}" has ended or was refused.\nScheduled runs of this job are skipped until you reconnect it. This is the only email about it for this job.`,
      `${reconnectLink(origin)}\nOpen the job: ${origin}/jobs/${encodeURIComponent(f.jobId)}`,
      footer(origin),
    ),
  };
}

/** "Reconnect needed": the provider refused the stored access. The reason code is not shown. */
export function renderReconnect(f: ReconnectFacts, origin: string): Email {
  const name = cleanName(f.remoteName);
  return {
    subject: `StorageRelay: "${name}" needs a reconnect`,
    text: body(
      `${PROVIDER_LABEL[f.type]} refused the stored access for "${name}". Runs that use it do not work until you reconnect it.`,
      reconnectLink(origin),
      ...jobLine(f.jobs),
      footer(origin),
    ),
  };
}
