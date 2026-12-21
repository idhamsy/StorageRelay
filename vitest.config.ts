import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // packages/*, ./test/web (the SPA's pure modules) and ./test/node (the test SFTP server and the
    // checks that read repository files from disk, e.g. setup.css and the whole-tree guards)
    // run in Node; ./vitest.worker.config.ts (project "worker") runs inside workerd.
    // tools/*: the development repository's own tooling; a release tree has none.
    projects: ["packages/*", "./vitest.worker.config.ts", "./test/web", "./test/node", "tools/*"],
    // Every worker test file boots its own workerd runtime: oversubscribing the CPU is what made
    // tests overrun their timeouts. Half the cores locally, 2 on CI runners.
    maxWorkers: process.env.CI ? 2 : "50%",
  },
});
