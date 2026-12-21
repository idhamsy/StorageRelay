// Include/exclude globs: `*` stays inside one segment, `**` spans segments (also zero of them),
// `?` is one character other than "/", everything else is literal; "," separates alternatives.
import { describe, expect, it } from "vitest";
import { compileGlob, matchesFilters } from "../../../src/engine/glob.js";

describe("compileGlob", () => {
  const table: [pattern: string, path: string, matches: boolean][] = [
    ["*.jpg", "a.jpg", true],
    ["*.jpg", "d/a.jpg", false],
    ["*.jpg", "a.jpeg", false],
    ["**/*.jpg", "a.jpg", true],
    ["**/*.jpg", "d/a.jpg", true],
    ["**/*.jpg", "d/e/f/a.jpg", true],
    ["**/*.jpg", "d/a.png", false],
    ["photos/**", "photos/a.jpg", true],
    ["photos/**", "photos/2024/a.jpg", true],
    ["photos/**", "photos", false],
    ["photos/**", "photosx/a.jpg", false],
    ["photos/**", "old/photos/a.jpg", false],
    ["a/**/b", "a/b", true],
    ["a/**/b", "a/x/y/b", true],
    ["a/**/b", "ab", false],
    ["?.txt", "a.txt", true],
    ["?.txt", "ab.txt", false],
    ["?.txt", ".txt", false],
    ["a?c", "a/c", false],
    ["*", "a", true],
    ["*", "a/b", false],
    ["**", "a/b/c", true],
    ["*.jpg,*.png", "a.jpg", true],
    ["*.jpg,*.png", "a.png", true],
    ["*.jpg,*.png", "a.gif", false],
    [" *.jpg , *.png ", "a.png", true],
    ["a.b", "axb", false],
    ["(x)+[y]{1}$^|.txt", "(x)+[y]{1}$^|.txt", true],
    ["a\\b", "a\\b", true],
  ];
  for (const [pattern, path, matches] of table) {
    it(`${JSON.stringify(pattern)} ${matches ? "matches" : "does not match"} ${JSON.stringify(path)}`, () => {
      expect(compileGlob(pattern)(path)).toBe(matches);
    });
  }
});

describe("matchesFilters", () => {
  it("an empty include matches everything", () => {
    for (const include of [null, "", "  "]) {
      expect(matchesFilters("a/b.bin", include, null)).toBe(true);
    }
  });

  it("include narrows, exclude removes, and exclude wins over include", () => {
    expect(matchesFilters("a.jpg", "*.jpg", null)).toBe(true);
    expect(matchesFilters("a.png", "*.jpg", null)).toBe(false);
    expect(matchesFilters("secret.jpg", "*.jpg", "secret*")).toBe(false);
    expect(matchesFilters("x/y.tmp", null, "**/*.tmp")).toBe(false);
    expect(matchesFilters("x/y.txt", null, "**/*.tmp")).toBe(true);
    expect(matchesFilters("x/y.txt", null, "")).toBe(true);
  });
});
