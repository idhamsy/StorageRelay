import { describe, expect, it } from "vitest";
import { repoTextFiles } from "./repo-files.js";

/**
 * The old design mockups folder was removed before v0.1.0 (it is in git history). Only history
 * files may still name it. The files are read from disk (./repo-files.ts), so every folder and
 * every CSS file is really scanned.
 */
const files = repoTextFiles();
// Built from parts so this file never matches itself.
const MOCKUPS = "ui-" + "mockups";
const history = (path: string): boolean => path === "docs/PROJECT-STATUS.md" || path.startsWith("docs/superpowers/");

describe("release tree", () => {
  it("the mockups folder is gone and nothing but history files names it", () => {
    const names = [...files.keys()];
    expect(names.length).toBeGreaterThan(100);
    for (const must of [
      "README.md",
      "docs/FORMAT.md",
      "src/index.ts",
      "web/src/styles.css",
      "web/public/favicon.svg",
      "test/web/text.test.ts",
      "test/node/release-tree.test.ts",
      "packages/cli/package.json",
    ]) {
      expect(names, must).toContain(must);
    }
    expect(files.get("web/src/styles.css")).toContain("Design tokens");
    expect(names.filter((name) => name.startsWith(`docs/${MOCKUPS}/`))).toEqual([]);
    const hits = [...files].filter(([name, text]) => !history(name) && text.includes(MOCKUPS)).map(([name]) => name);
    expect(hits).toEqual([]);
  });
});
