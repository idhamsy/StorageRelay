import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { REPO_ROOT } from "./repo-files.js";

/**
 * Markdown helpers shared by the tests that read the published docs from disk
 * (public-docs.test.ts, docs-map.test.ts, docs-style.test.ts, limits-docs.test.ts,
 * preset-docs.test.ts). Read from disk (see repo-files.ts).
 */

/** The Markdown files that are published, from the repository root. */
export const PUBLIC_DOCS = [
  "README.md",
  "CHANGELOG.md",
  "CONTRIBUTING.md",
  "THIRD-PARTY-NOTICES.md",
  "docs/SECURITY.md",
  "docs/FORMAT.md",
  "docs/providers.md",
  "docs/providers/dropbox.md",
  "docs/providers/gdrive.md",
  "docs/providers/onedrive.md",
  "docs/providers/pcloud.md",
  "docs/providers/s3.md",
  "docs/providers/sftp.md",
  "docs/providers/webdav.md",
  "docs/deploy.md",
  "docs/using.md",
  "docs/notifications.md",
  "docs/limits.md",
  "docs/cost.md",
  "docs/recovery.md",
  "docs/tested.md",
  "docs/development.md",
];

export const read = (path: string): string => readFileSync(join(REPO_ROOT, path), "utf8");

/** A fence opener or closer: three or more backticks or tildes, indented or not. */
const FENCE = /^\s*(`{3,}|~{3,})/;

/** The text without its fenced code blocks (``` or ~~~, indented or not). */
export function withoutFences(text: string): string {
  const kept: string[] = [];
  let fence: string | null = null;
  for (const line of text.split("\n")) {
    const marker = FENCE.exec(line)?.[1];
    if (fence === null && marker !== undefined) {
      fence = marker;
    } else if (fence !== null && marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length) {
      fence = null;
    } else if (fence === null) {
      kept.push(line);
    }
  }
  return kept.join("\n");
}

/** The text without fenced code blocks and inline code spans (a span may wrap across lines). */
export function withoutCode(text: string): string {
  return withoutFences(text).replace(/``(?:[^`]|`(?!`))+?``/g, "").replace(/`[^`]+`/g, "");
}

/** The targets of `[…](target)` links and of `[label]: target` reference lines, outside code. */
export function links(text: string): string[] {
  const prose = withoutCode(text);
  const inline = [...prose.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map((m) => m[1] as string);
  const references = [...prose.matchAll(/^ {0,3}\[[^\]]+\]:\s*(\S+)/gm)].map((m) => m[1] as string);
  return [...inline, ...references];
}

/**
 * GitHub's anchor for a heading: lower case; every character that is not a letter, a digit, a
 * space, a hyphen or an underscore dropped; spaces to hyphens.
 */
export function slug(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, "")
    .replace(/ /g, "-");
}

/** The headings outside code fences, in order: level, text and anchor (a repeated one takes -1, -2, …). */
export function headings(text: string): { level: number; text: string; anchor: string; line: number }[] {
  const found: { level: number; text: string; anchor: string; line: number }[] = [];
  const seen = new Map<string, number>();
  let fence: string | null = null;
  text.split("\n").forEach((line, index) => {
    const marker = FENCE.exec(line)?.[1];
    if (fence === null && marker !== undefined) {
      fence = marker;
      return;
    }
    if (fence !== null) {
      if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      return;
    }
    const m = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line);
    if (m === null) return;
    const title = (m[2] as string).trim();
    const base = slug(title);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    found.push({ level: (m[1] as string).length, text: title, anchor: count === 0 ? base : `${base}-${count}`, line: index + 1 });
  });
  return found;
}

/** Every anchor a file has: its headings' slugs (a repeated one takes -1, -2, …) and every `<a id="…">`. */
export function anchors(text: string): Set<string> {
  const found = new Set(headings(text).map((h) => h.anchor));
  for (const m of withoutFences(text).matchAll(/<a\s+id="([^"]+)"/g)) found.add(m[1] as string);
  return found;
}

/**
 * The text under `heading` (a whole line, such as "## Limits on emails"): from the line after it
 * to the next heading of the same or a higher level, or the end. A deeper heading inside the
 * section does not end it. "" when the heading is missing.
 */
export function section(text: string, heading: string): string {
  const lines = text.split("\n");
  const start = lines.indexOf(heading);
  if (start < 0) return "";
  const level = /^(#+) /.exec(heading)?.[1]?.length ?? 0;
  const found = headings(text).find((h) => h.line > start + 1 && h.level <= level);
  return lines.slice(start + 1, found === undefined ? lines.length : found.line - 1).join("\n");
}

export const isExternal = (target: string): boolean => /^(?:https?:|mailto:)/i.test(target);

/** The path a relative link points to, from the repository root, without a trailing slash. */
export function resolve(doc: string, target: string): string {
  const path = decodeURIComponent(target.split("#")[0] as string);
  return posix.normalize(posix.join(posix.dirname(doc), path)).replace(/\/+$/, "");
}

// ---------------------------------------------------------------------------------------------
// Paragraph and list-item length (docs-style.test.ts)
// ---------------------------------------------------------------------------------------------

/** A paragraph, a list item's own text or a block quote, with its first line and its word count. */
export interface ProseBlock {
  kind: "paragraph" | "item" | "quote";
  line: number;
  text: string;
  words: number;
}

/**
 * The words of rendered Markdown text: a link counts its text, not its target; a code span counts
 * as one word; HTML comments and HTML tags (such as `<a id="…"></a>`) count nothing. A word is a
 * run of non-space characters that holds a letter or a digit.
 */
export function wordCount(text: string): number {
  const rendered = text
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/(`+)[\s\S]*?[^`]\1(?!`)/g, " code ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, " $1 ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, " $1 ")
    .replace(/<https?:[^>\s]+>/g, " link ")
    .replace(/<\/?[A-Za-z][^>]*>/g, " ");
  return rendered.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
}

const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])([ \t]+|$)/;
const HEADING = /^ {0,3}#{1,6}[ \t]/;

/**
 * The paragraphs, list items and block quotes of a Markdown text, outside fenced code blocks,
 * pipe tables, `<table>…</table>` blocks, HTML comments and headings. A list item's text is all
 * its own paragraphs together, without its nested items, code blocks and tables; a nested item is
 * a block of its own. A block quote is one block.
 */
export function proseBlocks(text: string): ProseBlock[] {
  const lines = text.split("\n");
  const blocks: ProseBlock[] = [];
  /** Open list items, innermost last: the column their content starts at, and their text so far. */
  const items: { indent: number; block: ProseBlock; parts: string[] }[] = [];
  let paragraph: { block: ProseBlock; parts: string[] } | null = null;
  let quote: { block: ProseBlock; parts: string[] } | null = null;
  let previousBlank = true;
  /** Where the previous text line went: an item's text, a paragraph, a quote, or nowhere. */
  let lastTarget: "item" | "paragraph" | "quote" | null = null;

  const finish = (block: ProseBlock, parts: string[]): void => {
    block.text = parts.join(" ").replace(/\s+/g, " ").trim();
    block.words = wordCount(block.text);
    blocks.push(block);
  };
  const closeParagraph = (): void => {
    if (paragraph !== null) finish(paragraph.block, paragraph.parts);
    paragraph = null;
  };
  const closeQuote = (): void => {
    if (quote !== null) finish(quote.block, quote.parts);
    quote = null;
  };
  const closeItemsFrom = (depth: number): void => {
    while (items.length > depth) {
      const item = items.pop();
      if (item !== undefined) finish(item.block, item.parts);
    }
  };
  /** The depth of open items a line at `indent` stays inside. */
  const depthFor = (indent: number): number => {
    let depth = 0;
    while (depth < items.length && indent >= (items[depth]?.indent ?? Number.POSITIVE_INFINITY)) depth++;
    return depth;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const indent = line.length - line.trimStart().length;
    if (line.trim() === "") {
      closeParagraph();
      closeQuote();
      previousBlank = true;
      lastTarget = null;
      continue;
    }
    const fence = FENCE.exec(line)?.[1];
    if (fence !== undefined) {
      // A fenced block: skipped. It ends the paragraph; open items it is indented under stay open.
      closeParagraph();
      closeQuote();
      closeItemsFrom(depthFor(indent));
      for (i++; i < lines.length; i++) {
        const close = /^\s*(`{3,}|~{3,})\s*$/.exec(lines[i] as string)?.[1];
        if (close !== undefined && close[0] === fence[0] && close.length >= fence.length) break;
      }
      previousBlank = false;
      lastTarget = null;
      continue;
    }
    const trimmed = line.trim();
    if (/^<table\b/i.test(trimmed)) {
      closeParagraph();
      closeQuote();
      closeItemsFrom(depthFor(indent));
      while (i < lines.length && !/<\/table>/i.test(lines[i] as string)) i++;
      previousBlank = false;
      lastTarget = null;
      continue;
    }
    if (trimmed.startsWith("<!--")) {
      closeParagraph();
      closeQuote();
      while (i < lines.length && !(lines[i] as string).includes("-->")) i++;
      previousBlank = false;
      lastTarget = null;
      continue;
    }
    if (HEADING.test(line)) {
      closeParagraph();
      closeQuote();
      closeItemsFrom(0);
      previousBlank = false;
      lastTarget = null;
      continue;
    }
    if (trimmed.startsWith("|")) {
      closeParagraph();
      closeQuote();
      closeItemsFrom(depthFor(indent));
      previousBlank = false;
      lastTarget = null;
      continue;
    }
    if (trimmed.startsWith(">")) {
      closeParagraph();
      if (quote === null) {
        closeItemsFrom(depthFor(indent));
        quote = { block: { kind: "quote", line: i + 1, text: "", words: 0 }, parts: [] };
      }
      quote.parts.push(trimmed.replace(/^(?:>\s?)+/, ""));
      previousBlank = false;
      lastTarget = "quote";
      continue;
    }
    const marker = ITEM.exec(line);
    if (marker !== null) {
      closeParagraph();
      closeQuote();
      closeItemsFrom(depthFor(indent));
      const contentIndent = (marker[0] as string).length;
      const block: ProseBlock = { kind: "item", line: i + 1, text: "", words: 0 };
      items.push({ indent: contentIndent, block, parts: [line.slice(contentIndent)] });
      previousBlank = false;
      lastTarget = "item";
      continue;
    }
    // A text line: a lazy continuation of the paragraph, quote or item just above, or a new
    // paragraph (inside the items it is indented under).
    if (!previousBlank && lastTarget === "quote" && quote !== null) {
      quote.parts.push(trimmed);
    } else if (!previousBlank && lastTarget === "paragraph" && paragraph !== null) {
      paragraph.parts.push(trimmed);
    } else if (!previousBlank && lastTarget === "item" && items.length > 0) {
      items[items.length - 1]?.parts.push(trimmed);
    } else {
      const depth = depthFor(indent);
      closeItemsFrom(depth);
      if (depth > 0) {
        // Another paragraph of the innermost open item: counted with the item's own text.
        items[depth - 1]?.parts.push(trimmed);
        lastTarget = "item";
      } else {
        paragraph = { block: { kind: "paragraph", line: i + 1, text: "", words: 0 }, parts: [trimmed] };
        lastTarget = "paragraph";
      }
      previousBlank = false;
      continue;
    }
    previousBlank = false;
  }
  closeParagraph();
  closeQuote();
  closeItemsFrom(0);
  return blocks.sort((a, b) => a.line - b.line);
}
