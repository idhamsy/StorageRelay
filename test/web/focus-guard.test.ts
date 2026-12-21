import { describe, expect, it } from "vitest";

/**
 * Source guards for keyboard focus (R17, R18); the behaviour itself is proven in a browser by the
 * Playwright smoke test. Raw sources of the SPA, inlined by Vite at test time.
 */
const sources = import.meta.glob("../../web/src/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

/**
 * The argument text of every `setTimeout(` call in `source`, up to its balanced closing
 * parenthesis, so a callback written over several lines is read whole. Strings are not parsed:
 * good enough for this code base, whose focus calls carry no parentheses in string literals.
 */
function timerArguments(source: string): string[] {
  const found: string[] = [];
  const call = /\bsetTimeout\s*\(/g;
  for (let m = call.exec(source); m !== null; m = call.exec(source)) {
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < source.length && depth > 0; i++) {
      if (source[i] === "(") depth++;
      else if (source[i] === ")") depth--;
    }
    found.push(source.slice(m.index + m[0].length, i - 1));
  }
  return found;
}

function focusTimers(source: string): string[] {
  return timerArguments(source).filter((args) => args.includes(".focus("));
}

/** The source of `function MirrorField(` up to the next top-level function (or the file's end). */
function mirrorFieldSource(): string {
  const editor = sources["../../web/src/pages/JobEditor.tsx"] ?? "";
  const start = editor.indexOf("\nfunction MirrorField(");
  expect(start).toBeGreaterThan(0);
  const next = editor.slice(start + 1).search(/\n(?:export )?function \w/);
  return next === -1 ? editor.slice(start) : editor.slice(start, start + 1 + next);
}

describe("keyboard focus (source guards)", () => {
  // The guards below are negative (no timer focuses): they would pass on an empty glob, or on one
  // that skipped a folder. test/node/repo-guards.test.ts pins the subfolders of web/src.
  it("(positive control) the web/src glob holds components/ and pages/ files, all with text", () => {
    const names = Object.keys(sources);
    for (const must of ["../../web/src/components/FolderPicker.tsx", "../../web/src/components/ui.tsx", "../../web/src/pages/Jobs.tsx"]) {
      expect(names, must).toContain(must);
    }
    for (const [name, source] of Object.entries(sources)) {
      expect(typeof source, name).toBe("string");
      expect(source.length, name).toBeGreaterThan(0);
    }
    expect(sources["../../web/src/components/FolderPicker.tsx"]).toContain("export");
  });

  it("no page focuses through a timer", () => {
    const names = Object.keys(sources);
    for (const must of ["../../web/src/pages/Jobs.tsx", "../../web/src/pages/JobEditor.tsx", "../../web/src/pages/Run.tsx", "../../web/src/use-focus.ts"]) {
      expect(names, must).toContain(must);
    }
    // The detector finds a focus call split over lines, and ignores a timer that does not focus.
    expect(focusTimers("setTimeout(\n  () =>\n    (a.current ?? b.current)?.focus(),\n  0,\n);")).toHaveLength(1);
    expect(focusTimers("window.setTimeout(() => URL.revokeObjectURL(url), 1000);")).toEqual([]);

    const hits = Object.entries(sources).flatMap(([name, text]) => focusTimers(text).map((args) => `${name.slice(6)}: setTimeout(${args.replace(/\s+/g, " ")})`));
    expect(hits).toEqual([]);
  });

  it("the mirror switch is never natively disabled", () => {
    const mirror = mirrorFieldSource();
    expect(mirror).toMatch(/type="checkbox"/);
    expect(mirror).toMatch(/aria-disabled=/);
    // `aria-disabled=` itself does not count.
    expect(mirror).not.toMatch(/(?<![\w-])disabled=/);
  });
});
