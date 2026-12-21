import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The memory of pCloud listings (the pCloud plan of 2026-11-29, 10.16): a project of its own,
// which the root vitest.config.ts does not list, so no suite run and no CI run ever starts it.
// Run only by hand, as the test's header says. Not typechecked: outside every tsconfig project;
// lint only.
//
// Node, not workerd: the pool's workerd gives a test no way to read its heap and is not known to
// hold an isolate to 128 MB. One fork, given the heap limit SR_HEAP_MB (default 4096: no limit
// that matters, for the baseline), `--expose-gc` for the baseline's collection, and the smallest
// young generation V8 allows, which the old-space limit does not count (`--max-semi-space-size`).
// Vitest 4: `execArgv` is the fork's Node flags (it replaced `poolOptions.forks.execArgv`).
const heapMb = Number(process.env.SR_HEAP_MB ?? "4096");

export default defineConfig({
  resolve: {
    // src/providers/http.ts imports `env` from the Workers runtime; Node has no such module.
    alias: { "cloudflare:workers": fileURLToPath(new URL("./cloudflare-workers-stub.ts", import.meta.url)) },
  },
  test: {
    name: "measure",
    root: fileURLToPath(new URL(".", import.meta.url)),
    include: ["pcloud-listing-memory.test.ts"],
    environment: "node",
    pool: "forks",
    maxWorkers: 1,
    fileParallelism: false,
    execArgv: [`--max-old-space-size=${heapMb}`, "--expose-gc", "--max-semi-space-size=1"],
    testTimeout: 600_000,
  },
});
