import { defineConfig } from "vitest/config";

// The SPA's pure modules (api client, remote form logic), tested in Node with a stubbed fetch.
export default defineConfig({
  test: {
    name: "web",
    environment: "node",
    include: ["**/*.test.ts"],
  },
});
