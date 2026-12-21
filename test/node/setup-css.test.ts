// The stylesheet of the static pages, answered before the Access check (src/auth/access.ts): it
// must not pull anything else in. Read from disk here: in the `web` project every .css import,
// `?raw` included, comes back empty (Vitest's CSS handling).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../../web/public/setup.css", import.meta.url), "utf8");

describe("web/public/setup.css", () => {
  it("setup.css is self-contained: no @import, no url(, no http, under 8 KiB, and it has a dark block", () => {
    expect(css.length).toBeGreaterThan(0);
    expect(css).not.toMatch(/@import/i);
    expect(css).not.toMatch(/url\s*\(/i);
    expect(css).not.toMatch(/http/i);
    expect(css).not.toMatch(/\/\//);
    expect(new TextEncoder().encode(css).byteLength).toBeLessThan(8 * 1024);
    expect(css).toMatch(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{/);
    expect(css).toMatch(/color-scheme:\s*light dark/);
    expect(css.split("\n").length).toBeLessThanOrEqual(120);
  });
});
