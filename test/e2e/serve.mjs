// The Playwright smoke test's server (pre-release Task 7, ruling R5). Started by
// test/e2e/playwright.config.ts as its webServer:
//
//   node --experimental-strip-types test/e2e/serve.mjs
//
// It runs ONLY with CI set (exits with code 2 otherwise): in CI, or on a throwaway Linux machine
// or container, never on a developer's everyday machine, and only on 127.0.0.1 (the HOST
// constant; no flag or variable changes it). It refuses to start when a .dev.vars or .env file
// sits in the repository root: wrangler would read it, and a CI runner or throwaway machine never
// has one.
//
// What it starts, all on 127.0.0.1:
// - the test SFTP server (test/fakes/fake-sftp.ts), in this process, seeded with e2e/src (four
//   files) and an empty e2e/dst under the password account's home folder;
// - on port 8797, a small HTTP server: GET /ready (200 once both app instances answer and the
//   state file is written, 503 before), and the test SFTP server's control API under
//   /<main|plain|gcm>/__dump, __seed, __reset and the rest, as test/fakes/run-fake-sftp.mjs
//   serves it. The specs run in Playwright's process: this API is their only way in;
// - `wrangler dev` "app" on port 8799, with DEV_BYPASS_ACCESS and ALLOW_LOCAL_HTTP passed as
//   `--var` of that process only, and two random keys (MASTER_KEY, APP_SECRET) made here per run;
// - `wrangler dev` "closed" on port 8798 with no `--var` at all: every page is the 503 setup page.
//
// test/e2e/.tmp/state.json gets the SFTP port, host-key fingerprint, user and password (fixed
// test values of the fake), the seeded files, the control port and the two base URLs. The keys
// are never written anywhere: not to the state file, not to the logs (wrangler's output goes to
// test/e2e/.tmp/app.log and closed.log with every line that holds a piece of either key, or
// names MASTER_KEY or APP_SECRET, dropped; wrangler's own debug log goes to .tmp/wrangler-logs,
// which is deleted when this process stops).
//
// Chromium: the config uses process.env.PW_CHROMIUM_PATH as the browser when it is set (for
// example a Linux distribution's chromium package), Playwright's own download otherwise (CI).

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

/** The only address anything here binds or names. Not configurable, on purpose (R5). */
const HOST = "127.0.0.1";
const CONTROL_PORT = 8797;
const CLOSED_PORT = 8798;
const APP_PORT = 8799;
const APP_INSPECTOR_PORT = 9230;
const CLOSED_INSPECTOR_PORT = 9231;
/** Below the config's webServer timeout (180 s), so a slow start is reported here, with the log. */
const START_TIMEOUT_MS = 170_000;
const TAIL_LINES = 40;

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const TMP = join(ROOT, "test/e2e/.tmp");
const WRANGLER = join(ROOT, "node_modules/wrangler/bin/wrangler.js");

/** The password account's home (test/fakes/fake-sftp.ts): a remote with no folder lands here. */
const HOME = "/home/test";
const SRC = "e2e/src";
const DST = "e2e/dst";
/** One fixed mtime for every seeded file, so a file seeded again later is unchanged for a run. */
const SEED_MTIME = 1_767_225_600;

function refuse(message) {
  console.error(`e2e: ${message}`);
  process.exit(2);
}

// ------------------------------------------------------------------------------- preconditions

const ci = process.env.CI;
if (ci === undefined || ci === "" || ci === "0" || ci.toLowerCase() === "false") {
  refuse("the smoke test runs only with CI set: in CI, or on a throwaway machine or container");
}
// .dev.vars and .env, and their per-environment or .local variants; the committed
// .dev.vars.example is a template wrangler never reads.
const localSettings = readdirSync(ROOT).filter(
  (name) => /^\.(dev\.vars|env)(\..+)?$/.test(name) && !name.endsWith(".example"),
);
if (localSettings.length > 0) {
  refuse(`${localSettings.join(", ")} in the repository root: wrangler would read it; the smoke test runs without one`);
}
// The app serves the UI from the Worker's bundle: a stub, or a module older than dist/client, would
// test something else than what is in the repository.
const uiEmbedded =
  existsSync(join(ROOT, "dist/client")) &&
  spawnSync(process.execPath, [join(ROOT, "scripts/embed-ui.mjs"), "--check"], { stdio: "ignore" }).status === 0;
if (!uiEmbedded) refuse("the web UI is not built into the Worker: run npm run build first");
if (!existsSync(WRANGLER)) refuse("wrangler is not installed: run npm ci first");

rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });

// ------------------------------------------------------------------------------- keys and logs

/** Random per run, never printed or written: they exist only in this process and wrangler's arguments. */
const MASTER_KEY = randomBytes(32).toString("base64");
const APP_SECRET = randomBytes(32).toString("base64");

/** Every 8-character piece of either key: a line that holds one is dropped, even if wrangler shortened or wrapped the value. */
const KEY_PIECES = [MASTER_KEY, APP_SECRET].flatMap((key) => {
  const pieces = [];
  for (let i = 0; i + 8 <= key.length; i++) pieces.push(key.slice(i, i + 8));
  return pieces;
});
const keepLine = (line) => !/MASTER_KEY|APP_SECRET/.test(line) && !KEY_PIECES.some((piece) => line.includes(piece));

/** name → { stream, tail }: the filtered log file and its last TAIL_LINES lines. */
const logs = new Map();
/** Set while stopping: a line that arrives after the files are closed is dropped, not written. */
let logsClosed = false;
function log(name) {
  let entry = logs.get(name);
  if (entry === undefined) {
    entry = { stream: createWriteStream(join(TMP, `${name}.log`), { flags: "a" }), tail: [] };
    logs.set(name, entry);
  }
  return entry;
}
function writeLine(name, line) {
  if (logsClosed || !keepLine(line)) return;
  const entry = log(name);
  entry.stream.write(`${line}\n`);
  entry.tail.push(line);
  if (entry.tail.length > TAIL_LINES) entry.tail.shift();
}
function printTail(name) {
  const entry = logs.get(name);
  console.error(`e2e: last ${TAIL_LINES} lines of test/e2e/.tmp/${name}.log (filtered):`);
  for (const line of entry?.tail ?? []) console.error(`  ${line}`);
}

// ------------------------------------------------------------------------------- child processes

const WRANGLER_LOGS = join(TMP, "wrangler-logs");
/** No settings file, no process env and no metrics reach wrangler; its debug log stays in .tmp. */
const CHILD_ENV = {
  ...process.env,
  CI: "true",
  CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
  CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
  WRANGLER_SEND_METRICS: "false",
  WRANGLER_LOG_PATH: WRANGLER_LOGS,
  NO_COLOR: "1",
  FORCE_COLOR: "0",
};

const children = new Set();

/** Runs wrangler with `args`; its stdout and stderr go, filtered, to `<logName>.log`. */
function wrangler(logName, args) {
  const child = spawn(process.execPath, [WRANGLER, ...args], { cwd: ROOT, env: CHILD_ENV, stdio: ["ignore", "pipe", "pipe"] });
  children.add(child);
  child.on("exit", () => children.delete(child));
  // A fixed text only: Node's spawn error carries the arguments, and with them the keys.
  child.on("error", () => void fail(`wrangler (${logName}) could not be started or signalled`, logName));
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY }).on("line", (line) => writeLine(logName, line));
  }
  return child;
}

const exitOf = (child) =>
  child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve(child.exitCode)
    : new Promise((done) => child.once("exit", (code) => done(code)));

function killAll(signal) {
  for (const child of children) {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  }
}

// ------------------------------------------------------------------------------- shutdown

let fake = null;
let ready = false;
let stopping = false;

/** Stops everything and exits; a second call waits for the first one's exit. */
async function stop(code) {
  if (stopping) return new Promise(() => undefined);
  stopping = true;
  const pending = [...children].map(exitOf);
  killAll("SIGTERM");
  await Promise.race([Promise.all(pending), new Promise((done) => setTimeout(done, 8_000))]);
  killAll("SIGKILL");
  // Before anything that can hang: Playwright SIGKILLs this process once its grace period ends.
  rmSync(WRANGLER_LOGS, { recursive: true, force: true });
  controlServer.close();
  if (fake !== null) await Promise.race([fake.close().catch(() => undefined), new Promise((done) => setTimeout(done, 3_000))]);
  logsClosed = true;
  await Promise.all([...logs.values()].map(({ stream }) => new Promise((done) => stream.end(done))));
  process.exit(code);
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => void stop(0));
process.on("exit", () => {
  killAll("SIGKILL");
  rmSync(WRANGLER_LOGS, { recursive: true, force: true });
});

async function fail(message, logName) {
  console.error(`e2e: ${message}`);
  if (logName !== undefined) printTail(logName);
  await stop(1);
}

// ------------------------------------------------------------------------------- control server

/** /ready, and the test SFTP server's control API forwarded to `fake.control` as run-fake-sftp.mjs does. */
const controlServer = createServer(async (req, res) => {
  try {
    const path = (req.url ?? "/").split("?")[0];
    if (path === "/ready") {
      res.writeHead(ready ? 200 : 503, { "content-type": "text/plain" });
      res.end(ready ? "ready" : "starting");
      return;
    }
    if (fake === null) {
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("starting");
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const method = req.method ?? "GET";
    const request = new Request(`http://sftp.fake.test${req.url ?? "/"}`, {
      method,
      headers: { "content-type": "application/json" },
      body: method === "GET" || method === "HEAD" ? undefined : Buffer.concat(chunks),
    });
    const response = await fake.control(request);
    res.writeHead(response.status, { "content-type": response.headers.get("content-type") ?? "application/json" });
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (err) {
    console.error(err);
    res.writeHead(500, { "content-type": "text/plain" });
    res.end("internal error (see this server's log)");
  }
});

try {
  await new Promise((done, reject) => {
    controlServer.once("error", reject);
    controlServer.listen(CONTROL_PORT, HOST, () => done(undefined));
  });
} catch (err) {
  await fail(`port ${CONTROL_PORT} on ${HOST} is not free (${err instanceof Error ? err.message : String(err)})`);
}

// ------------------------------------------------------------------------------- test SFTP server

// Imported only now: nothing of the fake loads before the checks above have passed.
const { FAKE_SFTP_PASSWORD, FAKE_SFTP_PASSWORD_USER, startFakeSftp } = await import("../fakes/fake-sftp.ts");
fake = await startFakeSftp();
const main = fake.servers.main;

const seedFiles = [
  { name: "a.txt", data: Buffer.from("alpha: the file that stays\n") },
  { name: "docs/b.txt", data: Buffer.from("bravo\n") },
  { name: "docs/c.bin", data: randomBytes(4096) },
  { name: "Report.txt", data: Buffer.from("report\n") },
].map(({ name, data }) => ({ path: `${HOME}/${SRC}/${name}`, base64: data.toString("base64"), mtime: SEED_MTIME }));

const seeded = await fake.control(
  new Request("http://sftp.fake.test/main/__seed", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ files: seedFiles, dirs: [`${HOME}/${DST}`] }),
  }),
);
if (!seeded.ok) await fail(`seeding the test SFTP server failed: ${await seeded.text()}`);

const appUrl = `http://${HOST}:${APP_PORT}`;
const closedUrl = `http://${HOST}:${CLOSED_PORT}`;
const state = {
  appUrl,
  closedUrl,
  controlUrl: `http://${HOST}:${CONTROL_PORT}`,
  controlPort: CONTROL_PORT,
  sftp: {
    host: HOST,
    port: main.port,
    hostKeySha256: main.hostKeySha256,
    hostKeyType: main.hostKeyType,
    // Fixed test values of the fake (test/fakes/fake-sftp.ts), never a real credential.
    user: FAKE_SFTP_PASSWORD_USER,
    password: FAKE_SFTP_PASSWORD,
  },
  seed: { home: HOME, src: SRC, dst: DST, files: seedFiles },
};
writeFileSync(join(TMP, "state.json"), `${JSON.stringify(state, null, 2)}\n`);

// ------------------------------------------------------------------------------- wrangler

const migrated = await exitOf(
  wrangler("app", ["d1", "migrations", "apply", "DB", "--local", "--persist-to", "test/e2e/.tmp/app"]),
);
if (migrated !== 0) await fail("wrangler d1 migrations apply failed", "app");

const app = wrangler("app", [
  "dev",
  "--ip", HOST,
  "--port", String(APP_PORT),
  "--inspector-port", String(APP_INSPECTOR_PORT),
  "--persist-to", "test/e2e/.tmp/app",
  "--var", "DEV_BYPASS_ACCESS:true",
  "--var", "ALLOW_LOCAL_HTTP:true",
  "--var", `MASTER_KEY:${MASTER_KEY}`,
  "--var", `APP_SECRET:${APP_SECRET}`,
]);
const closed = wrangler("closed", [
  "dev",
  "--ip", HOST,
  "--port", String(CLOSED_PORT),
  "--inspector-port", String(CLOSED_INSPECTOR_PORT),
  "--persist-to", "test/e2e/.tmp/closed",
]);

/** True when `url` answers with `status` (any other answer, or none, is "not yet"). */
async function answers(url, status) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3_000) });
    await res.arrayBuffer();
    return res.status === status;
  } catch {
    return false;
  }
}

const deadline = Date.now() + START_TIMEOUT_MS;
let appUp = false;
let closedUp = false;
while (!(appUp && closedUp)) {
  if (app.exitCode !== null || app.signalCode !== null) await fail("wrangler dev (app) exited during start-up", "app");
  if (closed.exitCode !== null || closed.signalCode !== null) await fail("wrangler dev (closed) exited during start-up", "closed");
  if (Date.now() > deadline) {
    if (!appUp) printTail("app");
    if (!closedUp) printTail("closed");
    await fail(`wrangler dev not up after ${START_TIMEOUT_MS / 1000} s (app ${appUp ? "up" : "down"}, closed ${closedUp ? "up" : "down"})`);
  }
  // The app answers through the dev bypass; the closed instance only with its 503 setup answer.
  appUp = appUp || (await answers(`${appUrl}/api/health`, 200));
  closedUp = closedUp || (await answers(`${closedUrl}/api/health`, 503));
  if (!(appUp && closedUp)) await new Promise((done) => setTimeout(done, 500));
}

ready = true;
console.log(`e2e: ready: app ${appUrl}, closed ${closedUrl}, test SFTP server port ${main.port}, control ${state.controlUrl}`);
