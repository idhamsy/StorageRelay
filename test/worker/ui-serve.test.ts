// Serving the embedded web UI: exact paths, the single-page fallback, validators and caching.
import { describe, expect, it } from "vitest";
import { type UiFile, serveSetupCss, serveUi } from "../../src/ui/serve.js";
import { UI_FIXTURE, UI_FIXTURE_TEXT } from "../fakes/ui-fixture.js";

const NO_UI = 'StorageRelay: this build has no web UI. Run "npm run build", then deploy again.';
const IMMUTABLE = "private, max-age=31536000, immutable";

const request = (path: string, init?: RequestInit) => new Request(`https://app.example.com${path}`, init);

/** `serveUi` on the fixture, with what must hold for every answer. */
function serve(path: string, init?: RequestInit, files: readonly UiFile[] = UI_FIXTURE, built = true): Response {
  return checked(serveUi(files, built, request(path, init)));
}

function checked(res: Response): Response {
  // The security-headers wrapper edits the headers in place.
  expect(() => {
    res.headers.set("x-probe", "1");
    res.headers.delete("x-probe");
  }).not.toThrow();
  for (const name of ["set-cookie", "content-encoding", "vary"]) expect(res.headers.has(name), name).toBe(false);
  return res;
}

const headersOf = (res: Response) => Object.fromEntries(res.headers);

async function expectPlain404(res: Response): Promise<void> {
  expect(res.status).toBe(404);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("content-type")).toBe("text/plain");
  expect(await res.text()).toBe("not found");
}

async function expectIndex(res: Response): Promise<void> {
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(res.headers.get("cache-control")).toBe("private, no-cache");
  expect(await res.text()).toBe(UI_FIXTURE_TEXT.html);
}

const FILES = [
  ["/assets/app-abc123.js", UI_FIXTURE_TEXT.js, "text/javascript; charset=utf-8", IMMUTABLE],
  ["/assets/app-def456.css", UI_FIXTURE_TEXT.css, "text/css; charset=utf-8", IMMUTABLE],
  ["/favicon.svg", UI_FIXTURE_TEXT.svg, "image/svg+xml", "private, no-cache"],
  ["/index.html", UI_FIXTURE_TEXT.html, "text/html; charset=utf-8", "private, no-cache"],
  ["/setup.css", UI_FIXTURE_TEXT.setupCss, "text/css; charset=utf-8", "no-cache"],
] as const;

const etagOf = (path: string): string => UI_FIXTURE.find((f) => f.path === path)?.etag ?? "missing";

describe("serveUi: the files", () => {
  it.each(FILES)("GET and HEAD of %s", async (path, text, type, cacheControl) => {
    const bytes = new TextEncoder().encode(text);
    const expected = {
      "content-type": type,
      "content-length": String(bytes.length),
      etag: etagOf(path),
      "cache-control": cacheControl,
    };
    const get = serve(path);
    expect(get.status).toBe(200);
    expect(headersOf(get)).toEqual(expected);
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(bytes);

    const head = serve(path, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(headersOf(head)).toEqual(expected);
    expect(head.body).toBeNull();
  });

  it("a query string does not change which file it is", async () => {
    const res = serve("/assets/app-abc123.js?v=1");
    expect(res.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(await res.text()).toBe(UI_FIXTURE_TEXT.js);
  });

  it("a Range header is ignored: 200 with the whole file", async () => {
    const res = serve("/assets/app-abc123.js", { headers: { range: "bytes=0-3" } });
    expect(res.status).toBe(200);
    expect(res.headers.has("content-range")).toBe(false);
    expect(await res.text()).toBe(UI_FIXTURE_TEXT.js);
  });

  it("makes a file's text only when it is sent, again for each answer, and keeps none", async () => {
    const calls: string[] = [];
    const files = UI_FIXTURE.map((f) => ({
      ...f,
      body: () => {
        calls.push(f.path);
        return f.body();
      },
    }));
    const js = "/assets/app-abc123.js";
    serve(js, { method: "HEAD" }, files);
    serve(js, { headers: { "if-none-match": etagOf(js) } }, files);
    serve("/assets/missing.js", undefined, files);
    expect(calls).toEqual([]);
    const first = await serve(js, undefined, files).arrayBuffer();
    const second = await serve(js, undefined, files).arrayBuffer();
    expect(calls).toEqual([js, js]);
    expect(new Uint8Array(second)).toEqual(new Uint8Array(first));
    expect(second).not.toBe(first);
  });
});

describe("serveUi: If-None-Match", () => {
  it.each(FILES)("a matching value answers 304 for %s", async (path, _text, _type, cacheControl) => {
    const etag = etagOf(path);
    for (const value of [etag, `W/${etag}`, `"other", ${etag}`, `"other",W/${etag} , "more"`, "*", " * "]) {
      for (const method of ["GET", "HEAD"]) {
        const res = serve(path, { method, headers: { "if-none-match": value } });
        expect(res.status, value).toBe(304);
        expect(headersOf(res), value).toEqual({ etag, "cache-control": cacheControl });
        expect(res.body, value).toBeNull();
      }
    }
  });

  it("the single-page fallback is validated as index.html", () => {
    expect(serve("/jobs", { headers: { "if-none-match": etagOf("/index.html") } }).status).toBe(304);
    expect(serve("/jobs", { headers: { "if-none-match": etagOf("/setup.css") } }).status).toBe(200);
  });

  it.each(["", ",", '""', "a".repeat(32), `"${"a".repeat(31)}"`, `"${"A".repeat(32)}"`, `w/"${"a".repeat(32)}"`, `W/W/"${"a".repeat(32)}"`, '"*"'])(
    "another value (%j) answers 200",
    (value) => {
      expect(serve("/assets/app-abc123.js", { headers: { "if-none-match": value } }).status).toBe(200);
    },
  );

  it("a long list of odd values answers 200", () => {
    const value = '",'.repeat(4_000);
    expect(serve("/assets/app-abc123.js", { headers: { "if-none-match": value } }).status).toBe(200);
  });
});

describe("serveUi: the other paths", () => {
  it.each(["/", "/jobs", "/jobs/abc/runs", "/index.html", "/setup", "/Setup.css", "/favicon.SVG", "/assets", "//setup.css", "/__proto__"])(
    "%s is index.html",
    async (path) => {
      await expectIndex(serve(path));
    },
  );

  it("a path with dots is what the URL parser makes of it, here /index.html", async () => {
    expect(new URL(request("/assets/../index.html").url).pathname).toBe("/index.html");
    await expectIndex(serve("/assets/../index.html"));
  });

  it.each([
    "/assets/missing.js",
    "/assets/",
    "/assets/app-abc123.js/",
    "/assets/app-abc123.js%00",
    "/assets/APP-abc123.js",
    "/assets/app%2Dabc123.js",
    "/assets/..%2findex.html",
    "/assets/index.html",
  ])("%s is a plain 404, never HTML", async (path) => {
    expect(new URL(request(path).url).pathname).toBe(path);
    await expectPlain404(serve(path));
    const head = serve(path, { method: "HEAD" });
    expect(head.status).toBe(404);
    expect(head.body).toBeNull();
  });

  it.each(["POST", "PUT", "PATCH", "DELETE", "OPTIONS"])("%s is a 405", async (method) => {
    for (const path of ["/", "/assets/app-abc123.js", "/assets/missing.js", "/setup.css"]) {
      for (const built of [true, false]) {
        const res = serve(path, { method }, UI_FIXTURE, built);
        expect(res.status).toBe(405);
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("allow")).toBe("GET, HEAD");
        expect(res.headers.get("content-type")).toBe("text/plain");
        expect(await res.text()).toBe("method not allowed");
      }
    }
  });
});

describe("a build without the web UI", () => {
  it.each(["/", "/jobs", "/assets/app-abc123.js", "/setup.css"])("%s says so, with a 503", async (path) => {
    for (const files of [[], UI_FIXTURE]) {
      const res = serve(path, undefined, files, false);
      expect(res.status).toBe(503);
      expect(res.headers.get("content-type")).toBe("text/plain");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).toBe(NO_UI);
      const head = serve(path, { method: "HEAD" }, files, false);
      expect(head.status).toBe(503);
      expect(head.body).toBeNull();
    }
  });

  it("a table that lost its index.html says the same", () => {
    expect(serve("/", undefined, UI_FIXTURE.filter((f) => f.path !== "/index.html")).status).toBe(503);
  });

  it("the setup stylesheet is a plain 404", async () => {
    await expectPlain404(checked(serveSetupCss([], "GET")));
  });
});

describe("serveSetupCss", () => {
  it("answers the table's /setup.css to GET and HEAD", async () => {
    const get = checked(serveSetupCss(UI_FIXTURE, "GET"));
    expect(get.status).toBe(200);
    expect(headersOf(get)).toEqual({
      "content-type": "text/css; charset=utf-8",
      "content-length": String(UI_FIXTURE_TEXT.setupCss.length),
      etag: etagOf("/setup.css"),
      "cache-control": "no-cache",
    });
    expect(await get.text()).toBe(UI_FIXTURE_TEXT.setupCss);
    const head = checked(serveSetupCss(UI_FIXTURE, "HEAD"));
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
  });

  it("a table without it, or with another type for it, is a plain 404", async () => {
    await expectPlain404(checked(serveSetupCss(UI_FIXTURE.filter((f) => f.path !== "/setup.css"), "GET")));
    for (const type of ["text/html; charset=utf-8", "text/css", "text/cssx", ""]) {
      const files = UI_FIXTURE.map((f) => (f.path === "/setup.css" ? { ...f, type } : f));
      await expectPlain404(checked(serveSetupCss(files, "GET")));
    }
  });
});
