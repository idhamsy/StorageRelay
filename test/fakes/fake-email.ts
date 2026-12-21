/**
 * A fake `send_email` binding (`EMAIL`, src/env.ts EmailBinding) for the workerd tests: tests
 * spread it into the env they hand the app or the tick (`apiWithEnv({ ...env, EMAIL: fakeEmail() })`);
 * Miniflare's own email plugin is not used.
 *
 * `sent` holds every message accepted, in order. `failWith("E_X")` makes every later send reject
 * with an Error whose `code` is "E_X" and whose message holds text that must never reach a result
 * or a log (FAKE_EMAIL_SECRET_MESSAGE), as Cloudflare's errors carry the addresses;
 * `failWith("TypeError")` rejects with a TypeError (the runtime refusing a malformed argument);
 * `failWith(null)` sends again. A refused message is not in `sent`.
 */
import type { EmailBinding } from "../../src/env.js";

export type SentEmail = { to: string; from: string; subject: string; text: string };

export interface FakeEmail extends EmailBinding {
  sent: SentEmail[];
  failWith(code: string | null): void;
}

/** In each refusal's message: a test asserts it never appears in a result, a row or a log line. */
export const FAKE_EMAIL_SECRET_MESSAGE = "refused for secret-person@example.com via secret.example.com";

export function fakeEmail(): FakeEmail {
  let failure: string | null = null;
  const sent: SentEmail[] = [];
  return {
    sent,
    failWith(code) {
      failure = code;
    },
    async send(m) {
      if (failure === "TypeError") throw new TypeError(FAKE_EMAIL_SECRET_MESSAGE);
      if (failure !== null) throw Object.assign(new Error(FAKE_EMAIL_SECRET_MESSAGE), { code: failure });
      sent.push({ to: m.to, from: m.from, subject: m.subject, text: m.text });
      return { messageId: `fake-${sent.length}` };
    },
  };
}
