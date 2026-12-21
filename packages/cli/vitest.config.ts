import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // Tests run against the library source, never a stale dist build.
      "@storagerelay/crypto": fileURLToPath(new URL("../crypto/src/index.ts", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // The spawn tests run real child processes, and bin.test's beforeAll builds the CLI.
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
