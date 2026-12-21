import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GUIDES, MOVED, NOT_YET_REWRITTEN, REWRITTEN, SHIPPED_LINKS } from "./docs-map.js";
import { anchors, headings, isExternal, links, PUBLIC_DOCS, read, resolve } from "./markdown.js";
import { REPO_ROOT, repoTextFiles } from "./repo-files.js";

/**
 * The README became short and its sections moved to topic guides under docs/. Every moved
 * section is where docs-map.ts says, no link in the published docs or in the code points to an old
 * README anchor that is gone (no stubs are kept: no version was released publicly with links to
 * them, owner 2026-12-03), and every documentation link the app shows resolves. Read from disk
 * (see repo-files.ts).
 */

const GUIDES_EXIST = GUIDES.every((guide) => existsSync(join(REPO_ROOT, guide)));
const README_SHORT = !NOT_YET_REWRITTEN.includes("README.md");

const readme = read("README.md");
const readmeAnchors = anchors(readme);
const readmeHeadings = new Set(headings(readme).map((h) => h.anchor));
/** The old README's anchors that the README no longer has. */
const gone = new Set(MOVED.map((row) => row.old).filter((old) => !readmeAnchors.has(old)));

/** Files whose code may link to the docs: the app, the Worker, shared code and the packages. */
const CODE = /^(?:web\/src|src|shared)\/|^packages\/[^/]+\/(?:src|bin)\//;

/** The README anchors a piece of code links to: `README.md#x`, `${REPO}#x` or the repository URL with `#x`. */
function readmeAnchorsIn(text: string): string[] {
  const pattern = /(?:README\.md|\$\{REPO\}|github\.com\/idhamsy\/StorageRelay)#([\w-]+)/g;
  return [...text.matchAll(pattern)].map((m) => m[1] as string);
}

/** The title anchor of a file (its first `#` heading), or "". */
const titleOf = (path: string): string => headings(read(path)).find((h) => h.level === 1)?.anchor ?? "";

/**
 * Does `text`, a part of `doc`, link to `path`? With an `anchor`, to that anchor (a link to the
 * file itself counts when the anchor is the file's title); with null, to any anchor or none.
 */
function linksTo(doc: string, text: string, path: string, anchor: string | null): boolean {
  return links(text).some((target) => {
    if (isExternal(target)) return false;
    const file = target.startsWith("#") ? doc : resolve(doc, target);
    if (file !== path) return false;
    if (anchor === null) return true;
    const found = target.includes("#") ? decodeURIComponent(target.slice(target.indexOf("#") + 1)) : "";
    return found === anchor || (found === "" && anchor === titleOf(path));
  });
}

/** The README section under the heading with this anchor: to the next heading of the same or a higher level. */
function readmeSection(anchor: string): string {
  const all = headings(readme);
  const index = all.findIndex((h) => h.anchor === anchor);
  const here = all[index];
  if (here === undefined) return "";
  const next = all.slice(index + 1).find((h) => h.level <= here.level);
  return readme
    .split("\n")
    .slice(here.line, next === undefined ? undefined : next.line - 1)
    .join("\n");
}

/** The app's documentation links in the code: `${REPO}/blob/main/<path>[#anchor]`, `${REPO}#anchor`, or the full URL. */
function codeLinks(): { where: string; path: string; anchor: string }[] {
  const found: { where: string; path: string; anchor: string }[] = [];
  const pattern = /(?:\$\{REPO\}|https:\/\/github\.com\/idhamsy\/StorageRelay)(?:\/blob\/main\/([^\s`"'#)]+))?(?:#([\w-]+))?/g;
  for (const [file, text] of repoTextFiles()) {
    if (!CODE.test(file)) continue;
    for (const m of text.matchAll(pattern)) {
      const path = m[1];
      const anchor = m[2];
      if (path === undefined && anchor === undefined) continue; // the repository itself, its issues or releases
      const line = text.slice(0, m.index).split("\n").length;
      found.push({ where: `${file}:${line}`, path: path ?? "README.md", anchor: anchor ?? "" });
    }
  }
  return found;
}

describe("the moved README sections", () => {
  it("the map has every old heading once", () => {
    expect(GUIDES).toHaveLength(8); // positive control: the eight guides of the plan
    expect(new Set(GUIDES).size).toBe(8);
    for (const file of REWRITTEN) expect(["README.md", ...GUIDES], file).toContain(file);
    expect(MOVED).toHaveLength(41); // positive control: the old README had 41 headings
    expect(new Set(MOVED.map((row) => row.old)).size).toBe(41);
    for (const row of MOVED) expect(["README.md", ...GUIDES], row.old).toContain(row.to);
  });

  it.skipIf(!README_SHORT)("no published doc and no code links to an old README anchor that is gone", () => {
    // Positive control: of the 41 old headings, only the title, "What has been tested", "Cost" and
    // "License" are still README headings ("Limits in this version" became "Limits", the pCloud
    // plan's Task 11 item 24, so its old anchor is gone too).
    expect(gone.size).toBe(37);
    const wrong: string[] = [];
    for (const doc of PUBLIC_DOCS) {
      for (const target of links(read(doc))) {
        if (isExternal(target) || !target.includes("#")) continue;
        const file = target.startsWith("#") ? doc : resolve(doc, target);
        if (file === "README.md" && gone.has(decodeURIComponent(target.slice(target.indexOf("#") + 1)))) wrong.push(`${doc}: ${target}`);
      }
    }
    let scanned = 0;
    for (const [file, text] of repoTextFiles()) {
      if (!CODE.test(file)) continue;
      scanned++;
      for (const anchor of readmeAnchorsIn(text)) if (gone.has(anchor)) wrong.push(`${file}: #${anchor}`);
    }
    expect(scanned).toBeGreaterThan(100); // positive control: the code was read
    expect(wrong).toEqual([]);
  });

  it.skipIf(!GUIDES_EXIST)("every section is in a published file under its anchor", () => {
    for (const guide of GUIDES) expect(PUBLIC_DOCS, guide).toContain(guide);
    for (const row of MOVED) expect(anchors(read(row.to)).has(row.anchor), `${row.to}#${row.anchor}`).toBe(true);
  });

  it.skipIf(!README_SHORT)("the README keeps no stub for an old anchor", () => {
    const stubs = [...readme.matchAll(/<a\s+id="([^"]+)"/g)].map((m) => m[1] as string);
    expect(stubs.filter((id) => MOVED.some((row) => row.old === id))).toEqual([]);
  });

  it.skipIf(!README_SHORT)("a README summary links to the guide its section moved to", () => {
    const summaries = MOVED.filter((row) => row.to !== "README.md" && readmeHeadings.has(row.old));
    expect(summaries.length).toBeGreaterThanOrEqual(2); // positive control: What has been tested, Cost
    const missing = summaries.filter((row) => !linksTo("README.md", readmeSection(row.old), row.to, null)).map((row) => row.old);
    expect(missing).toEqual([]);
    // "Limits in this version" is summed up under the heading "Limits" (the pCloud plan's Task 11, item 24).
    expect(readmeHeadings.has("limits-in-this-version")).toBe(false);
    expect(linksTo("README.md", readmeSection("limits"), "docs/limits.md", null)).toBe(true);
  });

  it.skipIf(!GUIDES_EXIST)("docs/deploy.md keeps the nine signing markers", () => {
    // The release steps update the lines marked <!-- signing: gpg --> when the signing method changes.
    expect(read("docs/deploy.md").match(/<!-- signing: gpg -->/g)).toHaveLength(9);
  });
});

describe("documentation links the app ships", () => {
  it("every shipped link resolves", () => {
    expect(SHIPPED_LINKS.length).toBeGreaterThanOrEqual(5);
    for (const link of SHIPPED_LINKS) {
      const where = `${link.version}: ${link.path}#${link.anchor}`;
      expect(PUBLIC_DOCS, where).toContain(link.path);
      expect(existsSync(join(REPO_ROOT, link.path)), where).toBe(true);
      if (link.anchor !== "") expect(anchors(read(link.path)).has(link.anchor), where).toBe(true);
    }
  });

  it("every documentation link in the code resolves and is in SHIPPED_LINKS", () => {
    const found = codeLinks();
    // Positive control: the Run page, Settings (three) and the Dropbox remote form.
    expect(found.length).toBeGreaterThanOrEqual(5);
    for (const link of found) {
      expect(PUBLIC_DOCS, link.where).toContain(link.path);
      if (link.anchor !== "") expect(anchors(read(link.path)).has(link.anchor), link.where).toBe(true);
      const listed = SHIPPED_LINKS.some((s) => s.path === link.path && s.anchor === link.anchor);
      expect(listed, `${link.where}: add ${link.path}#${link.anchor} to SHIPPED_LINKS ("unreleased")`).toBe(true);
    }
  });

  it("the helpers", () => {
    expect(anchors("# T\n\n<a id=\"x\"></a>\n\n## Two words\n").has("two-words")).toBe(true);
    expect(linksTo("README.md", "see [x](docs/a.md#b)", "docs/a.md", "b")).toBe(true);
    expect(linksTo("README.md", "see [x](docs/a.md#c)", "docs/a.md", "b")).toBe(false);
    // Any anchor, or none: the summary of a moved section may link the guide or one of its headings.
    expect(linksTo("README.md", "see [x](docs/a.md#c)", "docs/a.md", null)).toBe(true);
    expect(linksTo("README.md", "see [x](docs/a.md)", "docs/a.md", null)).toBe(true);
    expect(linksTo("README.md", "see [x](docs/b.md#c)", "docs/a.md", null)).toBe(false);
    // The code scan: each form a link to a README anchor takes in the code.
    expect(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a line of source code that holds a template literal
      readmeAnchorsIn("`${REPO}#one` `${REPO}/blob/main/README.md#two` https://github.com/idhamsy/StorageRelay#three docs/limits.md#four"),
    ).toEqual(["one", "two", "three"]);
  });
});
