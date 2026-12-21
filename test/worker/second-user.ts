// A second Access identity for the workerd tests. A deployment has one user (ALLOWED_EMAILS
// holds one address), so the only way another address gets past Access is a deployment whose
// variable names it instead: the same Worker, database and secrets after the address was changed.
import { env, exports } from "cloudflare:workers";
import type { Env } from "../../src/env.js";
import { app } from "../../src/index.js";

/** The one address the test Worker's ALLOWED_EMAILS names (vitest.worker.config.ts). */
export const TEST_USER = "alice@example.com";

/**
 * Sends `request` to the Worker. Without `email`, or for TEST_USER, that is the deployed
 * entrypoint. For any other address it is the same app with ALLOWED_EMAILS naming that address.
 * The request must carry a token for `email`: this only decides which address the Worker allows.
 */
export function workerFetch(request: Request, email?: string): Promise<Response> {
  if (email === undefined || email === TEST_USER) return exports.default.fetch(request);
  return Promise.resolve(app.fetch(request, { ...env, ALLOWED_EMAILS: email } as unknown as Env));
}
