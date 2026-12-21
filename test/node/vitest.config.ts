import { defineConfig } from "vitest/config";

// Node-side tests: the test SFTP server (test/fakes/fake-sftp.ts) checked against ssh2's own
// Client over node:net before any adapter uses it. The project root is this folder (as for
// ./test/web), so the include pattern is relative to it: it matches test/node/**/*.test.ts.
export default defineConfig({
  test: {
    name: "node",
    environment: "node",
    include: ["**/*.test.ts"],
    testTimeout: 30_000,
    // beforeAll generates the run's host and user keys (RSA 2048 among them).
    hookTimeout: 60_000,
  },
});
