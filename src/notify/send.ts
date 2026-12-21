/**
 * Sends one email through the Worker's `send_email` binding (`env.EMAIL`, optional: plan R1),
 * with Cloudflare's structured call `send({ to, from, subject, text })` (plan R2: plain text, no
 * MIME library). Never throws: a refusal becomes a code for Settings and the queue.
 *
 * A failure's code is Cloudflare's `E_…` code when the rejection is an Error carrying one (it
 * names what to fix, web/src/notify-form.ts sendErrorHint), `E_ARGUMENT` for a TypeError (the
 * runtime refused the call itself: Gate B1 checks the deployed runtime takes it), `E_UNKNOWN`
 * for anything else, and `binding_missing` when the Worker has no binding. The error's message
 * is never read: Cloudflare's carry the addresses, so it reaches neither a result nor a log.
 */
import type { Env } from "../env.js";
import type { NotifyConfig } from "./config.js";

export interface Email {
  subject: string;
  text: string;
}

export type SendResult = { ok: true } | { ok: false; code: string };

/**
 * The code of a send without the binding. Never stored as `notify.last_error` (by the test email
 * or the queue's sender): Settings shows the missing binding from the binding itself.
 */
export const BINDING_MISSING = "binding_missing";

/** Cloudflare's error codes (`E_RECIPIENT_NOT_ALLOWED`, `E_SMTP_550`, …); nothing else is kept. */
const CODE = /^E_[A-Z0-9_]{1,60}$/;

/** The code of a rejection, never its message. */
function failureCode(err: unknown): string {
  if (err instanceof Error) {
    let code: unknown;
    try {
      code = (err as { code?: unknown }).code;
    } catch {
      code = undefined;
    }
    if (typeof code === "string" && CODE.test(code)) return code;
    if (err instanceof TypeError) return "E_ARGUMENT";
  }
  return "E_UNKNOWN";
}

/** Never throws. No binding → { ok: false, code: "binding_missing" }. */
export async function sendEmail(
  env: Pick<Env, "EMAIL">,
  cfg: Pick<NotifyConfig, "to" | "from">,
  email: Email,
): Promise<SendResult> {
  const binding = env.EMAIL;
  if (binding === undefined) return { ok: false, code: BINDING_MISSING };
  try {
    await binding.send({ to: cfg.to, from: cfg.from, subject: email.subject, text: email.text });
    return { ok: true };
  } catch (err) {
    return { ok: false, code: failureCode(err) };
  }
}
