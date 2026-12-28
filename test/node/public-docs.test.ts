import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MOVED } from "./docs-map.js";
import { anchors, isExternal, links, PUBLIC_DOCS, read, resolve, slug } from "./markdown.js";
import { REPO_ROOT } from "./repo-files.js";

/**
 * The published Markdown files stand on their own: every relative link points to a file that is
 * published too, every anchor exists in the file it points to, and no published doc names one
 * that is kept private (release steps, project status, plans, specs, spikes, agent notes).
 * Read from disk (see repo-files.ts); the list and the helpers are in markdown.ts.
 */

/** Folders whose files are published (a link may point to any existing file or folder in them). */
const PUBLISHED_FOLDERS = ["src", "web", "shared", "packages", "migrations", "vendor", "scripts", "test", ".github/workflows"];
/** Files at the repository root that are published besides the docs above. */
const PUBLISHED_ROOT_FILES = ["LICENSE", "package.json", "wrangler.jsonc", ".dev.vars.example", ".npmrc", "biome.jsonc", "tsconfig.test.json", "docs/images/video-still.jpg"];

/** Names of files that are not published: no published doc may name one. */
const UNPUBLISHED = ["RELEASE.md", "PROJECT-STATUS", "TODO.md", "CLAUDE.md", "docs/superpowers", "superpowers/", "docs/spikes"];

function isPublished(path: string): boolean {
  if (PUBLIC_DOCS.includes(path) || PUBLISHED_ROOT_FILES.includes(path)) return true;
  return PUBLISHED_FOLDERS.some((folder) => (path === folder || path.startsWith(`${folder}/`)) && existsSync(join(REPO_ROOT, path)));
}

const docs = new Map<string, string>(PUBLIC_DOCS.map((path): [string, string] => [path, read(path)]));

describe("published docs", () => {
  it("every published doc exists and is read", () => {
    for (const [path, text] of docs) expect(text.length, path).toBeGreaterThan(500);
  });

  it("a relative link points to a published file", () => {
    let checked = 0;
    const checkedIn = new Map<string, number>();
    const wrong: string[] = [];
    for (const [doc, text] of docs) {
      for (const target of links(text)) {
        if (isExternal(target) || target.startsWith("#")) continue;
        checked++;
        checkedIn.set(doc, (checkedIn.get(doc) ?? 0) + 1);
        const path = resolve(doc, target);
        if (!isPublished(path)) wrong.push(`${doc}: ${target}`);
      }
    }
    expect(checked).toBeGreaterThan(50); // positive control: the docs do link to each other
    // Per doc too: every published doc has a relative link, so one that yields none here was not
    // really read (an unclosed code fence, say, would hide the rest of the file from the scan).
    for (const doc of PUBLIC_DOCS) expect(checkedIn.get(doc) ?? 0, doc).toBeGreaterThan(0);
    expect(wrong).toEqual([]);
  });

  it("an anchor exists in the file it points to", () => {
    const anchorsOf = new Map<string, Set<string>>([...docs].map(([path, text]): [string, Set<string>] => [path, anchors(text)]));
    let checked = 0;
    const checkedIn = new Map<string, number>();
    const wrong: string[] = [];
    for (const [doc, text] of docs) {
      for (const target of links(text)) {
        if (isExternal(target) || !target.includes("#")) continue;
        const file = target.startsWith("#") ? doc : resolve(doc, target);
        const known = anchorsOf.get(file);
        if (known === undefined) continue; // an anchor in a source file (e.g. #L10) is not checked here
        checked++;
        checkedIn.set(doc, (checkedIn.get(doc) ?? 0) + 1);
        const anchor = decodeURIComponent(target.slice(target.indexOf("#") + 1));
        if (!known.has(anchor)) wrong.push(`${doc}: ${target}`);
      }
    }
    expect(checked).toBeGreaterThan(50); // positive control: the docs do link to anchors
    // Per doc too: every published doc but FORMAT.md (whose links go to the vector files, not to
    // a heading) links to a heading of a published doc, so each must yield at least one.
    for (const doc of PUBLIC_DOCS.filter((d) => d !== "docs/FORMAT.md")) {
      expect(checkedIn.get(doc) ?? 0, doc).toBeGreaterThan(0);
    }
    expect(wrong).toEqual([]);
  });

  it("only the README links to an old README section that moved to a guide", () => {
    // The other docs link the guide itself; the README keeps a summary or a stub for old links.
    const moved = new Set(MOVED.filter((row) => row.to !== "README.md").map((row) => row.old));
    expect(moved.size).toBe(38); // positive control: 41 old headings, 3 stay in the README alone
    const wrong: string[] = [];
    for (const [doc, text] of docs) {
      if (doc === "README.md") continue;
      for (const target of links(text)) {
        if (isExternal(target) || !target.includes("#")) continue;
        const file = target.startsWith("#") ? doc : resolve(doc, target);
        if (file === "README.md" && moved.has(decodeURIComponent(target.slice(target.indexOf("#") + 1)))) wrong.push(`${doc}: ${target}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("no published doc names an unpublished one", () => {
    // Positive control: the scan reads real text, and the README names a published doc by path.
    expect(docs.get("README.md")).toContain("docs/FORMAT.md");
    for (const [doc, text] of docs) {
      for (const name of UNPUBLISHED) expect(text, `${doc} names ${name}`).not.toContain(name);
    }
  });

  it('no published doc says "this version"', () => {
    // The product was never released before: its pages say what the app does, never what "this
    // version" does (the pCloud plan's Task 11, item 24; OQ-11). Case is ignored. The licence texts
    // of THIRD-PARTY-NOTICES.md are other projects' words, quoted as they are.
    expect("Limits in This Version").toMatch(/this version/i); // positive control: the pattern bites
    for (const [doc, text] of docs) {
      if (doc !== "THIRD-PARTY-NOTICES.md") expect(text, doc).not.toMatch(/this version/i);
    }
  });

  it("the helpers", () => {
    expect(links("[a](b.md#c) and `[x](y.md)`")).toEqual(["b.md#c"]);
    expect(slug("3.2 Plan 2: Worker, UI & `ALLOWED_EMAILS`")).toBe("32-plan-2-worker-ui--allowed_emails");
    // The anchor helper: a heading, a repeated heading, an HTML anchor, and a heading in code.
    const sample = "# Title\n\n## Verify\n\n### Verify\n\n<a id=\"key-names\"></a>\n\n```sh\n# not a heading\n```\n";
    expect([...anchors(sample)].sort()).toEqual(["key-names", "title", "verify", "verify-1"]);
    expect(links("[r]: ../x.md\n[l](y.md \"title\")")).toEqual(["y.md", "../x.md"]);
  });
});
