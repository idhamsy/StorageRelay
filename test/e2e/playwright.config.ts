/**
 * The browser smoke test (pre-release Task 7): `npm run test:e2e` after `npm run build`, only
 * with CI set: in CI, or on a throwaway Linux machine or container (the launcher, serve.mjs,
 * exits unless CI is set). One worker, Chromium only, no retry.
 *
 * Chromium: when PW_CHROMIUM_PATH is set, that browser is launched (for a machine that cannot
 * download Playwright's build: install the distribution's package, then run, on Debian for
 * example, `PW_CHROMIUM_PATH=/usr/bin/chromium CI=1 npm run test:e2e`). Otherwise Playwright's
 * own Chromium, from `npx playwright install --with-deps chromium` (CI).
 *
 * The web server is the launcher: its /ready answers 200 only once both app instances are up and
 * the state file is written, so no spec starts against a server that is still booting.
 */
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

const chromiumPath = process.env.PW_CHROMIUM_PATH;

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  workers: 1,
  fullyParallel: false,
  retries: 0,
  reporter: "list",
  // A test waits for runs of the app to end: up to a few minutes on a slow machine.
  timeout: 240_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: "http://127.0.0.1:8799",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        ...(chromiumPath !== undefined && chromiumPath !== "" ? { launchOptions: { executablePath: chromiumPath } } : {}),
      },
    },
  ],
  webServer: {
    command: "node --experimental-strip-types test/e2e/serve.mjs",
    // The repository root (the default would be this folder).
    cwd: fileURLToPath(new URL("../..", import.meta.url)),
    url: "http://127.0.0.1:8797/ready",
    reuseExistingServer: false,
    timeout: 180_000,
    stdout: "pipe",
    stderr: "pipe",
    // SIGTERM first, so the launcher stops wrangler and the test SFTP server itself.
    gracefulShutdown: { signal: "SIGTERM", timeout: 15_000 },
  },
});
