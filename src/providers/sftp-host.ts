/**
 * Which SFTP hosts and ports a remote may name (Plan 3B, Review Focus 5). Pure: no I/O, no DNS.
 * `validateRemoteConfig` checks these when a remote is saved, and the connection layer
 * (sftp-conn.ts) checks them again before every dial, so a stored value that slipped past one
 * check still never reaches `connect()`.
 *
 * The host rules are the shared ones (`classifyHost`, host-rules.ts, which lists what is refused),
 * applied after trimming and lower-casing (`normalizeSftpHost`), with Cloudflare's IP ranges
 * refused as well (a Worker cannot connect to Cloudflare's own network). A NAME that resolves to
 * a Cloudflare-proxied or private address cannot be known here; the platform refuses it at
 * `connect()`, and the connection layer reports that as ConnectFailed.
 *
 * The one exception: exactly `127.0.0.1` and `localhost` (after normalising) pass when
 * `localHttpAllowed(vars)` (ALLOW_LOCAL_HTTP="true": the workerd tests and local development;
 * `wrangler.jsonc` never declares it). `[::1]`, `::1` and `localhost.` stay refused.
 */
import { classifyHost, type HostVerdict } from "./host-rules.js";
import { type LocalHttpVars, localHttpAllowed } from "./http.js";

export const SFTP_DEFAULT_PORT = 22;

const NOT_A_HOST = "must be a host name or IP address, without a port";
const NOT_PUBLIC = "must be a public address — a Worker cannot reach private, local or loopback hosts";
const CLOUDFLARE = "must not be a Cloudflare address — a Worker cannot connect to Cloudflare's own network";

const HOST_TEXT: Record<HostVerdict, string | null> = {
  ok: null,
  not_a_host: NOT_A_HOST,
  not_public: NOT_PUBLIC,
  cloudflare: CLOUDFLARE,
};

/** The form that is stored and dialled: trimmed and lower-cased. Call only after sftpHostProblem answered null. */
export function normalizeSftpHost(host: string): string {
  return host.trim().toLowerCase();
}

/**
 * null when `host` may be dialled, else why not, phrased to follow the field name ("host must …").
 * Normalises by itself: a caller that forgets to cannot slip a spelling past it.
 */
export function sftpHostProblem(host: string, vars?: LocalHttpVars): string | null {
  const verdict = classifyHost(normalizeSftpHost(host), { allowLoopback: localHttpAllowed(vars), refuseCloudflare: true });
  return HOST_TEXT[verdict];
}

/** null when `port` may be dialled: an integer 1–65535, not 25 (the platform refuses SMTP). */
export function sftpPortProblem(port: number): string | null {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return "must be a whole number from 1 to 65535";
  if (port === 25) return "must not be 25 — a Worker cannot connect to port 25";
  return null;
}
