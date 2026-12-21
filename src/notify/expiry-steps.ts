/**
 * The reminder steps of an OAuth remote's expiry (email notifications v1, plan Task 6, R10). Pure.
 *
 * With E the expiry: `24h` from E - 24 h, `6h` from E - 6 h, `expired` from E, then `day1`,
 * `day2`, `day3` from E + 24 h, + 48 h, + 72 h; nothing before E - 24 h nor from E + 96 h on. Each
 * step ends where the next begins, so a time is in one step at most, and the producer
 * (src/notify/produce.ts `produceAccess`) only ever makes the latest due step: a step whose time
 * passed while notifications were off, or before a deploy, is never sent late. The email gives the
 * real time left, not the step's name (src/notify/texts.ts `renderExpiry`).
 */

export type ExpiryStep = "24h" | "6h" | "expired" | "day1" | "day2" | "day3";

const HOUR = 3_600_000;

/** The latest step whose time has come, or null before the first and from 4 days after the expiry on (R10). */
export function expiryStep(expiresAt: number, now: number): ExpiryStep | null {
  if (now < expiresAt - 24 * HOUR) return null;
  if (now < expiresAt - 6 * HOUR) return "24h";
  if (now < expiresAt) return "6h";
  const after = now - expiresAt;
  if (after < 24 * HOUR) return "expired";
  if (after < 48 * HOUR) return "day1";
  if (after < 72 * HOUR) return "day2";
  if (after < 96 * HOUR) return "day3";
  return null;
}
