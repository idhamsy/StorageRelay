/**
 * How the app words the time left before an OAuth remote's access expires (email notifications
 * v1): the Remotes row now, the in-app warnings and the reminder emails later. One source, so the
 * page and the emails cannot drift. Plain data and pure functions: no imports, no runtime APIs.
 */

/** A remote whose access expires within this long is warned about (red on the Remotes row). */
export const WARN_WITHIN_MS = 2 * 86_400_000;

/** The OAuth storage types, as the app names them. */
export const PROVIDER_LABEL: Record<"gdrive" | "onedrive" | "dropbox" | "pcloud", string> = {
  gdrive: "Google Drive",
  onedrive: "OneDrive",
  dropbox: "Dropbox",
  pcloud: "pCloud",
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * A duration in words, floored: "2 days 3 h" ("1 day" when the hours are 0), "5 h", "40 min",
 * or "less than a minute".
 */
export function timeLeft(ms: number): string {
  if (ms >= DAY) {
    const days = Math.floor(ms / DAY);
    const hours = Math.floor((ms % DAY) / HOUR);
    return `${days} ${days === 1 ? "day" : "days"}${hours > 0 ? ` ${hours} h` : ""}`;
  }
  if (ms >= HOUR) return `${Math.floor(ms / HOUR)} h`;
  if (ms >= MINUTE) return `${Math.floor(ms / MINUTE)} min`;
  return "less than a minute";
}

/** "Access expires in 2 days 3 h", or, once `expiresAt` is not in the future, "Access expired 3 h ago. Reconnect it." */
export function accessLine(expiresAt: number, now: number): string {
  if (expiresAt > now) return `Access expires in ${timeLeft(expiresAt - now)}`;
  return `Access expired ${timeLeft(now - expiresAt)} ago. Reconnect it.`;
}

/**
 * The Remotes row's expiry line, or null for none: nothing without a reported expiry; on a remote
 * that needs a reconnect (flagged), only the expired form, never "Access expires in …" (its access
 * has already ended, whatever the reported time says). `warn`: the expiry is past or within
 * WARN_WITHIN_MS.
 */
export function expiryNote(
  expiresAt: number | null | undefined,
  flagged: boolean,
  now: number,
): { text: string; warn: boolean } | null {
  if (expiresAt === null || expiresAt === undefined) return null;
  if (flagged && expiresAt > now) return null;
  return { text: accessLine(expiresAt, now), warn: expiresAt - now <= WARN_WITHIN_MS };
}
