/**
 * The in-app warnings about a remote's access (email notifications v1, Task 2). Pure; tested in
 * test/web/access-warnings.test.ts.
 *
 * - `remoteAccessWarning` / `endpointAccessWarnings` / `jobAccessWarnings`: the lines the job
 *   editor (under each endpoint) and the job card (under the schedule) show, from
 *   `GET /api/remotes` alone: "has ended" once the reported expiry has passed or the remote is
 *   flagged (`auth: "reconnect"`), "expires in …" within WARN_WITHIN_MS of the reported expiry,
 *   nothing otherwise. One line per remote: a job whose two endpoints are the same remote gets it once.
 * - `attentionEntries` / `bannerText`: the banner's sentence for the remotes
 *   `GET /api/remotes/attention` lists (entries without a string name dropped).
 * - `skipLine` (Task 8): the job card's and the editor's line about the job's last skipped
 *   scheduled occurrence (`lastSkip` of the job views), its time worded by `formatWhen` on the
 *   job's clock: its previous run was still running, or (Task 8b) a remote needed a reconnect.
 *
 * Every name goes through `visibleName`, so a bidi control in it cannot reorder the line.
 */
import { PROVIDER_LABEL, WARN_WITHIN_MS, timeLeft } from "../../shared/expiry-text.js";
import { isOAuthType, type JobSkip, type PublicRemote } from "./api.js";
import { visibleName } from "./listing.js";
import { formatWhen } from "./schedule.js";

/** The banner names at most this many remotes, then "and N more". */
const BANNER_NAMES = 5;

/** The warning about one remote's access, or null when there is nothing to say (or no such remote). */
export function remoteAccessWarning(remote: PublicRemote | undefined, now: number): string | null {
  if (remote === undefined || !isOAuthType(remote.type)) return null;
  const who = `${PROVIDER_LABEL[remote.type]} access for ${visibleName(remote.name)}`;
  const expiresAt = remote.accessExpiresAt ?? null;
  // A flagged remote has ended whatever its reported expiry says (as on the Remotes row).
  if (remote.auth === "reconnect" || (expiresAt !== null && expiresAt <= now)) {
    return `${who} has ended. Reconnect it on the Remotes page.`;
  }
  if (expiresAt !== null && expiresAt - now <= WARN_WITHIN_MS) {
    return `${who} expires in ${timeLeft(expiresAt - now)}. Reconnect before a long run.`;
  }
  return null;
}

/**
 * Each endpoint's warning, for the job editor (under the endpoint it belongs to). When source and
 * destination are the same remote, the line is the source's only (`dst` is null).
 */
export function endpointAccessWarnings(
  job: { srcRemoteId: string; dstRemoteId: string },
  remotes: ReadonlyMap<string, PublicRemote>,
  now: number,
): { src: string | null; dst: string | null } {
  return {
    src: remoteAccessWarning(remotes.get(job.srcRemoteId), now),
    dst: job.dstRemoteId === job.srcRemoteId ? null : remoteAccessWarning(remotes.get(job.dstRemoteId), now),
  };
}

/** The job's warnings: the source's, then the destination's; one line when both are the same remote. */
export function jobAccessWarnings(
  job: { srcRemoteId: string; dstRemoteId: string },
  remotes: ReadonlyMap<string, PublicRemote>,
  now: number,
): string[] {
  const { src, dst } = endpointAccessWarnings(job, remotes, now);
  return [src, dst].filter((line): line is string => line !== null);
}

/**
 * The banner's entries from `GET /api/remotes/attention`'s answer: only the entries with a string
 * name, as `{ name }`. Any other answer or entry is dropped, so a malformed one never breaks the app.
 */
export function attentionEntries(answer: unknown): { name: string }[] {
  const list = typeof answer === "object" && answer !== null ? (answer as { remotes?: unknown }).remotes : undefined;
  if (!Array.isArray(list)) return [];
  const out: { name: string }[] = [];
  for (const entry of list) {
    const name = typeof entry === "object" && entry !== null ? (entry as { name?: unknown }).name : undefined;
    if (typeof name === "string") out.push({ name });
  }
  return out;
}

/**
 * The line about the job's last skipped scheduled occurrence (Task 8, R13), for the job card (under
 * the schedule line) and the editor (Schedule section). The time is worded by `formatWhen`
 * (schedule.ts) on the clock of `zone` (the job's) at `now`, as every other time on those pages:
 * "Skipped today 02:00: the previous run was still running." ("yesterday 02:00", or a date such as
 * "Thu 26 Nov 02:00" before that, so a note several days old says so); from the second skip in a
 * row, "Skipped 3 times, last today 02:00: …". Task 8b: a run not started because a remote
 * needed a reconnect ends "…: Photos needed a reconnect." (the name through `visibleName`; past
 * tense, since the note stays after the reconnect until the job's next run), or "…: a remote
 * needed a reconnect." once that remote is deleted; a remote of a type this build does not know,
 * "…: this app did not know the type of Photos." Null when there is none (also a
 * job view from a Worker older than Task 8, which has no `lastSkip`), or for a reason this build
 * does not word (a later Worker's).
 */
export function skipLine(lastSkip: JobSkip | null | undefined, zone: string, now: number): string | null {
  if (lastSkip == null) return null;
  const why = skipReason(lastSkip);
  if (why === null) return null;
  const when = formatWhen(lastSkip.at, now, zone);
  const head = lastSkip.count >= 2 ? `Skipped ${lastSkip.count} times, last ${when}` : `Skipped ${when}`;
  return `${head}: ${why}`;
}

/** The end of the skip line, by reason; null for a reason this build does not word. */
function skipReason(skip: JobSkip): string | null {
  switch (skip.why) {
    case "active":
      return "the previous run was still running.";
    case "reconnect":
      // Past tense: the note records a skip and stays after the reconnect, until the next run (review M7).
      return skip.remoteName === null ? "a remote needed a reconnect." : `${visibleName(skip.remoteName)} needed a reconnect.`;
    case "unknown_type":
      // Audit A L1: a remote of a type this build does not know (the Remotes page's UNKNOWN_TYPE_NOTE).
      return skip.remoteName === null
        ? "this app did not know the type of a remote."
        : `this app did not know the type of ${visibleName(skip.remoteName)}.`;
    default:
      return null;
  }
}

/** "Photos needs a reconnect." / "2 remotes need a reconnect: Photos, Work." (five names at most, then "and 3 more"); null for none. */
export function bannerText(remotes: { name: string }[]): string | null {
  const [only] = remotes;
  if (only === undefined) return null;
  if (remotes.length === 1) return `${visibleName(only.name)} needs a reconnect.`;
  const shown = remotes.slice(0, BANNER_NAMES).map((r) => visibleName(r.name));
  const rest = remotes.length - shown.length;
  return `${remotes.length} remotes need a reconnect: ${shown.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}.`;
}
