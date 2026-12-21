/**
 * The pattern of an install command for the unpublished CLI. The offline CLI is not on npm, and
 * its scope is unclaimed: an install command for it in the docs or the UI would fail today, and
 * once anyone registers the scope it would run their code next to the user's master key.
 * Recovery must point at the recovery guide, docs/recovery.md (clone and build).
 *
 * Used by test/node/no-unpublished-cli-install-scan.test.ts (the scan of the repository's
 * user-facing files) and test/web/no-unpublished-cli-install.test.ts (the pattern's own cases).
 * No Node import here: the web test project loads this file too.
 *
 * Any package-runner or install command (npx, npm i/install/exec, pnpm dlx/add, yarn dlx/add,
 * bunx) naming the @storagerelay scope anywhere on the line, or an unscoped look-alike as its
 * first argument after flags (`npm i -g storagerelay`): `storagerelay` (the CLI's command and the
 * root package), `storagerelay-cli`, `storagerelay-crypto`, and the same with `storage-relay`,
 * `storage_relay` or `storage.relay`. None is ours on npm until the maintainer has claimed them.
 * The unscoped form must be the package argument, so `npx wrangler d1 create storagerelay` is
 * fine. Built from parts so this file never matches itself.
 */
export const NAME = "storage" + "relay";
export const SCOPE = `@${NAME}`;
const LOOKALIKE = "storage[-_.]?relay(?:[-_.](?:cli|crypto))?";
const RUNNERS = String.raw`(?:npx|bunx|npm\s+(?:i|install|add|exec|x)|pnpm\s+(?:dlx|add|i|install)|yarn\s+(?:dlx|add|global\s+add)|bun\s+(?:x|add|install))`;
const SCOPED = String.raw`${RUNNERS}\b[^\n<]*?${SCOPE}\/`;
const UNSCOPED = String.raw`${RUNNERS}\s+(?:-{1,2}[\w-]+(?:=\S+)?\s+)*${LOOKALIKE}(?:@[\w.^~-]+)?(?![\w/-])`;
export const INSTALL = new RegExp(`${SCOPED}|${UNSCOPED}`, "i");

/**
 * The text with every line continuation (a backslash at the end of a line, as in a shell
 * command split over several lines) joined into one line, so a command split that way is
 * scanned whole.
 */
export function joinContinuations(text: string): string {
  return text.replace(/\\\r?\n[ \t]*/g, " ");
}

/** The lines of `text` that hold an install command, as `<file>:<line><label>: <text>`. */
export function installHits(name: string, text: string, label = ""): string[] {
  return text.split("\n").flatMap((line, i) => (INSTALL.test(line) ? [`${name}:${i + 1}${label}: ${line.trim()}`] : []));
}
