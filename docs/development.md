# Development

Part of the StorageRelay documentation: back to the [README](../README.md).

- [Local preview](#local-preview)
- [Commands and checks](#commands-and-checks)
- [Dependency install scripts never run](#dependency-install-scripts-never-run)
- [How `ssh2` runs inside a Worker](#how-ssh2-runs-inside-a-worker)

## Local preview

You can run the app on your computer without a Cloudflare account. Cloudflare
Access cannot run locally, so a development-only switch skips it for requests
to `localhost` or `127.0.0.1` from your own machine.

```sh
npm ci
cp .dev.vars.example .dev.vars
```

Edit `.dev.vars` (git ignores it): set `MASTER_KEY` and `APP_SECRET` to the
output of `openssl rand -base64 32` (use throwaway keys, not your real ones),
and uncomment `DEV_BYPASS_ACCESS=true`. The preview needs no Access set-up and
no `ALLOWED_EMAILS`: leave it empty in `.dev.vars`. Then start the app:

```sh
npm run preview
```

Open <http://127.0.0.1:8787> (or <http://localhost:8787> where `localhost`
resolves to `127.0.0.1`). `npm run preview` builds the web UI, creates or
updates the local database tables (`wrangler d1 migrations apply DB --local`;
when it asks "About to apply N migration(s)… continue?", answer `y`; later runs
print "No migrations to apply!") and runs `wrangler dev --ip 127.0.0.1`. Both
`npm run preview` and `npm run dev` listen on `127.0.0.1` only, so nothing else
on your network can reach the app. The local database and its data live in
`.wrangler/`. A Google Drive, OneDrive or Dropbox connection in the preview uses the
redirect URI of the address you opened (the **Connect** form shows it), so
register that exact one with your OAuth app.

> **Never run `wrangler dev` on a non-loopback interface (for example
> `--ip 0.0.0.0`) with `DEV_BYPASS_ACCESS=true`.** The bypass is meant for
> requests from your own machine; exposed on your network, anyone who can
> reach that port could use the app without signing in: under `wrangler dev`
> a client can send the headers the bypass looks at itself, so the address
> the server listens on is the only protection. `DEV_BYPASS_ACCESS`
> never belongs in `wrangler.jsonc` or in the deployed Worker's settings.

The deployed app accepts only `https://` storage addresses. For a local test
server over plain http on `localhost` or `127.0.0.1` (for example MinIO),
uncomment `ALLOW_LOCAL_HTTP=true` in `.dev.vars`. The same switch lets an SFTP
remote use the host `127.0.0.1` or `localhost` (exactly those two; `::1` stays
refused), for example the test SFTP server (`test/fakes/run-fake-sftp.mjs`).
Scheduled jobs do not fire on their own under `wrangler dev`.

## Commands and checks

```sh
npm ci
npm run typecheck    # crypto, CLI, Worker, web UI and the test code
npm run lint         # Biome, lint rules only (the formatter is off)
npm test             # all test projects (crypto, CLI, Worker in workerd, web, Node)
npm run build        # crypto and CLI packages, then the web UI into dist/client and into the Worker's bundle
                     # (src/ui/embedded.gen.ts, generated, not in git)
npm run check:deps   # every locked dependency must be more than 14 days old
npm run gen-vectors  # builds the crypto package, checks the committed test vectors
```

`npm run dev` without a build serves no web UI and says so. After a change to
the UI, run `npm run build:web`.

`npm run typecheck` also covers the tests of the crypto and CLI packages and
the browser smoke test (`tsconfig.test.json`). `npm run gen-vectors` only
checks by default; `npm run gen-vectors -- --write` rewrites the negative
vectors file and writes the long-name vectors file only when it is absent. It
never rewrites the normative positive file or a committed long-name file, and
writes nothing when either differs from what it builds (see
[docs/FORMAT.md](FORMAT.md), "Test vectors").

The browser smoke test (`npm run test:e2e`, Playwright with Chromium) runs in
CI only: its launcher refuses to start unless `CI` is set, or when a
`.dev.vars` or `.env` file is in the repository root. It starts the app with
`wrangler dev` on `127.0.0.1` only, with random throwaway keys and the test
SFTP server as its storage, so it needs no network but the browser download.

CI runs all of these but `gen-vectors` (a test in `npm test` rebuilds the
vectors from the library source and compares them with the committed files)
on every push and pull request (`.github/workflows/ci.yml`), and the smoke
test in a job of its own. How to send a change:
[CONTRIBUTING.md](../CONTRIBUTING.md). What changed in each release:
[CHANGELOG.md](../CHANGELOG.md). How to report a vulnerability:
[docs/SECURITY.md](SECURITY.md).

When this release was prepared, `npm audit` reported no vulnerabilities, for
the production dependencies and for all of them. `undici` and `zod` come only
from the development tools (`wrangler`, `miniflare` and the Workers test
plugin); `package.json` pins them to fixed versions through `overrides`. None
of the development tools is part of the deployed Worker: besides the app's own
code, the Worker bundle contains only `hono`, `jose`, `aws4fetch`, and `ssh2`
with its dependencies `asn1`, `bcrypt-pbkdf`, `safer-buffer` and `tweetnacl`,
plus the two in-repo stubs under `vendor/` (CI checks the list). They do run
in the local `wrangler dev` process, which is one more reason to keep a local
preview on `127.0.0.1` only (`npm run dev` and `npm run preview` bind it).

`npm run check:deps` also binds every entry of `package-lock.json` to its own
tarball on the public npm registry and to the integrity the registry publishes
for it, and refuses an `.npmrc` with anything but comments and
`ignore-scripts=true`, so a hand-edited lockfile fails it.

## Dependency install scripts never run

`.npmrc` sets `ignore-scripts=true` for the whole repository, so no
dependency's `preinstall`, `install`, `postinstall` or `prepare` script runs on
`npm ci` or `npm install`. `ssh2` has an `install` script that compiles a
native add-on with node-gyp, which a Worker could not load anyway, and npm
cannot turn scripts off for one package only. The other packages with install
scripts need none: `esbuild` and `workerd` fall back to their prebuilt
platform packages, and `fsevents` (macOS only, optional) ships its binary
prebuilt. `npm run <script>` still runs the script you name,
but its `pre<script>` and `post<script>` hooks are skipped too (no script here
has one). To run one dependency's script deliberately, after reading it:
`npm rebuild <package> --ignore-scripts=false`. Guarded by
`test/worker/config.test.ts` (".npmrc" and "the lockfile links cpu-features to
the stub and lists only the known install scripts").

## How `ssh2` runs inside a Worker

`ssh2@1.17.0` (pinned exactly) is loaded lazily, on the first SFTP connection,
so a Worker that serves only the UI or S3 and WebDAV jobs does not pay for it.
It needs three small shims, each tied to an `ssh2` internal, so an upgrade of
`ssh2` means checking them again:

- **The `cpu-features` stub.** `ssh2/lib/protocol/constants.js` requires
  `cpu-features` inside a `try`/`catch`, only to order its default ciphers by
  the CPU's features (the app pins its own list). The real package is a native
  add-on; `package.json` instead declares `cpu-features` as a root dependency
  on `file:./vendor/cpu-features-stub`, a package that only throws, so the
  real one is never downloaded. Guarded by `test/worker/config.test.ts` ("ssh2
  is pinned exactly and cpu-features is the in-repo stub, declared as a root
  dependency", and the lockfile test above).
- **The `__dirname` prelude.** `ssh2/lib/agent.js` evaluates
  `resolve(__dirname, …)` (the Windows Pageant helper's path) when it loads,
  and workerd has no `__dirname`. `src/providers/sftp-prelude.ts` sets
  `globalThis.__dirname` to a constant that is never used; `sftp-conn.ts`
  imports it first and loads `ssh2` only with `await import("ssh2")`. Guarded
  by `test/worker/providers/ssh2-load.test.ts` ("ssh2 loads under workerd
  after the prelude, with no native binding") and the config test that
  `wrangler.jsonc` has no `__dirname` define.
- **The poly1305 stub.** `ssh2/lib/protocol/crypto.js` starts an Emscripten
  WebAssembly module (`crypto/poly1305.js`, used only by chacha20-poly1305)
  when it loads, and `Client.connect` waits for it before every connection;
  workerd refuses to compile WebAssembly from bytes at run time, so without
  the stub no SFTP connection could be made. `wrangler.jsonc`'s `alias` maps
  `./crypto/poly1305.js` to `vendor/ssh2-poly1305-stub.cjs`, which resolves at
  once and throws if chacha20 were ever used (it is never offered). Guarded by
  `ssh2-load.test.ts` ("ssh2's crypto.init resolves in workerd (the poly1305
  stub), and no native binding is present", and "workerd refuses to compile
  WebAssembly from bytes at request time") and `config.test.ts` ("wrangler.jsonc
  declares exactly one alias, ssh2's poly1305 module to the in-repo stub, and
  no __dirname define").

The vitest worker pool cannot use that alias (it hands `ssh2`'s nested
`require`s straight to workerd), so `vitest.worker.config.ts` pre-bundles
`ssh2` (`test.deps.optimizer.ssr`) with a plugin that swaps in the same stub
and keeps Node built-ins external. The pre-bundle cache is not keyed on the
stub's contents: after editing a stub, delete `node_modules/.vite`. The SFTP
adapter also reads three `ssh2` internals (`_extensions`, `_maxReadLen` and
`_maxWriteLen`, `outgoing.state`); `test/worker/providers/sftp.test.ts` and
`sftp-conn.test.ts` check them on a live session.

The SFTP tests run against `test/fakes/fake-sftp.ts`, a test SSH server built
on `ssh2`'s server mode that listens on `127.0.0.1` only; no test reaches a
real server.
