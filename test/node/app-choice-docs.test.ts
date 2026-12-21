import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { PUBLIC_DOCS } from "./markdown.js";
import { REPO_ROOT } from "./repo-files.js";

/**
 * The connect form's app choice in the pages people read (plan 2026-11-29-pcloud-api, 10.11).
 * The form says "Use the app of another remote" and labels its select "App used by"; every
 * Markdown page the public export carries says the same, and no such page holds "existing
 * remote" at all (the owner's rule: the product was never released, so nothing reads as a change
 * from an earlier version). Read with every run of white space as one space, so a name split over
 * two lines is found. Read from disk (see repo-files.ts).
 *
 * The pages: the published docs (markdown.ts) and every page under docs/providers/, the export's
 * own rule (tools/export-public: its list of published docs plus that folder). Where the export
 * tool exists (it is not part of a published tree), a test checks that its own classification
 * carries exactly these pages and keeps every other Markdown file at the root and under docs/
 * private; there too the README fact gate's "before" fixture, which is never edited, keeps the
 * old name. The internal records are not exported and name the label as it was on that day.
 */

/** Every Markdown file at the root and under docs/, as a path from the root. */
function markdownCandidates(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(join(REPO_ROOT, dir), { withFileTypes: true })) {
      const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (dir !== "" || entry.name === "docs") walk(path);
      } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        found.push(path);
      }
    }
  };
  walk("");
  return found.sort();
}

const providerPages = readdirSync(join(REPO_ROOT, "docs/providers"))
  .filter((name) => /\.md$/.test(name))
  .map((name) => `docs/providers/${name}`);

/** The Markdown pages the public export carries. */
const exported = [...new Set([...PUBLIC_DOCS, ...providerPages])].sort();

const folded = (path: string) => readFileSync(join(REPO_ROOT, path), "utf8").replace(/\s+/g, " ");

const NEW_NAME = "Use the app of another remote";
/** The pages that name the choice. */
const NAMING_PAGES = [
  "docs/providers.md",
  "docs/providers/gdrive.md",
  "docs/providers/onedrive.md",
  "docs/providers/dropbox.md",
  "docs/providers/pcloud.md",
  "docs/limits.md",
  "CHANGELOG.md",
];

const EXPORTER = join(REPO_ROOT, "tools/export-public/export-public.mjs");
const FIXTURE = "tools/readme-facts/README.before.md";

interface Exporter {
  classify(path: string): string;
  markdownViolations(paths: string[]): string[];
}

describe("the app choice's words in the exported pages (10.11)", () => {
  it("the pages (positive control)", () => {
    for (const must of [
      "README.md",
      "CHANGELOG.md",
      "CONTRIBUTING.md",
      "docs/SECURITY.md",
      "docs/tested.md",
      "docs/limits.md",
      "docs/providers.md",
      "docs/providers/gdrive.md",
      "docs/providers/onedrive.md",
      "docs/providers/dropbox.md",
    ]) {
      expect(exported, must).toContain(must);
    }
    for (const path of exported) expect(folded(path).length, path).toBeGreaterThan(200);
  });

  it.skipIf(!existsSync(EXPORTER))("the export's own classification carries exactly these pages and keeps the other Markdown files private", async () => {
    const exporter = (await import(pathToFileURL(EXPORTER).href)) as Exporter;
    const candidates = markdownCandidates();
    const carried = candidates.filter((path) => exporter.classify(path) === "publish" && exporter.markdownViolations([path]).length === 0);
    expect(carried).toEqual(exported);
    const kept = candidates.filter((path) => !carried.includes(path));
    expect(kept.length).toBeGreaterThan(0);
    for (const path of kept) expect(exporter.classify(path), path).toBe("private");
  });

  it("no exported page holds “existing remote” (white space folded), nor the old label “App of” in bold", () => {
    for (const path of exported) {
      const text = folded(path);
      expect(text, path).not.toMatch(/existing remote/i);
      expect(text, path).not.toContain("**App of**");
    }
  });

  it("each page that names the choice holds its name, and the two guides with the select name its label", () => {
    for (const path of NAMING_PAGES) {
      expect(exported, path).toContain(path);
      expect(folded(path).replaceAll("**", ""), path).toContain(NEW_NAME);
    }
    for (const path of ["docs/providers/gdrive.md", "docs/providers/onedrive.md"]) expect(folded(path), path).toContain("**App used by**");
  });

  it.skipIf(!existsSync(join(REPO_ROOT, FIXTURE)))("left as it is: the fact gate's fixture keeps the old name", () => {
    // The README as it stood before it was split; never edited, never exported.
    expect(folded(FIXTURE)).toContain("Use the app of an existing remote");
  });
});
