import { Hono } from "hono";
import { browse } from "./api/browse.js";
import { health } from "./api/health.js";
import { jobs } from "./api/jobs.js";
import { notifications } from "./api/notifications.js";
import { oauth } from "./api/oauth.js";
import { remotes } from "./api/remotes.js";
import { runs } from "./api/runs.js";
import { schedule } from "./api/schedule.js";
import { settings } from "./api/settings.js";
import { accessMiddleware } from "./auth/access.js";
import { csrfGuard, isApiPath, securityHeaders } from "./auth/security.js";
import type { AppEnv } from "./env.js";
import { ApiError, errorClass, jsonError } from "./http/errors.js";
import { runScheduler } from "./scheduler.js";
import { serveUi, uiTable } from "./ui/serve.js";

export const app = new Hono<AppEnv>();

// Order matters: security headers wrap everything (error pages and the UI files included), then
// Cloudflare Access gates every path but one, fail closed (GET or HEAD of /setup.css, the fixed
// stylesheet of the setup and sign-in pages, which accessMiddleware answers first); mutating API
// calls also pass the CSRF guard (the OAuth callbacks, cross-site GETs by design, are exempt from
// its read refusal only).
app.use("*", securityHeaders());
app.use("*", accessMiddleware());
app.use("/api/*", csrfGuard());

app.route("/api/health", health);
// Before /api/settings, whose router has no route under /notifications.
app.route("/api/settings/notifications", notifications);
app.route("/api/settings", settings);
app.route("/api/remotes", remotes);
app.route("/api/oauth", oauth);
app.route("/api/jobs", jobs);
app.route("/api/runs", runs);
app.route("/api/schedule", schedule);
app.route("/api/browse", browse);

// Anything no route matched: a JSON 404 under /api, otherwise the web UI from the Worker's own
// bundle. Nothing else answers for this address (wrangler.jsonc configures no static assets), so
// every request comes through the Worker and this runs after Access; a GET or HEAD of /setup.css
// never gets here, accessMiddleware has answered it before.
app.notFound((c) => {
  if (isApiPath(c.req.path)) return jsonError(new ApiError(404, "not_found", "Not found"));
  const { files, built } = uiTable();
  return serveUi(files, built, c.req.raw);
});
app.onError((err) => jsonError(err));

export default {
  fetch: app.fetch,
  // The 5-minute cron trigger (wrangler.jsonc): start the scheduled jobs that are due. Never
  // throws out of the handler; a failure is logged by error class only.
  scheduled(controller, env, ctx) {
    ctx.waitUntil(
      runScheduler(env, new Date(controller.scheduledTime)).then(
        () => undefined,
        (err: unknown) => console.error("scheduler: tick failed:", errorClass(err)),
      ),
    );
  },
} satisfies ExportedHandler<AppEnv["Bindings"]>;

export { TransferRun } from "./workflows/transfer-run.js";
