/**
 * What the launcher (serve.mjs) hands the specs: test/e2e/.tmp/state.json, and `sftpControl`,
 * the specs' way to the test SFTP server. The specs run in Playwright's process, the server in
 * the launcher's, so the control API on the launcher's port is the only way to seed, reset or
 * dump it. The keys of the app instance are not in the state file, by design.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type SftpServer = "main" | "plain" | "gcm";

/** A seeded source file: absolute path on the test SFTP server, its bytes, its mtime (whole seconds). */
export interface SeedFile {
  path: string;
  base64: string;
  mtime: number;
}

export interface E2EState {
  /** The app instance (dev bypass on, on loopback). */
  appUrl: string;
  /** The closed instance: no var set, every page is the 503 setup page. */
  closedUrl: string;
  /** The launcher's own port: /ready and the test SFTP server's control API. */
  controlUrl: string;
  controlPort: number;
  sftp: { host: string; port: number; hostKeySha256: string; hostKeyType: string; user: string; password: string };
  /** `home`: the account's home folder (a remote with no folder lands there); `src`, `dst`: the job's folders under it. */
  seed: { home: string; src: string; dst: string; files: SeedFile[] };
}

/** `GET /__dump` of the test SFTP server. */
export interface SftpDump {
  files: Array<{ path: string; size: number; sha256: string; mtime: number }>;
  dirs: string[];
}

const STATE_PATH = fileURLToPath(new URL("./.tmp/state.json", import.meta.url));

export function readState(): E2EState {
  return JSON.parse(readFileSync(STATE_PATH, "utf8")) as E2EState;
}

/** The seeded file whose path ends with `/<name>` (e.g. "docs/c.bin"). */
export function seedFile(state: E2EState, name: string): SeedFile {
  const file = state.seed.files.find((f) => f.path.endsWith(`/${name}`));
  if (file === undefined) throw new Error(`no seeded file ${name}`);
  return file;
}

/**
 * Calls the test SFTP server's control API through the launcher: `op` is the endpoint with its
 * query, if any (`__dump?prefix=…`); GET without a body, POST with one. Throws on any non-2xx.
 */
export async function sftpControl(server: SftpServer, op: string, body?: unknown): Promise<unknown> {
  const state = readState();
  const res = await fetch(`${state.controlUrl}/${server}/${op}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`sftpControl ${server}/${op}: ${res.status} ${text}`);
  return text === "" ? null : (JSON.parse(text) as unknown);
}
