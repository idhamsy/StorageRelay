import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runInThisContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { check, ensure, read, render, renderStub, type SourceFile, validate } from "../../scripts/embed-ui.mjs";

/**
 * The script that turns the built web UI (dist/client) into a module of the Worker's own bundle:
 * which files it accepts, and that every text comes out of the module exactly as it went in.
 */
interface EmbeddedFile {
  path: string;
  type: string;
  etag: string;
  size: number;
  body: () => string;
}

const file = (path: string, content: string | Uint8Array = "x"): SourceFile => ({
  path,
  bytes: typeof content === "string" ? new TextEncoder().encode(content) : content,
});

/** The five files a build makes, in no particular order. */
const builtUi = (): SourceFile[] => [
  file("setup.css", "body { color: black; }\n"),
  file("index.html", '<!doctype html>\n<div id="root"></div>\n'),
  file("assets/index-Bx_3-kQ9.js", "console.log(1);\n"),
  file("favicon.svg", "<svg xmlns='http://www.w3.org/2000/svg'/>"),
  file("assets/index-C0ffee12.css", ".a{margin:0}"),
];

/** Runs a generated module: its two type annotations and its type import are all that is not plain JavaScript. */
function evaluate(moduleText: string): { UI_BUILT: boolean; UI_FILES: EmbeddedFile[] } {
  const js = moduleText
    .replace(/^import type .*$/m, "")
    .replace("export const UI_BUILT: boolean =", "const UI_BUILT =")
    .replace("export const UI_FILES: readonly UiFile[] =", "const UI_FILES =");
  expect(js).not.toMatch(/^(?:import|export) /m);
  return runInThisContext(`(() => {\n${js}\nreturn { UI_BUILT, UI_FILES };\n})()`) as ReturnType<typeof evaluate>;
}

describe("validate: the files the Worker's bundle accepts", () => {
  it("accepts the files a build makes, and more than one script or stylesheet", () => {
    expect(() => validate(builtUi())).not.toThrow();
    expect(() => validate([...builtUi(), file("assets/chunk-2.js"), file("assets/chunk-2.css")])).not.toThrow();
  });

  it.each(["index.html", "setup.css"])("refuses a build without %s", (name) => {
    expect(() => validate(builtUi().filter((f) => f.path !== name))).toThrow(name);
  });

  it.each([
    "assets/x.png",
    "robots.txt",
    "other.html",
    "other.css",
    "assets/a/b.js",
    "assets/index-Bx_3-kQ9.js.map",
    "assets/index.html",
    "../index.html",
    "assets/../setup.css",
    "assets/..js",
    "/index.html",
    "Index.html",
    "assets\\x.js",
    "assets/x y.js",
    'assets/x"y.js',
    "assets/x\n.js",
    "assets/.js",
  ])("refuses %j", (path) => {
    expect(() => validate([...builtUi(), file(path)])).toThrow(/not a file of the web UI/);
  });

  it("refuses a file that is not valid UTF-8", () => {
    const files = [...builtUi(), file("assets/bad.js", new Uint8Array([0xff, 0xfe]))];
    expect(() => validate(files)).toThrow(/assets\/bad\.js is not valid UTF-8/);
  });
});

describe("render: the generated module", () => {
  it("holds every file, sorted by path, with its type, ETag and size", () => {
    const files = builtUi();
    const { UI_BUILT, UI_FILES } = evaluate(render(files));
    expect(UI_BUILT).toBe(true);
    expect(UI_FILES.map(({ path, type }) => [path, type])).toEqual([
      ["/assets/index-Bx_3-kQ9.js", "text/javascript; charset=utf-8"],
      ["/assets/index-C0ffee12.css", "text/css; charset=utf-8"],
      ["/favicon.svg", "image/svg+xml"],
      ["/index.html", "text/html; charset=utf-8"],
      ["/setup.css", "text/css; charset=utf-8"],
    ]);
    for (const embedded of UI_FILES) {
      const source = files.find((f) => `/${f.path}` === embedded.path);
      expect(source, embedded.path).toBeDefined();
      if (source === undefined) continue;
      expect(embedded.etag).toMatch(/^"[0-9a-f]{32}"$/);
      expect(embedded.etag).toBe(`"${createHash("sha256").update(source.bytes).digest("hex").slice(0, 32)}"`);
      expect(embedded.size).toBe(source.bytes.length);
      expect(embedded.body()).toBe(new TextDecoder().decode(source.bytes));
    }
  });

  it("gives back text that could end or change a string literal, exactly", () => {
    const awkward = [
      "a ` backtick, $",
      "{not a template}, a \\ backslash, \\u0041, \"double\" and 'single' quotes\r\n",
      "</script> */ // <!-- \u2028 \u2029 \u0000 \u007f \ufeff é \u{1f512}",
    ].join("");
    // A byte order mark at the start is part of the file too.
    const text = `\ufeff${awkward}`;
    const moduleText = render([...builtUi(), file("assets/awkward.js", text)]);
    expect(moduleText).not.toMatch(/[\u2028\u2029]/);
    const embedded = evaluate(moduleText).UI_FILES.find((f) => f.path === "/assets/awkward.js");
    expect(embedded?.body()).toBe(text);
    expect(embedded?.size).toBe(new TextEncoder().encode(text).length);
  });

  it("puts each text inside its own function, so loading the module builds none of them", () => {
    const lines = render(builtUi()).split("\n").filter((line) => line.includes("path:"));
    expect(lines).toHaveLength(5);
    for (const line of lines) expect(line).toMatch(/, body: \(\) => ".*" \},$/);
  });

  it("refuses what validate refuses", () => {
    expect(() => render([...builtUi(), file("robots.txt")])).toThrow(/not a file of the web UI/);
  });

  it("gives the same module for the same files in any order, and says it is generated", () => {
    const moduleText = render(builtUi());
    expect(render(builtUi().reverse())).toBe(moduleText);
    expect(moduleText.split("\n")[0]).toMatch(/^\/\/ Generated by scripts\/embed-ui\.mjs/);
  });
});

describe("renderStub", () => {
  it("is a module with no UI", () => {
    expect(evaluate(renderStub())).toEqual({ UI_BUILT: false, UI_FILES: [] });
  });
});

describe("read, check and ensure, on a folder", () => {
  let dir: string;
  let dist: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "embed-ui-"));
    dist = join(dir, "client");
    for (const { path, bytes } of builtUi()) {
      mkdirSync(dirname(join(dist, path)), { recursive: true });
      writeFileSync(join(dist, path), bytes);
    }
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("read finds every file, and the module names neither the folder nor the time", () => {
    const moduleText = render(read(dist));
    expect(moduleText).toBe(render(builtUi()));
    expect(moduleText).not.toContain(dir);
  });

  it("read says what to run when the folder is missing", () => {
    expect(() => read(join(dir, "nothing"))).toThrow(/npm run build/);
  });

  it("check is true only for the module made from this folder", () => {
    const moduleText = render(read(dist));
    expect(check(dist, moduleText)).toBe(true);
    expect(check(dist, renderStub())).toBe(false);
    expect(check(dist, `${moduleText} `)).toBe(false);
    writeFileSync(join(dist, "index.html"), "<!doctype html>");
    expect(check(dist, moduleText)).toBe(false);
  });

  it("ensure writes the stub only where no module exists", () => {
    const modulePath = join(dir, "embedded.gen.ts");
    expect(existsSync(modulePath)).toBe(false);
    ensure(modulePath, join(dir, "nothing"));
    expect(readFileSync(modulePath, "utf8")).toBe(renderStub());
    writeFileSync(modulePath, "kept");
    ensure(modulePath, join(dir, "nothing"));
    expect(readFileSync(modulePath, "utf8")).toBe("kept");
  });

  it("ensure warns, and changes nothing, when a real module is not the one the built UI gives", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const modulePath = join(dir, "embedded.gen.ts");
      const warnings = (moduleText: string, folder = dist): string[] => {
        warn.mockClear();
        writeFileSync(modulePath, moduleText);
        ensure(modulePath, folder);
        expect(readFileSync(modulePath, "utf8")).toBe(moduleText);
        return warn.mock.calls.map((args) => args.join(" "));
      };
      const current = render(read(dist));
      expect(warnings(current)).toEqual([]);
      // A stub is no old UI (the app says it has none), and without a built UI there is nothing to compare.
      expect(warnings(renderStub())).toEqual([]);
      expect(warnings("another module", join(dir, "nothing"))).toEqual([]);

      writeFileSync(join(dist, "index.html"), "<!doctype html>");
      expect(warnings(current)).toEqual([expect.stringMatching(/warning.*does not match dist\/client.*npm run build/)]);
      // A folder the script would refuse does not match either, and is still no failure.
      writeFileSync(join(dist, "robots.txt"), "");
      expect(warnings(current)).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });
});
