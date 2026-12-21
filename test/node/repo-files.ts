import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The repository's text files, read from disk for the guards that scan the whole tree
 * (test/node/release-tree.test.ts, test/node/no-unpublished-cli-install-scan.test.ts).
 * A Vite glob is no substitute: under `?raw` it returns CSS files as empty strings and its
 * `**` skips some folders (test/** came back empty), so such a scan was partly vacuous.
 */
export const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** Folders never walked, at any depth: installed, built, generated or local-only content. */
const SKIP_NAMES = new Set([
  "node_modules",
  "dist",
  ".git",
  ".worktrees",
  ".wrangler",
  ".superpowers",
  "test-results",
  "playwright-report",
  "coverage",
]);
/** Folders never walked, by path from the repository root. */
const SKIP_PATHS = new Set(["test/e2e/.tmp"]);
/** Local secret files are never read, even where they exist. */
// .dev.vars and its per-environment variants (.dev.vars.staging, …), but not the committed
// .dev.vars.example; .env and .env.*.
const SECRET_FILE = /^(?:\.dev\.vars(?!\.example$)(?:\..*)?|\.env(?:\..*)?)$/;
const BINARY_FILE = /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|eot|zip|gz|tgz|br|zst|wasm|node|pdf|webm|mp4|mov|sqlite3?|db)$/i;

/** Every text file under the repository root, keyed by its path from the root with `/` separators. */
export function repoTextFiles(): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(join(REPO_ROOT, dir), { withFileTypes: true })) {
      if (SKIP_NAMES.has(entry.name)) continue;
      const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIP_PATHS.has(path)) walk(path);
      } else if (entry.isFile() && !SECRET_FILE.test(entry.name) && !BINARY_FILE.test(entry.name)) {
        files.set(path, readFileSync(join(REPO_ROOT, path), "utf8"));
      }
    }
  };
  walk("");
  return files;
}
