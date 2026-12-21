// How a worker test reaches the test SFTP server (test/fakes/fake-sftp.ts, started by
// vitest.worker.config.ts in the vitest main process, listening on 127.0.0.1). The TCP probe
// (test/worker/providers/tcp-probe.test.ts) passed, so the transport is "tcp": the adapter's
// default `dial` (cloudflare:sockets) connects to 127.0.0.1 and the server's port, and no test
// dial is injected. Every SFTP worker test (Tasks 5–11) builds its provider through
// `sftpTestDeps` or `sftpTestListener`, so a change of transport stays in this one file.
//
// The fake is one instance shared by every worker test file. A test that looks at connections
// (the `__log` connection events, `__stats` counts, `connect` faults) uses its own tagged
// listener (`sftpTestListener`) and passes `tag=` to those endpoints, so another file's
// connections cannot show up in what it asserts.
import { env } from "cloudflare:workers";
import type { Duplex } from "node:stream";
import type { FakeSftpHostKeyKind, FakeSftpServerName } from "../fakes/fake-sftp.js";

/**
 * The part of `SftpDeps` (src/providers/sftp-conn.ts, Task 5) a test transport sets. Structural,
 * so it is assignable to `SftpDeps`; Task 5 may replace it with `SftpDeps` itself.
 */
export interface SftpTestDeps {
  dial?: (host: string, port: number) => Promise<Duplex>;
}

export interface SftpTestTarget {
  host: string;
  port: number;
  deps: SftpTestDeps;
}

function tcpOnly(): void {
  const { transport } = env.TEST_SFTP;
  if (transport !== "tcp") {
    throw new Error(
      `TEST_SFTP.transport is "${transport}": only "tcp" is implemented (the TCP probe passed, so the WebSocket tunnel was not built)`,
    );
  }
}

/** Host, port and deps for the fake's shared port of `server` (fine for tests that only look at files). */
export function sftpTestDeps(server: FakeSftpServerName): SftpTestTarget {
  tcpOnly();
  return { host: "127.0.0.1", port: env.TEST_SFTP.servers[server].port, deps: {} };
}

/**
 * A port of the fake's `server` for this test alone (`POST /<server>/__listener`), over the same
 * tree. Its connections carry `tag` in the fake's log; pass `tag=` to `__log` and `__stats`, and
 * `tag` to `__fault` (required for `op: "connect"`) and to `__reset`. `tag` must be unused
 * (1–64 of A–Z a–z 0–9 . _ -); omitted, the fake picks one. Close it with
 * `POST /<server>/__unlisten { tag }`, or leave it (it is unref'd and dies with the run).
 * `options.kex` limits the listener's key exchanges to those names; `options.hostKeys` makes it
 * serve exactly those host keys, whose types and fingerprints come back as `hostKeys` (in the
 * order asked). Without options the listener is built as the shared port is.
 */
export async function sftpTestListener(
  server: FakeSftpServerName,
  tag?: string,
  options: SftpListenerOptions = {},
): Promise<SftpTestTarget & { tag: string; hostKeys?: FakeHostKey[] }> {
  tcpOnly();
  const res = await fetch(`http://sftp.fake.test/${server}/__listener`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...(tag === undefined ? {} : { tag }), ...options }),
  });
  if (!res.ok) throw new Error(`fake SFTP __listener: ${res.status} ${await res.text()}`);
  const given = (await res.json()) as { port: number; tag: string; hostKeys?: FakeHostKey[] };
  return {
    host: "127.0.0.1",
    port: given.port,
    tag: given.tag,
    deps: {},
    ...(given.hostKeys !== undefined ? { hostKeys: given.hostKeys } : {}),
  };
}

/** What a listener may be opened with (test/fakes/fake-sftp.ts, `POST /__listener`). */
export interface SftpListenerOptions {
  kex?: string[];
  hostKeys?: FakeSftpHostKeyKind[];
}

/** A host key a listener serves: its type ("ssh-rsa", "ecdsa-sha2-nistp384", …) and fingerprint. */
export interface FakeHostKey {
  type: string;
  sha256: string;
}
