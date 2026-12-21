/**
 * /api/settings/notifications (email notifications v1, Task 3): Settings → Notifications. Behind
 * Access and the CSRF guard like every /api route.
 *
 * - `GET /` → the view: whether the Worker has the `send_email` binding, the two addresses (or
 *   null), `on` (the binding present and src/notify/config.ts configOf not null: both addresses
 *   set, each one plain address, and `since` set), the last failed send's code and time, the
 *   last email sent, and how many queued emails ended `failed` among those made since that last
 *   email sent (all of them when none was ever sent).
 * - `PUT /` `{ to, from }` → the view. Both "" turns notifications off (deletes the addresses and
 *   `since`); one empty, or an address that is not one plain address (src/notify/config.ts
 *   isAddress) → 400 invalid_notifications. Saving stores the app's origin (for links in emails,
 *   since the cron tick has no request), sets `since` when notifications go from off to on (kept
 *   while they stay on), and clears the last error. Audited `settings.notifications` with no
 *   target and no value, in the same batch.
 * - `POST /test` → sends the test email at once, never queued or stored (plan R16): `{ ok: true }`
 *   or `{ ok: false, code }` (src/notify/send.ts; `binding_missing` without the binding). 409
 *   notifications_off before both addresses are saved; 429 too_soon within 20 s of the last test.
 *   Audited `settings.notifications_test` when its 20 s stamp is won (in the stamp's batch, before
 *   the send); records the failure's code (never a message) as the last error, except
 *   `binding_missing`, which leaves the last error as it was; on success clears it and stamps the
 *   last sent time.
 *
 * Addresses never reach an audit row or a log line.
 */
import { Hono } from "hono";
import { auditStmt } from "../db/audit.js";
import { getSettingsWithPrefix, putSettingIfMissingStmt, putSettingsStmts, stampIfOlderStmt } from "../db/settings.js";
import type { AppEnv, Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { configOf, isAddress, KEYS, PREFIX, storedInt } from "../notify/config.js";
import { BINDING_MISSING, sendEmail } from "../notify/send.js";
import { renderTest } from "../notify/texts.js";
import { readBody } from "./jobs.js";

export interface NotificationsView {
  binding: boolean;
  to: string | null;
  from: string | null;
  on: boolean;
  lastError: { code: string; at: number } | null;
  lastSentAt: number | null;
  failed: number;
}

/** The least time between two test emails (plan R16). */
export const TEST_GAP_MS = 20_000;

/** `notify.last_error` as stored, or null when it is missing or not that shape. */
function lastErrorOf(value: string | undefined): { code: string; at: number } | null {
  if (value === undefined) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (typeof parsed !== "object" || parsed === null) return null;
    const { code, at } = parsed as { code?: unknown; at?: unknown };
    return typeof code === "string" && typeof at === "number" && Number.isFinite(at) ? { code, at } : null;
  } catch {
    return null;
  }
}

async function view(env: Env): Promise<NotificationsView> {
  const settings = await getSettingsWithPrefix(env.DB, PREFIX);
  const lastSentAt = storedInt(settings.get(KEYS.lastSentAt));
  // Only the failed rows made at or after the last email that went out (all of them while none
  // ever did): a send that works clears the worry, so the count falls once the setup is fixed
  // instead of staying until the 30-day prune (branch review M3). `>=`: a row made in the tick of
  // that send (same `now`) was not covered by it.
  const failed = await env.DB.prepare("SELECT COUNT(*) AS n FROM notifications WHERE status = 'failed' AND (?1 IS NULL OR created_at >= ?1)")
    .bind(lastSentAt)
    .first<{ n: number }>();
  const to = settings.get(KEYS.to) ?? null;
  const from = settings.get(KEYS.from) ?? null;
  const binding = env.EMAIL !== undefined;
  return {
    binding,
    to,
    from,
    // configOf, not just "both set": a stored value the API would refuse reads as off everywhere.
    on: binding && configOf(settings) !== null,
    lastError: lastErrorOf(settings.get(KEYS.lastError)),
    lastSentAt,
    failed: failed?.n ?? 0,
  };
}

const invalid = (message: string) => new ApiError(400, "invalid_notifications", message);

/** The body's two addresses: both "" (off) or both plain addresses (on). */
function addressesOf(body: Record<string, unknown>): { to: string; from: string } | null {
  const to = Object.hasOwn(body, "to") ? body["to"] : undefined;
  const from = Object.hasOwn(body, "from") ? body["from"] : undefined;
  if (typeof to !== "string") throw invalid("to must be one email address");
  if (typeof from !== "string") throw invalid("from must be one email address");
  if (to === "" && from === "") return null;
  if (to === "" || from === "") throw invalid("enter both addresses, or clear both");
  if (!isAddress(to)) throw invalid("to must be one email address");
  if (!isAddress(from)) throw invalid("from must be one email address");
  return { to, from };
}

export const notifications = new Hono<AppEnv>()
  .get("/", async (c) => c.json(await view(c.env)))

  .put("/", async (c) => {
    const addresses = addressesOf(await readBody(c));
    const db = c.env.DB;
    const now = Date.now();
    const writes =
      addresses === null
        ? putSettingsStmts(db, { [KEYS.to]: null, [KEYS.from]: null, [KEYS.since]: null, [KEYS.lastError]: null }, now)
        : [
            ...putSettingsStmts(
              db,
              { [KEYS.to]: addresses.to, [KEYS.from]: addresses.from, [KEYS.origin]: new URL(c.req.url).origin, [KEYS.lastError]: null },
              now,
            ),
            // Turning off deletes `since`, so it is missing exactly when notifications were off:
            // set now, kept while they stay on.
            putSettingIfMissingStmt(db, KEYS.since, String(now), now),
          ];
    await db.batch([...writes, auditStmt(db, c.var.actor, "settings.notifications")]);
    return c.json(await view(c.env));
  })

  .post("/test", async (c) => {
    const db = c.env.DB;
    const cfg = configOf(await getSettingsWithPrefix(db, PREFIX));
    if (cfg === null) throw new ApiError(409, "notifications_off", "enter and save both addresses first");
    const now = Date.now();
    // The stamp and the audit row in one batch; the audit row only when the stamp was made.
    const [stamped] = await db.batch([
      stampIfOlderStmt(db, KEYS.testAt, now, TEST_GAP_MS),
      auditStmt(db, c.var.actor, "settings.notifications_test", undefined, { ifChanged: true }),
    ]);
    if ((stamped?.meta.changes ?? 0) === 0) {
      throw new ApiError(429, "too_soon", "wait 20 seconds between two test emails");
    }
    const result = await sendEmail(c.env, cfg, renderTest(cfg.origin));
    const at = Date.now();
    // binding_missing is never stored as the last error: it is not a send that Cloudflare
    // refused, and the card already says so from `binding: false`. The queue's sender (Task 4)
    // follows the same rule. The last error is then left as it was.
    if (result.ok || result.code !== BINDING_MISSING) {
      await db.batch(
        putSettingsStmts(
          db,
          result.ok
            ? { [KEYS.lastError]: null, [KEYS.lastSentAt]: String(at) }
            : { [KEYS.lastError]: JSON.stringify({ code: result.code, at }) },
          at,
        ),
      );
    }
    return c.json(result);
  });
