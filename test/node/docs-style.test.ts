import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GUIDES, NOT_YET_REWRITTEN } from "./docs-map.js";
import { proseBlocks, read, wordCount } from "./markdown.js";
import { REPO_ROOT } from "./repo-files.js";

/**
 * The README and the topic guides are short bullets, numbered steps and tables, not walls of
 * text: no paragraph and no list item is longer than 50 words, the README has at most 300 lines,
 * and each guide starts with a contents list. Words are counted on the rendered text
 * (markdown.ts, wordCount); fenced code, pipe tables and `<table>` blocks are exempt.
 */
const MAX_WORDS = 50;
const MAX_README_LINES = 300;

/** A block that cannot be split, by the start of its text. At most 10, each with its reason. */
const EXCEPTIONS: { file: string; startsWith: string; reason: string }[] = [];

const FILES = ["README.md", ...GUIDES];
const checked = FILES.filter((file) => !NOT_YET_REWRITTEN.includes(file) && existsSync(join(REPO_ROOT, file)));

const excepted = (file: string, text: string): boolean => EXCEPTIONS.some((e) => e.file === file && text.startsWith(e.startsWith));

describe("the word counter", () => {
  it("counts a link's text, not its target, and a code span as one word", () => {
    expect(wordCount("See [the guide](https://example.com/a/very/long/path/with/many/parts#and-an-anchor) now.")).toBe(4);
    expect(wordCount("Run `npm run build -- --mode production` first.")).toBe(3);
    expect(wordCount('<a id="old-anchor"></a> Two words <!-- signing: gpg -->')).toBe(2);
    expect(wordCount("a — b")).toBe(2);
  });

  it("counts a list item's paragraphs together, and a nested item on its own", () => {
    const text = [
      "- First paragraph of the item, five.",
      "",
      "  Second paragraph, three.",
      "",
      "  Third, two.",
      "  - A nested item of six words.",
      "",
      "  ```sh",
      "  not counted at all",
      "  ```",
      "",
      "  | a | b |",
      "  | --- | --- |",
      "  | not | counted |",
      "- Next item.",
    ].join("\n");
    const blocks = proseBlocks(text);
    expect(blocks.map((b) => [b.kind, b.words])).toEqual([
      ["item", 6 + 3 + 2],
      ["item", 6],
      ["item", 2],
    ]);
  });

  it("skips pipe tables, HTML tables, comments and headings; a block quote is one block", () => {
    const text = [
      "# Title words here",
      "",
      "| a | b |",
      "| --- | --- |",
      "| one two three | four |",
      "",
      "<table>",
      "<tr><td>a long cell that is not counted</td></tr>",
      "</table>",
      "",
      "<!-- signing: gpg -->",
      "A paragraph of five words.",
      "",
      "> **Beta.** A quote",
      "> on two lines.",
    ].join("\n");
    expect(proseBlocks(text).map((b) => [b.kind, b.words, b.line])).toEqual([
      ["paragraph", 5, 12],
      ["quote", 6, 14],
    ]);
  });

  it("a long list item fails, however its paragraphs are split", () => {
    const sentence = "one two three four five six seven eight nine ten twenty";
    const item = `- ${sentence} ${sentence}\n\n  ${sentence} ${sentence}\n\n  ${sentence}`;
    expect(proseBlocks(item)[0]?.words).toBe(55);
  });
});

describe("the README and the guides are short", () => {
  it("the exceptions are few, and none is stale", () => {
    expect(EXCEPTIONS.length).toBeLessThanOrEqual(10);
    for (const e of EXCEPTIONS) {
      expect(FILES, e.file).toContain(e.file);
      if (!checked.includes(e.file)) continue;
      const block = proseBlocks(read(e.file)).find((b) => b.text.startsWith(e.startsWith));
      expect(block?.words ?? 0, `stale exception: ${e.file}: ${e.startsWith}`).toBeGreaterThan(MAX_WORDS);
    }
  });

  it("only known files wait for their rewrite", () => {
    for (const file of NOT_YET_REWRITTEN) expect(FILES, file).toContain(file);
  });

  it("no paragraph or list item is longer than 50 words", () => {
    const long: string[] = [];
    for (const file of checked) {
      const blocks = proseBlocks(read(file));
      expect(blocks.length, file).toBeGreaterThan(5); // positive control: the file was really read
      for (const block of blocks) {
        if (block.words > MAX_WORDS && !excepted(file, block.text)) {
          long.push(`${file}:${block.line} (${block.words} words) ${block.text.slice(0, 60)}…`);
        }
      }
    }
    expect(long).toEqual([]);
  });

  it.skipIf(NOT_YET_REWRITTEN.includes("README.md"))("the README has at most 300 lines", () => {
    const lines = read("README.md").split("\n").length;
    expect(lines).toBeGreaterThan(100); // positive control
    expect(lines).toBeLessThanOrEqual(MAX_README_LINES);
  });

  it("each guide has a contents list in its first 30 lines", () => {
    for (const file of checked.filter((f) => f !== "README.md")) {
      const top = read(file).split("\n").slice(0, 30);
      const entries = top.filter((line) => /^\s*[-*] \[[^\]]+\]\(#[^)\s]+\)\s*$/.test(line));
      expect(entries.length, file).toBeGreaterThan(0);
    }
  });
});
