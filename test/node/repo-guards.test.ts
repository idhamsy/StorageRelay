import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT, repoTextFiles } from "./repo-files.js";

/**
 * Repository guards read from disk (audit C, guard tests; B I8; C L-5). A Vite glob in the `web`
 * project cannot hold them: it skips some folders and loads some files as empty strings, so a
 * negative assertion there could pass on nothing. Every negative check below has a positive
 * control on the same text.
 */
const read = (path: string): string => readFileSync(join(REPO_ROOT, path), "utf8");

const gitignore = read(".gitignore");
const ci = read(".github/workflows/ci.yml");
const ciLines = ci.split(/\r?\n/);

/** The rules of a `.gitignore` text: no blank line, no comment; trailing spaces dropped, as git does. */
const gitignoreRules = (text: string): string[] =>
  text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line !== "" && !line.startsWith("#"));

/**
 * The body of a rule this matcher models for a file at the repository root: literals and `*`,
 * an optional leading `/`; null for anything else (`?`, `[`, `\`, a `/` inside, a directory-only
 * rule ending in `/`).
 */
function modelled(body: string): string | null {
  const name = body.startsWith("/") ? body.slice(1) : body;
  return /[?[\\/]/.test(name) || name === "" ? null : name;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether git ignores the root-level file `name` under `rules`: the last matching rule wins. */
function ignoredBy(rules: string[], name: string): boolean {
  let ignored = false;
  for (const rule of rules) {
    const negate = rule.startsWith("!");
    const body = modelled(negate ? rule.slice(1) : rule);
    // A rule outside the model only ignores more (a negation outside it fails the test below).
    if (body === null) continue;
    // `*` matches any run of characters but `/`; everything else is literal.
    const pattern = new RegExp(`^${body.split("*").map(escapeRegExp).join("[^/]*")}$`);
    if (pattern.test(name)) ignored = !negate;
  }
  return ignored;
}

/** The negations this matcher does not model: each could re-include a secret file unseen. */
const unmodelledNegations = (rules: string[]): string[] => rules.filter((rule) => rule.startsWith("!") && modelled(rule.slice(1)) === null);

/** The jobs of ci.yml by name, each with its own lines (from its key to the next job's key). */
function ciJobs(): Map<string, string[]> {
  const start = ciLines.indexOf("jobs:");
  expect(start).toBeGreaterThan(0);
  const jobs = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const line of ciLines.slice(start + 1)) {
    const name = /^ {2}([\w-]+):\s*$/.exec(line)?.[1];
    if (name !== undefined) {
      current = [];
      jobs.set(name, current);
    }
    current?.push(line);
  }
  return jobs;
}

/**
 * The inputs of the step whose `uses:` is line `at`: the `with:` block right after it (two columns
 * right of the step's `-`), trimmed; empty when the next line is not that `with:`.
 */
function checkoutInputs(at: number): string[] {
  const dash = (ciLines[at] ?? "").indexOf("-");
  if (ciLines[at + 1] !== `${" ".repeat(dash + 2)}with:`) return [];
  const inputs: string[] = [];
  for (const line of ciLines.slice(at + 2)) {
    if (line.trim() === "") continue;
    if (line.search(/\S/) <= dash + 2) break;
    inputs.push(line.trim());
  }
  return inputs;
}

describe("repository guards", () => {
  it(".gitignore keeps local secrets out of git", () => {
    // The matcher itself: literals and `*`, last match wins, negation, directory-only rules skipped.
    expect(ignoredBy([".env"], ".env")).toBe(true);
    expect(ignoredBy([".env"], ".env.local")).toBe(false);
    expect(ignoredBy([".env.*"], ".env.local")).toBe(true);
    expect(ignoredBy(["/.env"], ".env")).toBe(true);
    expect(ignoredBy(["*.log"], "a.log")).toBe(true);
    expect(ignoredBy(["coverage/"], "coverage")).toBe(false);
    expect(ignoredBy([".dev.vars.*", "!.dev.vars.example"], ".dev.vars.example")).toBe(false);
    expect(ignoredBy([".dev.vars.*", "!.dev.vars.example"], ".dev.vars.staging")).toBe(true);
    expect(ignoredBy([".env", "!.env"], ".env")).toBe(false);
    expect(ignoredBy(["!.env", ".env"], ".env")).toBe(true);
    expect(ignoredBy([".env", "!.env*"], ".env.local")).toBe(false);
    expect(unmodelledNegations(["!**/.env", "!.env?", "!a/b", "!x/", "!\\#x", "test/e2e/.tmp/", "!.dev.vars.example"])).toEqual([
      "!**/.env",
      "!.env?",
      "!a/b",
      "!x/",
      "!\\#x",
    ]);

    // The real file.
    expect(gitignore.split(/\r?\n/).length).toBeGreaterThan(5);
    const rules = gitignoreRules(gitignore);
    expect(unmodelledNegations(rules)).toEqual([]);
    for (const secret of [".dev.vars", ".dev.vars.staging", ".env", ".env.local", ".env.production"]) {
      expect(ignoredBy(rules, secret), secret).toBe(true);
    }
    // Positive controls: the committed example and the readme stay in git; a log file does not.
    expect(ignoredBy(rules, ".dev.vars.example")).toBe(false);
    expect(ignoredBy(rules, "README.md")).toBe(false);
    expect(ignoredBy(rules, "debug.log")).toBe(true);
  });

  it("ci.yml grants read-only permissions and holds no secret", () => {
    const permissions = ciLines.flatMap((line, i) => (/permissions:/.test(line) ? [i] : []));
    expect(permissions).toHaveLength(1);
    const at = permissions[0] ?? -1;
    expect(ciLines[at]).toBe("permissions:");
    // Every line under it, up to the next top-level key (a top-level comment does not end a YAML block).
    const granted: string[] = [];
    for (const line of ciLines.slice(at + 1)) {
      if (/^[^\s#]/.test(line)) break;
      if (line.trim() !== "" && !line.trim().startsWith("#")) granted.push(line);
    }
    expect(granted).toEqual(["  contents: read"]);

    // No secret, no token of any kind (GITHUB_TOKEN, id-token, …): ci.yml names neither word.
    expect(ci).not.toMatch(/secrets?\b/i);
    expect(ci).not.toMatch(/token/i);
    for (const banned of ["pull_request_target", "workflow_run"]) expect(ci.includes(banned), banned).toBe(false);

    expect(ciLines.filter((line) => /^["']?on["']?\s*:/.test(line))).toEqual(["on:"]);
    const on = ciLines.indexOf("on:");
    const block: string[] = [];
    for (const line of ciLines.slice(on + 1)) {
      if (/^\S/.test(line)) break;
      block.push(line);
    }
    const triggers = block.flatMap((line) => {
      const key = /^ {2}([^\s#][^:]*):/.exec(line)?.[1];
      return key === undefined ? [] : [key];
    });
    expect(triggers).toEqual(["push", "pull_request"]);
  });

  it("ci.yml pins every action to a full SHA, and the pins are the verified releases", () => {
    const uses = ciLines.filter((line) => /\buses["']?\s*:/.test(line));
    expect(uses.length).toBeGreaterThan(0);
    const pins = new Set<string>();
    for (const line of uses) {
      const m = /^\s*-\s+uses: ([\w.-]+\/[\w.-]+)@([0-9a-f]{40}) # (v\d+\.\d+\.\d+)$/.exec(line);
      expect(m, line).not.toBeNull();
      if (m !== null) pins.add(`${m[1]}@${m[2]} # ${m[3]}`);
    }
    // Verified with `git ls-remote` on 2026-11-15; a deliberate upgrade changes this list too.
    expect([...pins].sort()).toEqual([
      "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
      "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0",
    ]);
  });

  it("every checkout drops its credentials", () => {
    const jobs = ciJobs();
    expect([...jobs.keys()]).toEqual(["test", "e2e"]);
    const checkouts = ciLines.filter((line) => line.includes("actions/checkout@")).length;
    const dropped = ciLines.filter((line) => line.trim() === "persist-credentials: false").length;
    expect(checkouts).toBe(jobs.size);
    expect(dropped).toBe(jobs.size);
    for (const [name, lines] of jobs) {
      expect(lines.filter((line) => line.includes("actions/checkout@")), name).toHaveLength(1);
      expect(lines.filter((line) => line.trim() === "persist-credentials: false"), name).toHaveLength(1);
    }
    // Each one in the `with:` block of its own checkout step.
    for (const [i, line] of ciLines.entries()) {
      if (line.includes("actions/checkout@")) expect(checkoutInputs(i), line).toContain("persist-credentials: false");
    }
  });

  it("every job runs the dependency gate before npm ci", () => {
    const jobs = ciJobs();
    expect(jobs.size).toBe(2);
    for (const [name, lines] of jobs) {
      const step = (run: string): number => lines.findIndex((line) => line.trim() === `- run: ${run}`);
      const selfTest = step("node scripts/check-dep-age.mjs --self-test");
      const plain = step("node scripts/check-dep-age.mjs");
      const install = step("npm ci");
      expect(selfTest, `${name}: self-test`).toBeGreaterThanOrEqual(0);
      expect(plain, `${name}: plain run`).toBeGreaterThanOrEqual(0);
      expect(install, `${name}: npm ci`).toBeGreaterThanOrEqual(0);
      expect(selfTest, `${name}: self-test before npm ci`).toBeLessThan(install);
      expect(plain, `${name}: plain run before npm ci`).toBeLessThan(install);
    }
  });

  it("the guards above read a real file", () => {
    expect(ci.length).toBeGreaterThan(1_000);
    expect(readdirSync(join(REPO_ROOT, ".github/workflows")).sort(), "a new workflow needs the guards above").toEqual(["ci.yml"]);
    for (const must of ["jobs:", "test:", "e2e:"]) expect(ci, must).toContain(must);
  });

  it("web/src has exactly the subfolders the web glob guards check", () => {
    const folders = readdirSync(join(REPO_ROOT, "web/src"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(
      folders,
      "a new folder under web/src needs a positive control in test/web/text.test.ts, focus-guard.test.ts and job-form.test.ts",
    ).toEqual(["components", "pages"]);
  });

  it("the whole-tree scans read the tree", () => {
    const files = repoTextFiles();
    expect(files.size).toBeGreaterThan(200);
    for (const must of ["README.md", "src/index.ts", "web/src/components/ui.tsx", "test/node/repo-files.ts"]) {
      expect(files.get(must)?.length ?? 0, must).toBeGreaterThan(0);
    }
  });
});
