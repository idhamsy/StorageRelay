/** Bindings, secrets and vars of the StorageRelay Worker (see wrangler.jsonc). */
export interface Env {
  DB: D1Database;
  TRANSFER_RUN: Workflow<TransferRunParams>;
  /** Secret: base64 of the 32-byte ECS1 master key. */
  MASTER_KEY: string;
  /** Secret: base64 of 32 random bytes; keys for sealing data at rest derive from it. */
  APP_SECRET: string;
  /**
   * Optional, both or neither (`accessMode`, src/auth/access.ts): with both set, the Worker checks
   * Access's signed token itself, for this team domain and this application audience only; with
   * neither, Cloudflare's `ctx.access` is the proof of sign-in; with one, "Setup required".
   */
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  /**
   * Secret or variable: the one email address that may use this app, a whole address
   * (src/auth/allowed-emails.ts); two or more, missing or malformed keeps "Setup required" for
   * everyone. A signed-in address other than the allowed one gets 403 "Not allowed".
   */
  ALLOWED_EMAILS?: string;
  /** "true" only in .dev.vars, and honoured only for localhost requests (Task 3). */
  DEV_BYPASS_ACCESS?: string;
  /**
   * Dev/test only: exactly "true" lets service URLs use plain http to localhost, 127.0.0.1 and
   * *.fake.test (see parseServiceUrl), and lets exactly localhost and 127.0.0.1 pass the host
   * rules (host-rules.ts) for service URLs, provider URLs and SFTP hosts. Set by the workerd tests
   * and optionally in .dev.vars; never in wrangler.jsonc, so a deployed Worker accepts https only,
   * to public hosts only.
   */
  ALLOW_LOCAL_HTTP?: string;
  /**
   * Optional `send_email` binding for email notifications (plan R1: opt-in, a commented line in
   * wrangler.jsonc). Without it the app works and Settings → Notifications says it is missing
   * (src/notify/send.ts answers `binding_missing`).
   */
  EMAIL?: EmailBinding;
}

/**
 * The two fields of Cloudflare's `send_email` binding this app uses (plan R2: the structured
 * `send()` call, plain text only). Declared here rather than taken from the runtime types, so a
 * test hands the app a fake (test/fakes/fake-email.ts) without a cast. A refusal rejects with an
 * Error carrying an `E_…` code (src/notify/send.ts reads only that code).
 */
export interface EmailBinding {
  send(m: { to: string; from: string; subject: string; text: string }): Promise<unknown>;
}

/** Parameters of one `TransferRun` Workflow instance. */
export interface TransferRunParams {
  runId: string;
  /** Set when a run continues in a fresh instance after hitting the step limit. */
  continuation?: number;
}

/**
 * Who the request is from, as the Access middleware established it: a verified Cloudflare
 * Access identity (its email and the team domain whose token was checked, or null when
 * Cloudflare's `ctx.access` was the proof), or the localhost dev bypass, which has no verified
 * identity. Never holds the token or another field of the identity.
 */
export type Identity = { mode: "access"; email: string; teamDomain: string | null } | { mode: "dev" };

/** Hono generics shared by the app and its sub-routers. */
export interface AppEnv {
  Bindings: Env;
  Variables: { actor: string; identity: Identity };
}
