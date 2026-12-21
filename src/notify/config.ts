/**
 * The notification settings (email notifications v1): their keys in `app_settings`
 * (src/db/settings.ts) and the configuration the senders read.
 *
 * - `notify.to`, `notify.from`: the two addresses, both set or both absent (PUT
 *   /api/settings/notifications); notifications are on only while both are set (and the Worker
 *   has the binding, which `sendEmail` checks).
 * - `notify.origin`: the app's origin as the PUT that saved them saw it, for links in emails (the
 *   cron tick has no request to take it from).
 * - `notify.since`: ms when notifications were last turned on (kept while they stay on, deleted
 *   with the addresses); nothing older is ever mailed (Task 4).
 * - `notify.last_error`: `{"code":…,"at":…}` of the last failed send (a code, never a message).
 * - `notify.last_sent_at`: ms of the last email sent. `notify.test_at`: ms of the last test email.
 */
import { isAddress } from "../../shared/email-address.js";
import { getSettingsWithPrefix } from "../db/settings.js";

export { isAddress };

export const KEYS = {
  to: "notify.to",
  from: "notify.from",
  origin: "notify.origin",
  since: "notify.since",
  lastError: "notify.last_error",
  lastSentAt: "notify.last_sent_at",
  testAt: "notify.test_at",
} as const;

/** The prefix every key above shares. */
export const PREFIX = "notify.";

export interface NotifyConfig {
  to: string;
  from: string;
  origin: string;
  since: number;
}

/** A stored integer (ms), or null when it is missing or not one. */
export function storedInt(value: string | undefined): number | null {
  if (value === undefined || !/^\d{1,16}$/.test(value)) return null;
  return Number(value);
}

/**
 * The configuration from `settings` (all the `notify.` keys), or null while To or From is not set:
 * notifications are off. Rows the API never writes also read as off: an address that is not one
 * plain address (isAddress, checked again here, so a value written another way can never add a
 * recipient or a header), and addresses without `since` (the API sets it with them), so nothing
 * is mailed without a start time.
 */
export function configOf(settings: ReadonlyMap<string, string>): NotifyConfig | null {
  const to = settings.get(KEYS.to);
  const from = settings.get(KEYS.from);
  const since = storedInt(settings.get(KEYS.since));
  if (to === undefined || from === undefined || !isAddress(to) || !isAddress(from) || since === null) return null;
  return { to, from, origin: settings.get(KEYS.origin) ?? "", since };
}

/** null while To or From is not set: notifications are off. */
export async function notifyConfig(db: D1Database): Promise<NotifyConfig | null> {
  return configOf(await getSettingsWithPrefix(db, PREFIX));
}
