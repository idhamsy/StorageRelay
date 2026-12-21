import { describe, expect, it } from "vitest";
import { INSTALL, joinContinuations, NAME, SCOPE } from "../node/install-command.js";

/**
 * The install-command pattern's own cases (the pattern and why: test/node/install-command.ts).
 * The scan of every user-facing file in the repository is
 * test/node/no-unpublished-cli-install-scan.test.ts: it reads the files from disk, because a
 * Vite glob here returns CSS files as empty strings and skips some folders.
 */
describe("no install command for the unpublished CLI (scoped or unscoped name)", () => {
  it("a command split across lines with a backslash is caught", () => {
    for (const split of [`npx \\\n  ${SCOPE}/cli restore --key-file key.txt`, `npm install -g \\\r\n    ${NAME}`]) {
      // Line by line, neither half is a command the pattern can see …
      for (const line of split.split("\n")) expect(INSTALL.test(line), line).toBe(false);
      // … joined, the whole command is.
      const joined = joinContinuations(split);
      expect(joined).not.toContain("\n");
      expect(INSTALL.test(joined), joined).toBe(true);
    }
    // A line that only ends in a backslash is joined with nothing else changed.
    expect(joinContinuations("a \\\nb\nc")).toBe("a  b\nc");
  });

  it("the pattern catches the forms it is meant to", () => {
    for (const bad of [
      `npx ${SCOPE}/cli restore`,
      `npx -y ${SCOPE}/cli`,
      `npm i -g ${SCOPE}/cli`,
      `npm install ${SCOPE}/cli@0.1.0`,
      `pnpm dlx ${SCOPE}/cli`,
      `bunx ${SCOPE}/cli`,
      `npx ${NAME} restore --key-file key.txt`,
      `npx -y ${NAME}`,
      `npx --package=${NAME} ${NAME} restore`,
      `npm i -g ${NAME}`,
      `npm install -g ${NAME}`,
      `npm install --global ${NAME}@0.1.0`,
      `npm i ${NAME}`,
      `yarn global add ${NAME}`,
      `<code>npx ${NAME}</code>`,
      `npx ${NAME}-cli`,
      `npm i -g ${NAME}-cli@0.1.0`,
      `npx ${NAME}-cli restore`,
      `npx ${NAME}-crypto`,
      `npx storage-relay restore`,
      `npx storage_relay`,
      `pnpm dlx storage-relay-cli`,
      `bunx ${NAME}.cli`,
    ]) {
      expect(INSTALL.test(bad), bad).toBe(true);
    }
    for (const ok of [
      `"name": "${SCOPE}/cli"`,
      `node packages/cli/bin/${NAME}.js restore`,
      `npx tsc -b packages/crypto packages/cli`,
      `npm ci --ignore-scripts`,
      `node node_modules/typescript/bin/tsc -b packages/crypto packages/cli`,
      `npx wrangler d1 create ${NAME} --binding DB`,
      `git clone https://github.com/idhamsy/StorageRelay.git`,
      `the offline <code>${NAME}</code> tool from the project's source code (it is not published as a package, so do not install one by that name)`,
      `Run \`${NAME} --help\` for the full list.`,
    ]) {
      expect(INSTALL.test(ok), ok).toBe(false);
    }
  });
});
