/**
 * Include/exclude globs over "/"-separated paths relative to the job's source folder.
 *
 * - `*`  any run of characters except "/";
 * - `**` any run of characters including "/"; `**\/` also matches zero folders, so
 *   `**\/*.jpg` matches `a.jpg` as well as `d/e/a.jpg`;
 * - `?`  one character except "/";
 * - everything else is literal; a pattern must match the whole path;
 * - "," separates alternatives (each trimmed; empty ones ignored): `*.jpg,*.png`.
 *
 * Matching is case-sensitive (`*.jpg` does not match `A.JPG`), as paths are on S3 and most
 * WebDAV servers. The jobs API refuses alternatives starting with "/" or "./".
 */

const REGEX_SPECIAL = /[\\^$.|+()[\]{}]/;

function alternativeSource(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else {
      out += REGEX_SPECIAL.test(c) ? `\\${c}` : c;
    }
  }
  return out;
}

export function compileGlob(pattern: string): (path: string) => boolean {
  const alternatives = pattern
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "");
  if (alternatives.length === 0) return () => false;
  const re = new RegExp(`^(?:${alternatives.map(alternativeSource).join("|")})$`, "su");
  return (path) => re.test(path);
}

/** Compiled patterns, so a scan compiles each job's globs once per isolate. */
const MAX_CACHED = 32;
const cache = new Map<string, (path: string) => boolean>();

function compiled(pattern: string): (path: string) => boolean {
  let fn = cache.get(pattern);
  if (fn === undefined) {
    fn = compileGlob(pattern);
    cache.set(pattern, fn);
    if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value as string);
  }
  return fn;
}

const isEmpty = (pattern: string | null): pattern is null => pattern === null || pattern.trim() === "";

/** Whether `path` is in the job: matches `include` (empty = everything) and not `exclude`. */
export function matchesFilters(path: string, include: string | null, exclude: string | null): boolean {
  if (!isEmpty(exclude) && compiled(exclude)(path)) return false;
  return isEmpty(include) || compiled(include)(path);
}
