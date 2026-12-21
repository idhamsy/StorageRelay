import { describe, expect, it } from "vitest";
import { DOCUMENTED_MESSAGES, OPTION_LABEL } from "../../shared/item-messages.js";
import { read, section } from "./markdown.js";

/**
 * The Limits guide (docs/limits.md) documents every item and run message of
 * shared/item-messages.ts (spec 2026-11-17 goal 9), explains the "Encode special names" option,
 * and the CHANGELOG's first release reads as one. Read from disk (see repo-files.ts), as
 * preset-docs.test.ts does. A section runs to the next heading of the same or a higher level,
 * so a sub-heading added inside one cannot cut its table or its texts out.
 */
const limits = read("docs/limits.md");
const changelog = read("CHANGELOG.md");

describe("documented limits", () => {
  it("the Limits guide's table holds every message", () => {
    const heading = "## Names and files the app cannot copy";
    expect(limits.split("\n")).toContain(heading);
    const table = section(limits, heading);
    expect(DOCUMENTED_MESSAGES.length).toBeGreaterThan(30);
    for (const message of DOCUMENTED_MESSAGES) expect(table, message).toContain(message);
  });

  it("the Limits guide explains the option and the escape characters, in its own section", () => {
    expect(OPTION_LABEL).toBe("Encode special names");
    const heading = `## ${OPTION_LABEL}`;
    expect(limits.split("\n")).toContain(heading);
    const option = section(limits, heading);
    for (const text of ["Encode special names", "‛", "／", "U+201B", "Turning the option on or off", "Restoring"]) {
      expect(option, text).toContain(text);
    }
  });

  it("the Using guide quotes the mirror's seen_mismatch warning exactly as the code has it", () => {
    // Read from the source, not imported: src/engine/mirror.ts pulls in Worker-only modules.
    const source = read("src/engine/mirror.ts");
    const warning = /\n\s*seen_mismatch:\s*\n\s*"([^"]+)",/.exec(source)?.[1];
    expect(warning).toMatch(/^mirror deletions skipped: /); // positive control: the string was found
    expect(read("docs/using.md").replace(/\s+/g, " ")).toContain(warning ?? "");
  });

  it("the Using guide quotes the mirror's NOT_DELETED_SHARED exactly as the code has it (plan 2026-12-04 Ruling 17)", () => {
    // Read from the source, not imported: src/engine/mirror.ts pulls in Worker-only modules.
    const source = read("src/engine/mirror.ts");
    const text = /\nexport const NOT_DELETED_SHARED = "([^"]+)";/.exec(source)?.[1];
    expect(text).toBe("not deleted: another file of the source is stored at this destination path"); // the string was found
    expect(read("docs/using.md").replace(/\s+/g, " ")).toContain(text ?? "");
  });

  it("a section ends at the next heading of the same or a higher level", () => {
    const text = "## A\n\none\n\n### A1\n\ntwo\n\n## B\n\nthree\n";
    expect(section(text, "## A")).toContain("two");
    expect(section(text, "## A")).not.toContain("three");
    expect(section(text, "### A1")).toBe("\ntwo\n");
    expect(section(text, "## C")).toBe("");
  });

  it("CHANGELOG: 0.1.0 is a first release, with nothing to change or fix from before it", () => {
    // Owner rule 2026-12-03: nothing was released before 0.1.0, so its entry says what it holds
    // (Added, Security, Known limits), never what changed, was fixed or must be upgraded.
    const heading = changelog.split("\n").find((line) => line.startsWith("## [0.1.0] - "));
    expect(heading).toBeDefined();
    const first = section(changelog, heading ?? "");
    expect(first).toContain("### Added");
    expect(first).toContain("### Security");
    expect(first).toContain("### Known limits");
    expect(first).toContain("Encode special names");
    for (const list of ["### Changed", "### Fixed", "### Upgrading", "### Removed"]) expect(first, list).not.toContain(list);
    for (const phrase of [/no longer/i, /before this version/i, /earlier (?:build|version)/i, /\bupgrad/i, /formerly/i, /migration `?00\d\d/i]) {
      expect(first, String(phrase)).not.toMatch(phrase);
    }
  });
});
