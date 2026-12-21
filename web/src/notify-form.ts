/**
 * Settings → Notifications (email notifications v1, Task 3), the pure part: the form's checks,
 * which are the API's (src/api/notifications.ts) with the same address rule
 * (shared/email-address.ts) and its texts in sentence case, and the hint shown for a send's
 * failure code (Cloudflare's `E_…` code, or the app's own `binding_missing`).
 */
import { isAddress } from "../../shared/email-address.js";

export type NotifyErrors = { to?: string; from?: string };

/**
 * The code of a send from a Worker without the binding (src/notify/send.ts BINDING_MISSING). The
 * server never stores it as the last error: the status line shows the hint from `binding: false`.
 */
export const BINDING_MISSING = "binding_missing";

/** The setup hint and the status line of a Worker without the binding. */
export const BINDING_MISSING_HINT =
  'This Worker has no email binding. Add the send_email line to wrangler.jsonc and deploy again (see "Set it up" in docs/notifications.md).';

/**
 * The fields' errors (none: the form may be saved). Both empty turns notifications off; one empty
 * is refused on that field. Values are checked trimmed, as the card sends them.
 */
export function validateNotify(to: string, from: string): NotifyErrors {
  const t = to.trim();
  const f = from.trim();
  if (t === "" && f === "") return {};
  const errors: NotifyErrors = {};
  if (t === "") errors.to = "Enter both addresses, or clear both";
  else if (!isAddress(t)) errors.to = "To must be one email address";
  if (f === "") errors.from = "Enter both addresses, or clear both";
  else if (!isAddress(f)) errors.from = "From must be one email address";
  return errors;
}

/** The card's status line: the binding's absence first (nothing can be sent), else On or Off. */
export function notifyStatus(view: { binding: boolean; on: boolean }): string {
  if (!view.binding) return BINDING_MISSING_HINT;
  return view.on ? "On" : "Off";
}

/** "3 emails could not be sent"; null for none. */
export function failedText(count: number): string | null {
  if (!(count > 0)) return null;
  return count === 1 ? "1 email could not be sent" : `${count} emails could not be sent`;
}

/** What to do about a failed send, by its code. */
export function sendErrorHint(code: string): string {
  switch (code) {
    case BINDING_MISSING:
      return BINDING_MISSING_HINT;
    case "E_RECIPIENT_NOT_ALLOWED":
      return "Cloudflare refused the To address. Confirm it under Email Routing → Destination addresses, or onboard the From address's domain under Email Sending to send to any address.";
    case "E_RECIPIENT_PLAN_RESTRICTED":
      return "Cloudflare refused the To address. On the Workers Free plan, email goes only to addresses confirmed under Email Routing → Destination addresses.";
    case "E_SENDER_NOT_VERIFIED":
    case "E_SENDER_DOMAIN_NOT_AVAILABLE":
    case "E_SENDER_DOMAIN_NOT_CONFIGURED":
      return "Cloudflare refused the From address. It must be on a domain of this account with Email Routing turned on or onboarded under Email Sending.";
    case "E_EMAIL_SENDING_NOT_READY":
      return "Cloudflare is still setting up the domain. Try again in a few minutes.";
    case "E_RATE_LIMIT_EXCEEDED":
    case "E_DAILY_LIMIT_EXCEEDED":
      return "Cloudflare's sending limit was reached. The email is tried again later.";
    default:
      return `Cloudflare could not send the email (${code}).`;
  }
}
