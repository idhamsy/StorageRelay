// The Run page's Speed hint (web/src/pages/Run.tsx, class run-speed-hint): plain weight on its own
// line, not the value's bold; and a link inside a warning (the verify report's sentence about the
// last run) in the warning's colour, underlined; a long run status chip wraps. Read from disk here: in the `web` project every .css import,
// `?raw` included, comes back empty (Vitest's CSS handling).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../../web/src/styles.css", import.meta.url), "utf8");

describe("web/src/styles.css: the Run page's Speed hint", () => {
  it("the hint is a block in plain weight", () => {
    expect(css.length).toBeGreaterThan(0);
    const rule = /\.run-stats \.run-speed-hint \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain("display: block;");
    expect(rule).toContain("font-weight: 400;");
  });
});

describe("web/src/styles.css: the verify run page's links about the last run", () => {
  it("a link inside a warning keeps the warning's colour and is underlined", () => {
    const rule = /\.alert-warn a \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain("color: inherit;");
    expect(rule).toContain("text-decoration: underline;");
  });

  it("the verify run's 'Failed in last run' link stays in warn tone on hover", () => {
    const rule = /\.run-stats a\.tone-warn:hover \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain("color: var(--color-warn);");
  });
});

describe("web/src/styles.css: a long run status chip wraps", () => {
  it("the Run page's status chip and a Runs row's chip wrap, with corners that suit two lines", () => {
    const rule = /\.chip-status,\s*\.run-row > \.chip \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain("white-space: normal;");
    expect(rule).toContain("border-radius: var(--radius-card);");
  });

  it("every other chip stays on one line", () => {
    const rule = /\n\.chip \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain("white-space: nowrap;");
  });
});

describe("web/src/styles.css: a failed file's stored name (Gate B, FINDING 12)", () => {
  it("the stored name of a restored file is a muted line of its own under the name", () => {
    const rule = /\.failed-stored \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain("display: block;");
    expect(rule).toContain("color: var(--color-text-secondary);");
  });
});
