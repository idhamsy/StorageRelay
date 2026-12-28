# Contributing to StorageRelay

Thank you for helping. This page is for anyone outside the project who wants to send a change:
how to set up, what the checks are, and the rules reviewers hold every change to.

**Security problems never go into a public issue or pull request.** Report them privately, as
[docs/SECURITY.md](docs/SECURITY.md) explains.

## Setup

You need Node.js 22 or later and git.

```sh
git clone https://github.com/idhamsy/StorageRelay.git
cd StorageRelay
npm ci
```

`npm ci` installs exactly the locked versions and runs no dependency's install script:
`.npmrc` sets `ignore-scripts=true` for the whole repository. Nothing here needs one (`ssh2`'s
native add-on could not load in a Worker anyway; `esbuild` and `workerd` use their prebuilt
platform packages). See
[Dependency install scripts never run](docs/development.md#dependency-install-scripts-never-run).

The four checks every pull request must pass (CI runs them too):

| Command | What it covers |
|---|---|
| `npm run typecheck` | TypeScript, no emit: the crypto and CLI packages, the Worker, the web UI and the test code (`tsconfig.test.json` covers the package tests and the smoke test). |
| `npm test` | Every test project: crypto, CLI, the Worker (inside the workerd runtime), the web UI's modules, and in Node the test SFTP server and the checks that read the repository's files. |
| `npm run lint` | Biome's lint rules (`biome.jsonc`; lint only: the formatter and import sorting are off). |
| `npm run build` | The crypto and CLI packages, then the web UI into `dist/client` and into the Worker's bundle (`src/ui/embedded.gen.ts`, generated, not in git). |

`npm test` starts a workerd runtime for every Worker test file, so the whole suite takes several
minutes and keeps the CPU busy. While you work, run one file:

```sh
npm test -- test/web/text.test.ts
```

The browser smoke test (`npm run test:e2e`, Playwright with Chromium, `test/e2e/`) runs in CI, in
a job of its own. Its launcher refuses to start unless `CI` is set, or when a `.dev.vars` or
`.env` file exists in the repository root, so a real key on your computer can never be picked
up. It starts two `wrangler dev` instances bound to `127.0.0.1` only: one with the Access check
switched off (`DEV_BYPASS_ACCESS`, passed to that process alone) and random throwaway keys, one
not set up at all (its pages must be the "Setup required" page). Storage is the test SFTP
server, in the same process. Wrangler's output goes to log files with every line that holds a
piece of a key dropped. The ten tests cover the app loading with a clean console, the remote
form's host-key confirmation, the mirror switch, a job changed in another tab, a backup and a
decrypted download, and the approval of a large deletion. They also cover the Settings page's
Notifications card without an email binding, the Dropbox and pCloud remote forms and a pCloud
remote's reconnect note (no request reaches Dropbox or pCloud), and the styled setup page.

## Dependencies

A new or upgraded dependency is the riskiest change a pull request can make, so:

- **Versions more than 14 days old only.** Freshly published versions are the main window for
  supply-chain attacks. `npm run check:deps` checks every locked version (it reads publish dates
  from the npm registry) and must report 0 violations; CI runs it before `npm ci`. It also checks
  that each lockfile entry's `resolved` is that package's own tarball on the public registry and
  that its `integrity` is the one the registry publishes, and it allows nothing in `.npmrc` but
  comments and `ignore-scripts=true`. A hand-edited lockfile fails it: change dependencies with
  `npm install`, never by editing `package-lock.json`.
- **Established packages only**, with many downloads and dependents. Prefer what the project
  already uses, or the platform's own API.
- **Exact pins** in `package.json` (no `^` or `~`), with the lockfile updated in the same commit.
- **In the pull request, state** the package, its version, its publish date and its weekly
  downloads, and why it is needed.
- **`.npmrc`'s `ignore-scripts=true` is never removed.** If a package truly needs its install
  script, say so in the pull request; it is then run for that one package only, after reading it
  (`npm rebuild <package> --ignore-scripts=false`).
- **Permissive licences only, and the notices kept current.** Every package that ships (each
  entry of `package-lock.json` not marked `"dev": true`) must have one of MIT, BSD-2-Clause,
  BSD-3-Clause, ISC, Apache-2.0, 0BSD, Unlicense or CC0-1.0, or an `OR` of these. A package
  whose `package.json` declares no licence needs an entry in the test's exception list with the
  version whose licence file was read and the reason; an upgrade of that package fails the test
  until the entry is reviewed again. A package built into the app goes into
  [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md): a table row and a `## <name> <version>`
  section with its licence, an `https` source link and its licence text in one fenced block.
  `npm test` (`test/node/third-party-licences.test.ts`) fails when a package that ships is
  missing there, or listed at another version or licence, or when its text is missing, shorter
  than a full licence, not of the stated licence, or without a copyright line (a public-domain
  dedication for the Unlicense or CC0). Whether the text is word for word the one the package
  ships is not checked by the test: copy it from the package's own licence file and compare it
  when you upgrade. A package that only the development tools use is a `devDependency`, but
  one that `src/`, `shared/` or `web/src/` imports is built into the app: it belongs in
  `dependencies`, and in the notices. Third-party code copied under `vendor/` is listed in the
  notices by hand.
- **A new package inside the Worker bundle fails CI on purpose.** The CI job lists the npm
  packages the bundled Worker contains and compares the list with the expected one. A change to
  that list is a security decision, made in the pull request, not a side effect.

## Code rules reviewers hold to

- **The nonce-reuse rule.** A chunk of a file may be encrypted again under the same file key and
  nonce prefix only if its plaintext is byte for byte the same as the first time; when in doubt,
  the engine discards the plan and starts the file again with a fresh key. See
  [FORMAT.md §9.3](docs/FORMAT.md#93-nonce-uniqueness-for-file-contents-and-the-nonce-reuse-rule).
- **No path or secret in logs or URLs.** Logs, audit rows and error texts never hold a key,
  credential, token, file name or path. Error texts are fixed sentences. Paths travel in request
  bodies, never in a URL.
- **The content security policy stays as it is** (`src/auth/security.ts`): no inline `<script>`,
  no `<style>` element or `style` attribute, and only same-origin files.
- **Migrations are forward-only.** A schema change is a new numbered file under `migrations/`;
  a migration that has shipped is never edited. A table rebuild must carry every column and every
  table that references it.
- **Tests first.** Write the failing test, then the change. A bug fix comes with a test that
  fails without it.

## Commits and pull requests

- Commit messages use conventional prefixes: `feat:`, `fix:`, `docs:`, `test:`, `chore:`,
  `ci:`.
- One topic per pull request.
- Security problems go through [docs/SECURITY.md](docs/SECURITY.md), not a pull request.

**How a pull request lands.** This public repository receives release snapshots only: one
commit per release, made from the maintainer's development repository, so a pull request is
never merged here. When a pull request is accepted, the maintainer applies it in the
development repository, crediting you with a `Co-authored-by:` trailer; it appears in the next
release snapshot, whose commit carries the same credit, and the pull request is then closed
with a link to that release.

To try the app on your computer, follow [Local preview](docs/development.md#local-preview).
`npm run dev` and `npm run preview` bind `wrangler dev` to `127.0.0.1` only (open
`http://127.0.0.1:8787`); keep it that way.
**Never run `wrangler dev` on a non-loopback interface (for example `--ip 0.0.0.0`) with
`DEV_BYPASS_ACCESS=true`:** anyone who can reach that port could use the app without signing
in. Use throwaway keys for a preview, never your real ones.

## Licence

This project is licensed under the Apache License 2.0 ([LICENSE](LICENSE)). By sending a
contribution, you agree that it is licensed under the same terms.
