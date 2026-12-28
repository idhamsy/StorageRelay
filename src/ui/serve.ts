import { UI_BUILT, UI_FILES } from "./embedded.gen.js";

/**
 * Serves the web UI from the table the Worker carries in its own bundle (src/ui/embedded.gen.ts,
 * written by scripts/embed-ui.mjs). There is no file system and no decoding: a path is a file only
 * when it equals the file's path exactly. The Access check runs before all of this, except for
 * `serveSetupCss` (src/auth/access.ts).
 */
export interface UiFile {
  /** The URL path, `/` first. */
  readonly path: string;
  /** The `Content-Type`. */
  readonly type: string;
  /** A strong validator, quotes included. */
  readonly etag: string;
  /** Length in bytes, as UTF-8. */
  readonly size: number;
  /**
   * The text, not built until the file is first served. The source text is in the isolate all the
   * time (about 0.6 MB), and a served file's literal stays (up to about 2 MB in all); the encoded
   * bytes of an answer are not kept.
   */
  readonly body: () => string;
}

const INDEX_PATH = "/index.html";
const ASSETS_PREFIX = "/assets/";
/** The one path answered before the Access check: the stylesheet of the two static pages. */
export const SETUP_CSS_PATH = "/setup.css";
const SETUP_CSS_TYPE = "text/css; charset=utf-8";

/** Hashed names: the content behind one never changes. Behind the sign-in, so never in a shared cache. */
const HASHED_CACHE = "private, max-age=31536000, immutable";
/** Kept by the browser, asked about on every load. */
const REVALIDATE = "private, no-cache";
/** The public setup stylesheet: served before sign-in, the same to everyone. */
const PUBLIC_REVALIDATE = "no-cache";

const NO_UI = 'StorageRelay: this build has no web UI. Run "npm run build", then deploy again.';

export interface UiTable {
  readonly files: readonly UiFile[];
  /** False in a build whose module is the stub. */
  readonly built: boolean;
}

const EMBEDDED: UiTable = { files: UI_FILES, built: UI_BUILT };

/**
 * Test seam: `table` stands in for the generated one. Live only in the test build
 * (`__STORAGERELAY_TEST_SEAMS__` is true in vitest.worker.config.ts; wrangler.jsonc defines it
 * false): in a deployed Worker the object is frozen and `uiTable` never reads it.
 */
declare const __STORAGERELAY_TEST_SEAMS__: boolean;
interface UiTestSeam {
  table: UiTable | null;
  reset(): void;
}
export const uiSeam: UiTestSeam = !__STORAGERELAY_TEST_SEAMS__
  ? Object.freeze({ table: null, reset() {} })
  : {
      table: null,
      reset() {
        this.table = null;
      },
    };

/** The web UI this Worker serves. */
export function uiTable(): UiTable {
  return __STORAGERELAY_TEST_SEAMS__ ? (uiSeam.table ?? EMBEDDED) : EMBEDDED;
}

/** Path to file, one small map per table: paths and metadata only, never a text. */
const indexes = new WeakMap<readonly UiFile[], ReadonlyMap<string, UiFile>>();
function lookup(files: readonly UiFile[], path: string): UiFile | undefined {
  let index = indexes.get(files);
  if (index === undefined) {
    index = new Map(files.map((file) => [file.path, file]));
    indexes.set(files, index);
  }
  return index.get(path);
}

function plain(method: string, status: number, text: string, headers: Record<string, string> = {}): Response {
  return new Response(method === "HEAD" ? null : text, { status, headers: { "Content-Type": "text/plain", ...headers } });
}

function send(file: UiFile, method: string): Response {
  return new Response(method === "HEAD" ? null : new TextEncoder().encode(file.body()), {
    headers: {
      "Content-Type": file.type,
      "Content-Length": String(file.size),
      ETag: file.etag,
      "Cache-Control": cacheControl(file),
    },
  });
}

const cacheControl = (file: UiFile): string =>
  file.path.startsWith(ASSETS_PREFIX) ? HASHED_CACHE : file.path === SETUP_CSS_PATH ? PUBLIC_REVALIDATE : REVALIDATE;

/** The weak comparison `If-None-Match` asks for: `*`, or a list that names the file's ETag. */
function matches(ifNoneMatch: string | null, etag: string): boolean {
  if (ifNoneMatch === null) return false;
  if (ifNoneMatch.trim() === "*") return true;
  return ifNoneMatch.split(",").some((item) => {
    const tag = item.trim();
    return (tag.startsWith("W/") ? tag.slice(2) : tag) === etag;
  });
}

/**
 * Any request outside /api that passed the Access check: the file at exactly this path; a plain
 * 404 for another path under /assets/ (an old hashed name must not get HTML); index.html for
 * everything else, whose router reads the path. `Range` is ignored.
 */
export function serveUi(files: readonly UiFile[], built: boolean, request: Request): Response {
  const { method } = request;
  if (method !== "GET" && method !== "HEAD") return plain(method, 405, "method not allowed", { Allow: "GET, HEAD", "Cache-Control": "no-store" });
  const index = lookup(files, INDEX_PATH);
  if (!built || index === undefined) return plain(method, 503, NO_UI, { "Cache-Control": "no-store" });

  const path = new URL(request.url).pathname;
  const found = lookup(files, path);
  if (found === undefined && path.startsWith(ASSETS_PREFIX)) return plain(method, 404, "not found", { "Cache-Control": "no-store" });
  const file = found ?? index;
  if (matches(request.headers.get("If-None-Match"), file.etag)) {
    return new Response(null, { status: 304, headers: { ETag: file.etag, "Cache-Control": cacheControl(file) } });
  }
  return send(file, method);
}

/**
 * The stylesheet of the setup and sign-in pages, the one file answered before the Access check:
 * nothing of the request but its method reaches this, and anything but a stylesheet is a 404.
 */
export function serveSetupCss(files: readonly UiFile[], method: string): Response {
  const file = lookup(files, SETUP_CSS_PATH);
  return file?.type === SETUP_CSS_TYPE ? send(file, method) : plain(method, 404, "not found", { "Cache-Control": "no-store" });
}
