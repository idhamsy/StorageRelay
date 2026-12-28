import { builtinModules } from "node:module";
import { type AddressInfo, createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { ensure as ensureEmbeddedUi } from "./scripts/embed-ui.mjs";
import { callable } from "./test/fakes/common.js";
import { createRoutedFakeDropbox } from "./test/fakes/fake-dropbox.js";
import { createFakeGdrive } from "./test/fakes/fake-gdrive.js";
import { createRoutedFakeGraph } from "./test/fakes/fake-graph.js";
import { fakeOAuth } from "./test/fakes/fake-oauth.js";
import { createRoutedFakePcloud } from "./test/fakes/fake-pcloud.js";
import { fakeS3 } from "./test/fakes/fake-s3.js";
import { startFakeSftp } from "./test/fakes/fake-sftp.js";
import { fakeWebdav } from "./test/fakes/fake-webdav.js";

// The Worker imports the generated web UI module: where no build has made it, a stub stands in.
ensureEmbeddedUi();

/**
 * Fake Cloudflare Access team for the workerd tests. Test bindings set ACCESS_TEAM_DOMAIN to
 * `access.fake.test`, so the Worker's production JWKS URL (`https://<team>/cdn-cgi/access/certs`)
 * lands here. The private half reaches the tests as the TEST_ACCESS_PRIVATE_JWK binding so they
 * can mint tokens the Worker accepts; it exists only for this test run.
 */
const ACCESS_KID = "fake-access-key-1";
const accessKeyPair = (await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
)) as CryptoKeyPair;
const accessPublicJwk = {
  ...(await crypto.subtle.exportKey("jwk", accessKeyPair.publicKey)),
  kid: ACCESS_KID,
  alg: "RS256",
  use: "sig",
};
const accessPrivateJwk = {
  ...(await crypto.subtle.exportKey("jwk", accessKeyPair.privateKey)),
  kid: ACCESS_KID,
  alg: "RS256",
};
let accessCertsRequests = 0;

function fakeAccess(request: Request): Response {
  const { pathname } = new URL(request.url);
  if (pathname === "/cdn-cgi/access/certs") {
    accessCertsRequests++;
    return Response.json({ keys: [accessPublicJwk] });
  }
  // Lets a test check that the Worker caches the JWKS instead of fetching it per request.
  if (pathname === "/__test/certs-requests") return Response.json({ count: accessCertsRequests });
  return new Response("not found", { status: 404 });
}

/**
 * The Google Drive and Microsoft Graph fakes the Worker reaches through their real hostnames (D17):
 * guarded singletons (every test file shares them; resets and faults are scoped to a top-level
 * folder) that accept only the access tokens the fake token endpoint issued and has not expired
 * or revoked, so a test can expire or revoke a token mid-run. Graph's data URLs (upload sessions,
 * downloads, copy monitors) are served by the same Graph instance at data.graph.fake.test.
 */
const isLiveToken = (token: string) => fakeOAuth.isLive(token);
const routedGdrive = callable(createFakeGdrive({ guardControl: true, isLive: isLiveToken }));
const routedGraph = createRoutedFakeGraph({ isLive: isLiveToken });
/**
 * The Dropbox fake (test/fakes/fake-dropbox.ts), guarded like the two above: both of Dropbox's
 * hosts, api.dropboxapi.com (every path but the token endpoint) and content.dropboxapi.com.
 */
const routedDropbox = createRoutedFakeDropbox({ isLive: isLiveToken });
/**
 * The pCloud fake (test/fakes/fake-pcloud.ts): a guarded US account behind api.pcloud.com and a
 * guarded EU account behind eapi.pcloud.com (every path but the token endpoint). A token is live
 * only in the region the OAuth fake issued it for, so a token on the other region's host answers
 * 2094, as pCloud's did (G4), and `userinfo` answers the userid the token's code was
 * registered with (`/__pcloud_code { userid }`), so two pCloud accounts can be connected; a token
 * that a later token of the same client ID, userid and region ended answers 2095 (R22, the OAuth fake's
 * `pcloudEnded`). No
 * other host under pcloud.com is routed (my.pcloud.com and any content host included): a fetch
 * of one gets the 502 below and fails the test.
 */
const routedPcloud = createRoutedFakePcloud({
  isLive: (token, region) => fakeOAuth.pcloudRegionOf(token) === region,
  useridOf: (token) => fakeOAuth.pcloudUseridOf(token),
  isEnded: (token) => fakeOAuth.pcloudEnded(token),
});

/**
 * Every outbound `fetch` made by the Worker under test lands here (Miniflare's
 * `outboundService`), in this Node process. Tests never reach the real network.
 */
async function routeToFakes(request: Request): Promise<Response> {
  const { hostname: host, pathname } = new URL(request.url);
  switch (host) {
    case "s3.fake.test":
      return fakeS3(request);
    case "dav.fake.test":
      return fakeWebdav(request);
    case "access.fake.test":
      return fakeAccess(request);
    case "sftp.fake.test":
      return sftp.control(request);
    case "www.googleapis.com":
      return routedGdrive(request);
    case "oauth2.googleapis.com":
    case "login.microsoftonline.com":
      return fakeOAuth(request);
    case "graph.microsoft.com":
    case "data.graph.fake.test":
      return routedGraph(request);
    case "api.dropboxapi.com":
      // Dropbox's token endpoint is the OAuth fake's (Dropbox plan Task 2); the rest of the
      // host is the Dropbox data fake's (Task 3a).
      if (pathname === "/oauth2/token") return fakeOAuth(request);
      return routedDropbox(request);
    case "content.dropboxapi.com":
      return routedDropbox(request);
    case "api.pcloud.com":
    case "eapi.pcloud.com":
      // pCloud's token endpoint, on both regions' hosts, is the OAuth fake's (pCloud plan Task
      // 2); the rest of both hosts is the pCloud data fake's (Task 3a).
      if (pathname === "/oauth2_token") return fakeOAuth(request);
      return routedPcloud(request);
    default:
      return new Response(`no fake server for host ${host}`, { status: 502 });
  }
}

/**
 * TCP probe (test/worker/providers/tcp-probe.test.ts): can a `connect()` from cloudflare:sockets
 * inside the pool's workerd reach a socket on 127.0.0.1 at all? A `node:net` echo server in this
 * Node process, on a port the OS picks, unref'd so it never keeps the run alive. Its port reaches
 * the tests as the TEST_TCP_ECHO_PORT binding.
 */
const tcpEcho = createServer((socket) => {
  socket.on("error", () => undefined);
  socket.pipe(socket);
});
await new Promise<void>((resolve, reject) => {
  tcpEcho.once("error", reject);
  tcpEcho.listen(0, "127.0.0.1", () => resolve());
});
tcpEcho.unref();
process.once("exit", () => tcpEcho.close()); // best effort; unref'd already
const tcpEchoPort = (tcpEcho.address() as AddressInfo).port;

/**
 * The test SFTP server (test/fakes/fake-sftp.ts): three ssh2 servers on 127.0.0.1, ports the OS
 * picks, keys generated for this run. Its control API is routed from http://sftp.fake.test; the
 * worker tests dial it over TCP (the probe above passed), through test/worker/sftp-dial.ts.
 */
const sftp = await startFakeSftp();

/**
 * ssh2 in the pool. The pool loads a CommonJS package's own `require`s straight from disk
 * (module fallback), past every Vite alias, so ssh2 is pre-bundled instead
 * (`deps.optimizer.ssr`), with two rolldown plugins:
 * - ssh2's poly1305 module becomes vendor/ssh2-poly1305-stub.cjs, as wrangler.jsonc "alias" does
 *   for the deployed bundle (workerd refuses its WASM; ssh2 waits for it before every connect);
 * - Node built-ins stay external `require`s that workerd's nodejs_compat serves. With the pool's
 *   webworker SSR target Vite would otherwise swap them for empty browser stubs.
 * The deep ssh2 paths the tests import are entries too, so they share the bundle's modules.
 */
const SSH2_POLY1305_STUB = fileURLToPath(new URL("./vendor/ssh2-poly1305-stub.cjs", import.meta.url));
const SSH2_CRYPTO_JS = /[\\/]ssh2[\\/]lib[\\/]protocol[\\/]crypto\.js$/;
const ssh2ForWorkerd = [
  {
    name: "storagerelay:ssh2-poly1305-stub",
    resolveId(source: string, importer: string | undefined) {
      const fromSsh2Crypto = importer !== undefined && SSH2_CRYPTO_JS.test(importer);
      return source === "./crypto/poly1305.js" && fromSsh2Crypto ? SSH2_POLY1305_STUB : null;
    },
  },
  {
    name: "storagerelay:node-builtins-external",
    resolveId(source: string) {
      const name = source.startsWith("node:") ? source.slice(5) : source;
      return builtinModules.includes(name) ? { id: `node:${name}`, external: true } : null;
    },
  },
];

const base64Of = (byte: number) => Buffer.alloc(32, byte).toString("base64");

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // A non-uniform constant: the Worker refuses keys with all bytes equal (R8, R9).
          MASTER_KEY: Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff)).toString("base64"),
          APP_SECRET: base64Of(0x02),
          DEV_BYPASS_ACCESS: "false",
          // The fakes (s3.fake.test, dav.fake.test) speak plain http; production never sets this.
          ALLOW_LOCAL_HTTP: "true",
          ACCESS_TEAM_DOMAIN: "access.fake.test",
          ACCESS_AUD: "test-aud",
          // The one user. A test that needs another identity goes through
          // test/worker/second-user.ts; a refused person is stranger@example.com.
          ALLOWED_EMAILS: "alice@example.com",
          TEST_ACCESS_PRIVATE_JWK: accessPrivateJwk,
          TEST_TCP_ECHO_PORT: tcpEchoPort,
          TEST_SFTP: { transport: "tcp", servers: sftp.servers, keys: sftp.keys },
          TEST_MIGRATIONS: await readD1Migrations(
            fileURLToPath(new URL("./migrations", import.meta.url)),
          ),
        },
        // A second, empty database for test/worker/migration-0007.test.ts (migrations applied by
        // hand); test-only, never in wrangler.jsonc. Miniflare merges this record with the DB
        // binding read from wrangler.jsonc (mergeWorkerOptions: record + record → Object.assign).
        d1Databases: { MIGRATION_DB: "migration-scratch" },
        // Miniflare hands the handler its own undici Request and accepts any Response-like.
        outboundService: (request) => routeToFakes(request as unknown as Request),
      },
    }),
  ],
  // The engine's test seams (`__testing` in src/workflows/transfer-run.ts); wrangler.jsonc
  // defines it false for a deployed Worker.
  define: { __STORAGERELAY_TEST_SEAMS__: "true" },
  resolve: {
    alias: {
      // Tests run against the library source, never a stale dist build.
      "@storagerelay/crypto": fileURLToPath(
        new URL("./packages/crypto/src/index.ts", import.meta.url),
      ),
    },
  },
  test: {
    name: "worker",
    include: ["test/worker/**/*.test.ts"],
    setupFiles: ["test/worker/setup.ts"],
    // workerd start-up and D1 migrations per file are slow under a loaded machine; generous
    // limits keep a starved run from failing on time alone.
    testTimeout: 30_000,
    hookTimeout: 60_000,
    deps: {
      optimizer: {
        ssr: {
          enabled: true,
          include: ["ssh2", "ssh2/lib/protocol/crypto.js", "ssh2/lib/protocol/constants.js"],
          rolldownOptions: { plugins: ssh2ForWorkerd },
        },
      },
    },
  },
});
