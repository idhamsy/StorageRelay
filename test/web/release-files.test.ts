import { describe, expect, it } from "vitest";
import { VERSION } from "../../src/version.js";

/**
 * The release files (docs/SECURITY.md, CHANGELOG.md, CONTRIBUTING.md) and the workspace
 * packages' `private` flag. Vite inlines the files at test time. The removal of the old design
 * mockups folder is checked in test/node/release-tree.test.ts (it reads the whole tree from disk).
 */
const raw = (files: Record<string, unknown>): Record<string, string> => files as Record<string, string>;
const one = (files: Record<string, unknown>): string => {
  const [text] = Object.values(raw(files));
  if (text === undefined) throw new Error("file not found");
  return text;
};

const packages = raw(
  import.meta.glob(["../../packages/cli/package.json", "../../packages/crypto/package.json"], {
    query: "?raw",
    import: "default",
    eager: true,
  }),
);
const security = one(import.meta.glob("../../docs/SECURITY.md", { query: "?raw", import: "default", eager: true }));
const changelog = one(import.meta.glob("../../CHANGELOG.md", { query: "?raw", import: "default", eager: true }));
const contributing = one(import.meta.glob("../../CONTRIBUTING.md", { query: "?raw", import: "default", eager: true }));

/** Every email-like string in `text`, except a `noreply@` address. */
const emailAddresses = (text: string): string[] =>
  [...text.matchAll(/[\w.+-]+@[\w-]+\.[\w.]+/g)].map((m) => m[0]).filter((a) => !/^noreply@/i.test(a));

describe("release files", () => {
  it("both workspace packages are private and keep version 0.1.1", () => {
    const names = Object.keys(packages).sort();
    expect(names).toEqual(["../../packages/cli/package.json", "../../packages/crypto/package.json"]);
    for (const [name, text] of Object.entries(packages)) {
      const pkg = JSON.parse(text) as { private?: unknown; version?: unknown };
      expect(pkg.private, name).toBe(true);
      expect(pkg.version, name).toBe("0.1.1");
      expect(pkg.version, name).toBe(VERSION);
      // Another version would not link to the workspace: npm would look in the public registry.
      const { dependencies } = pkg as { dependencies?: Record<string, string> };
      for (const [dep, range] of Object.entries(dependencies ?? {})) {
        if (dep.startsWith("@storagerelay/")) expect(range, dep).toBe(VERSION);
      }
    }
  });

  it("SECURITY.md names GitHub private reporting, has the seven sections, and holds no email address", () => {
    expect(security).toContain("**Report a vulnerability**");
    expect(security).toContain("https://github.com/idhamsy/StorageRelay/security/advisories/new");
    const sections = [...security.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
    expect(sections).toEqual([
      "Reporting a vulnerability",
      "Supported versions",
      'What "zero knowledge" means here',
      "What the app relies on",
      "Out of scope",
      "Verifying a release",
      "Dependencies",
    ]);
    // The lines that change if the owner signs tags with an SSH key instead of GPG are marked.
    expect(security).toContain("<!-- signing: gpg -->");
    expect(emailAddresses(security)).toEqual([]);
  });

  it("CHANGELOG.md and CONTRIBUTING.md hold no email address either", () => {
    expect(changelog.length).toBeGreaterThan(0);
    expect(contributing.length).toBeGreaterThan(0);
    expect(emailAddresses(changelog), "CHANGELOG.md").toEqual([]);
    expect(emailAddresses(contributing), "CONTRIBUTING.md").toEqual([]);
  });

  it("CHANGELOG.md has an entry for the app's version", () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    const heading = `## [${VERSION}] - `;
    const lines = changelog.split("\n").filter((line) => line.startsWith(heading));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^## \[\d+\.\d+\.\d+\] - (?:unreleased|\d{4}-\d{2}-\d{2})$/);
  });

  it("CONTRIBUTING.md names the 14-day rule, ignore-scripts and the four commands", () => {
    expect(contributing).toMatch(/14 days/);
    expect(contributing).toContain("npm run check:deps");
    expect(contributing).toContain("ignore-scripts=true");
    for (const command of ["npm run typecheck", "npm test", "npm run lint", "npm run build"]) {
      expect(contributing, command).toContain(command);
    }
  });
});
