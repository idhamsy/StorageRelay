import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { installHits, joinContinuations } from "./install-command.js";
import { REPO_ROOT, repoTextFiles } from "./repo-files.js";

/**
 * No user-facing text in the repository holds an install command for the unpublished CLI (the
 * pattern and why: ./install-command.ts; its own cases: test/web/no-unpublished-cli-install.test.ts).
 * The files are read from disk (./repo-files.ts), so CSS and every folder are really scanned.
 */
const USER_FACING = [
  /^(?:README\.md|CONTRIBUTING\.md|CHANGELOG\.md|\.dev\.vars\.example|package\.json|wrangler\.jsonc)$/,
  /^\.github\/workflows\/[^/]+\.yml$/,
  /^docs\/.+\.(?:md|html)$/,
  /^web\/.+\.(?:ts|tsx|html|css)$/,
  /^src\/.+\.ts$/,
  /^shared\/.+\.ts$/,
  /^scripts\/.+\.mjs$/,
  /^packages\/[^/]+\/package\.json$/,
  /^packages\/[^/]+\/(?:src|bin)\/.+\.(?:ts|js)$/,
  /^test\/e2e\/.+\.(?:ts|mjs)$/,
];

const files = [...repoTextFiles()].filter(([path]) => USER_FACING.some((pattern) => pattern.test(path)));

describe("no install command for the unpublished CLI in the repository's files", () => {
  it("scans the user-facing files", () => {
    const names = files.map(([path]) => path);
    expect(names.length).toBeGreaterThan(50);
    for (const must of [
      "README.md",
      "CONTRIBUTING.md",
      "CHANGELOG.md",
      ".dev.vars.example",
      "package.json",
      "wrangler.jsonc",
      ".github/workflows/ci.yml",
      "docs/SECURITY.md",
      "docs/FORMAT.md",
      "web/index.html",
      "web/src/pages/Settings.tsx",
      "web/src/styles.css",
      "src/auth/pages.ts",
      "shared/run-errors.ts",
      "scripts/check-dep-age.mjs",
      "packages/cli/package.json",
      "packages/cli/src/main.ts",
      "packages/cli/bin/storagerelay.js",
    ]) {
      expect(names, must).toContain(must);
    }
    // The internal docs are scanned too wherever they exist (they are not part of a release tree).
    if (existsSync(join(REPO_ROOT, "docs/superpowers"))) {
      expect(names).toContain("docs/superpowers/specs/2026-11-04-edgecrypt-sync-design.md");
    }
    // Read as written: a CSS file is not an empty string here (it was under Vite's `?raw`).
    expect(new Map(files).get("web/src/styles.css")).toContain("--color-");
    // Once the smoke tests exist, they are scanned too.
    if (existsSync(join(REPO_ROOT, "test/e2e"))) {
      expect(names.some((name) => name.startsWith("test/e2e/"))).toBe(true);
    }
  });

  it("finds none (recovery builds the CLI from source, see docs/recovery.md)", () => {
    // Each file is scanned twice: as written, and with every backslash-continued line joined
    // (a joined hit's line number counts joined lines).
    const hits = files.flatMap(([name, text]) => [
      ...installHits(name, text),
      ...installHits(name, joinContinuations(text), " (joined)"),
    ]);
    expect(hits).toEqual([]);
  });
});
