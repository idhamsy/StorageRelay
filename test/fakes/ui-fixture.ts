import type { UiFile } from "../../src/ui/serve.js";

/**
 * A small fixed web UI, in the shape of the generated module (src/ui/embedded.gen.ts), so the
 * tests of serving it never depend on a build. The page holds a character of more than one byte:
 * its length in bytes is not its length as a string.
 */
const file = (path: string, type: string, digit: string, text: string): UiFile => ({
  path,
  type,
  etag: `"${digit.repeat(32)}"`,
  size: new TextEncoder().encode(text).length,
  body: () => text,
});

export const UI_FIXTURE_TEXT = {
  js: "console.log('fixture script');\n",
  css: ".fixture { margin: 0; }\n",
  svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n',
  html: '<!doctype html>\n<title>Fixture \u2713</title>\n<div id="root"></div>\n',
  setupCss: "body { color: black; }\n",
} as const;

export const UI_FIXTURE: readonly UiFile[] = [
  file("/assets/app-abc123.js", "text/javascript; charset=utf-8", "a", UI_FIXTURE_TEXT.js),
  file("/assets/app-def456.css", "text/css; charset=utf-8", "b", UI_FIXTURE_TEXT.css),
  file("/favicon.svg", "image/svg+xml", "c", UI_FIXTURE_TEXT.svg),
  file("/index.html", "text/html; charset=utf-8", "d", UI_FIXTURE_TEXT.html),
  file("/setup.css", "text/css; charset=utf-8", "e", UI_FIXTURE_TEXT.setupCss),
];
