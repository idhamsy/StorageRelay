// The SSH connection layer (src/providers/sftp-conn.ts; Plan 3B Task 5, Review Focus 1 and 5),
// inside workerd, over cloudflare:sockets to the test SFTP server on 127.0.0.1
// (test/fakes/fake-sftp.ts). Every connection goes through test/worker/sftp-dial.ts. Tests that
// look at connections (the fake's log and counts, `connect` faults) use their own tagged
// listener, so another file's connections never show up in what they assert; the listeners are
// closed in afterAll (a fixed tag left open would be refused on a watch-mode re-run, so the fake
// picks the tags).
import { generateKeyPairSync } from "node:crypto";
import { env } from "cloudflare:workers";
import type { AnyAuthMethod, NextAuthHandler, ParsedKey, PublicKeyAuthMethod } from "ssh2";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  __testing,
  fetchHostKey,
  fingerprintOf,
  HOST_KEY_FETCH_TIMEOUT_MS,
  HOST_KEY_PATTERN,
  hostKeyOrderFor,
  openSftp,
  presentedHostKey,
  privateKeyProblem,
  SFTP_ALGORITHMS,
  SFTP_TIMEOUTS,
  type SftpDeps,
  sftpError,
  type SftpLogin,
  socketHostname,
  UNTYPED_PIN_HOST_KEY_ORDER,
} from "../../../src/providers/sftp-conn.js";
import { AuthExpired, Fatal, isConnectFatal, NotFound, ProviderError, Transient } from "../../../src/providers/types.js";
import type { FakeSftpHostKeyKind, FakeSftpServerName } from "../../fakes/fake-sftp.js";
import { type FakeHostKey, type SftpListenerOptions, sftpTestDeps, sftpTestListener, type SftpTestTarget } from "../sftp-dial.js";

const CONTROL = "http://sftp.fake.test";
/** The fake's password account (test/fakes/fake-sftp.ts FAKE_SFTP_PASSWORD_USER / FAKE_SFTP_PASSWORD; that module is Node-only). */
const PASSWORD_USER = "test";
const PASSWORD = "test-password";
const KEY_USER = "key";
const WRONG_PIN = `SHA256:${"A".repeat(43)}`;
/** connectMs lowered so a stalled server fails fast; the others stay at their defaults. */
const QUICK = { ...SFTP_TIMEOUTS, connectMs: 1_000 };

interface LogEntry {
  seq: number;
  conn: number;
  op: string;
  detail?: Record<string, string>;
}

const listeners: Array<{ server: FakeSftpServerName; tag: string }> = [];

/** A tagged listener of the fake for this test alone (with its `kex` / `hostKeys` options); closed in afterAll. */
async function listener(
  server: FakeSftpServerName,
  options: SftpListenerOptions = {},
): Promise<SftpTestTarget & { tag: string; hostKeys?: FakeHostKey[] }> {
  const target = await sftpTestListener(server, undefined, options);
  listeners.push({ server, tag: target.tag });
  return target;
}

/** The host key of `type` a listener opened with `hostKeys` serves. */
function keyOf(target: { hostKeys?: FakeHostKey[] }, type: string): FakeHostKey {
  const key = target.hostKeys?.find((k) => k.type === type);
  if (key === undefined) throw new Error(`the listener serves no ${type} key: ${JSON.stringify(target.hostKeys)}`);
  return key;
}

afterAll(async () => {
  for (const { server, tag } of listeners) {
    await post(server, "__unlisten", { tag }).catch(() => undefined);
  }
});

async function post(server: FakeSftpServerName, endpoint: string, body: unknown): Promise<void> {
  const res = await fetch(`${CONTROL}/${server}/${endpoint}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`fake SFTP ${endpoint}: ${res.status} ${await res.text()}`);
}

async function log(server: FakeSftpServerName, tag: string): Promise<LogEntry[]> {
  const res = await fetch(`${CONTROL}/${server}/__log?tag=${encodeURIComponent(tag)}`);
  if (!res.ok) throw new Error(`fake SFTP __log: ${res.status}`);
  return (await res.json()) as LogEntry[];
}

async function openConnections(server: FakeSftpServerName, tag: string): Promise<number> {
  const res = await fetch(`${CONTROL}/${server}/__stats?tag=${encodeURIComponent(tag)}`);
  if (!res.ok) throw new Error(`fake SFTP __stats: ${res.status}`);
  return ((await res.json()) as { openConnections: number }).openConnections;
}

/** Polls `read` until `done` holds (the fake sees a close a moment after the client made it). */
async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string): Promise<T> {
  const until = Date.now() + 10_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** The tagged listener's log once its connection(s) closed. */
function closedLog(server: FakeSftpServerName, tag: string, connections = 1): Promise<LogEntry[]> {
  return waitFor(
    () => log(server, tag),
    (entries) => entries.filter((e) => e.op === "close").length >= connections,
    `${connections} close(s) on ${server}/${tag}`,
  );
}

const ops = (entries: LogEntry[]) => entries.map((e) => e.op);
const authOps = (entries: LogEntry[]) => ops(entries).filter((op) => op.startsWith("auth:"));

function passwordLogin(target: { host: string; port: number }, server: FakeSftpServerName, over: Partial<SftpLogin> = {}): SftpLogin {
  return {
    host: target.host,
    port: target.port,
    username: PASSWORD_USER,
    auth: "password",
    password: PASSWORD,
    privateKey: "",
    passphrase: "",
    hostKeySha256: env.TEST_SFTP.servers[server].hostKeySha256,
    ...over,
  };
}

function keyLogin(target: { host: string; port: number }, server: FakeSftpServerName, privateKey: string, passphrase = ""): SftpLogin {
  return passwordLogin(target, server, { username: KEY_USER, auth: "key", password: "", privateKey, passphrase });
}

/** The rejection of `promise` (fails the test if it resolves). */
async function rejection(promise: Promise<unknown>): Promise<ProviderError> {
  const outcome = await promise.then(
    (value) => ({ resolved: value }),
    (err: unknown) => ({ err }),
  );
  if (!("err" in outcome)) throw new Error("expected a rejection");
  expect(outcome.err).toBeInstanceOf(ProviderError);
  return outcome.err as ProviderError;
}

/** A dial that counts and never connects: for the cases that must refuse before any socket. */
function countingDial(): { dials: () => number; dial: NonNullable<SftpDeps["dial"]> } {
  let n = 0;
  return {
    dials: () => n,
    dial: async () => {
      n++;
      throw new Error("must not dial");
    },
  };
}

async function realpath(session: { sftp: import("ssh2").SFTPWrapper }, path: string): Promise<string> {
  return new Promise((resolve, reject) => session.sftp.realpath(path, (err, abs) => (err ? reject(err) : resolve(abs))));
}

describe("openSftp", () => {
  it.skipIf(env.TEST_SFTP.transport !== "tcp")(
    "connects with a password over the real socket path and negotiates aes128-ctr with hmac-sha2-256-etm",
    async () => {
      const target = await listener("main");
      expect(target.deps.dial).toBeUndefined(); // the default dial: cloudflare:sockets
      const session = await openSftp(passwordLogin(target, "main"), target.deps);
      try {
        expect(await realpath(session, ".")).toBe("/home/test");
      } finally {
        session.close();
      }
      const entries = await closedLog("main", target.tag);
      const handshake = entries.find((e) => e.op === "handshake");
      expect(handshake?.detail).toEqual({
        kex: "ecdh-sha2-nistp521",
        serverHostKey: "ssh-ed25519",
        cipher: "aes128-ctr",
        mac: "hmac-sha2-256-etm@openssh.com",
      });
      // Exactly one login attempt with exactly one method: no "none" probe, no second method.
      expect(authOps(entries)).toEqual(["auth:password:ok"]);
      expect(ops(entries).filter((op) => op === "connect")).toHaveLength(1);
    },
  );

  it("every name in SFTP_ALGORITHMS is in ssh2's supported list for its kind, inside workerd", async () => {
    // @ts-expect-error untyped internal module: what ssh2 decided it can offer in this runtime
    const constants = (await import("ssh2/lib/protocol/constants.js")).default as Record<string, unknown>;
    const lists = {
      cipher: "SUPPORTED_CIPHER",
      hmac: "SUPPORTED_MAC",
      kex: "SUPPORTED_KEX",
      serverHostKey: "SUPPORTED_SERVER_HOST_KEY",
      compress: "SUPPORTED_COMPRESSION",
    } as const;
    for (const kind of Object.keys(lists) as Array<keyof typeof lists>) {
      const supported = constants[lists[kind]];
      expect(Array.isArray(supported), lists[kind]).toBe(true);
      for (const name of SFTP_ALGORITHMS[kind]) expect(supported, `${lists[kind]} ⊇ ${name}`).toContain(name);
    }
    // AES-CTR only: chacha20-poly1305 (stubbed poly1305) and AES-GCM (workerd#8123) are never offered.
    expect(SFTP_ALGORITHMS.cipher).toEqual(["aes128-ctr", "aes256-ctr"]);
    expect(SFTP_ALGORITHMS.kex.some((k) => k.startsWith("curve25519"))).toBe(false);
    // The orders (plan 2026-12-15): P-521 and P-384, then groups 14 and 16 / RSA, before the
    // 256-bit curves; group 14 before group 16 (Revision 3: workerd's DH costs ~1 s vs ~5 s).
    expect(SFTP_ALGORITHMS.kex).toEqual([
      "ecdh-sha2-nistp521",
      "ecdh-sha2-nistp384",
      "diffie-hellman-group14-sha256",
      "diffie-hellman-group16-sha512",
      "ecdh-sha2-nistp256",
    ]);
    expect(SFTP_ALGORITHMS.serverHostKey).toEqual([
      "ecdsa-sha2-nistp521",
      "ecdsa-sha2-nistp384",
      "rsa-sha2-512",
      "rsa-sha2-256",
      "ssh-ed25519",
      "ecdsa-sha2-nistp256",
    ]);
    // A pin saved without a type keeps the order it was fetched under: written out, never derived (M2).
    expect(UNTYPED_PIN_HOST_KEY_ORDER).toEqual([
      "ssh-ed25519",
      "ecdsa-sha2-nistp256",
      "ecdsa-sha2-nistp384",
      "ecdsa-sha2-nistp521",
      "rsa-sha2-512",
      "rsa-sha2-256",
    ]);
  });

  it("a wrong pin is Fatal HostKeyMismatch before any login attempt, and is not retried; an empty pin fails closed the same way", async () => {
    for (const pin of [WRONG_PIN, ""]) {
      const target = await listener("main");
      const err = await rejection(openSftp(passwordLogin(target, "main", { hostKeySha256: pin }), target.deps));
      expect(err, pin).toBeInstanceOf(Fatal);
      expect(isConnectFatal(err), pin).toBe(true);
      expect(err.code, pin).toBe("HostKeyMismatch");
      expect(err.message, pin).toBe("sftp connect failed: HostKeyMismatch");
      // The presented fingerprint is kept for testConnection, never in the message.
      expect(presentedHostKey(err), pin).toBe(env.TEST_SFTP.servers.main.hostKeySha256);
      expect(err.message, pin).not.toContain("SHA256:");

      // One connection, refused during the key exchange: the server never saw a login.
      const entries = await closedLog("main", target.tag);
      expect(ops(entries), pin).toEqual(["connect", "kex-failed", "close"]);
    }
    expect(presentedHostKey(new Fatal("x", { code: "HostKeyMismatch" }))).toBeNull();
  });

  it("a server that closes the connection during login is AuthFailed, never retried (a retry would resend the password)", async () => {
    const target = await listener("main");
    await post("main", "__fault", { op: "auth", status: "drop", tag: target.tag });
    const err = await rejection(openSftp(passwordLogin(target, "main"), target.deps));
    expect(err).toBeInstanceOf(AuthExpired);
    expect(isConnectFatal(err)).toBe(true);
    expect(err.code).toBe("AuthFailed");
    expect(err.message).toBe(
      "sftp connect failed: AuthFailed (the server closed the connection during login: wrong credentials, or it blocked this address)",
    );
    const entries = await closedLog("main", target.tag);
    expect(ops(entries).filter((op) => op === "connect")).toHaveLength(1);
    expect(authOps(entries)).toEqual(["auth:password:dropped"]);
  });

  it("a wrong password is AuthExpired", async () => {
    const target = await listener("main");
    const err = await rejection(openSftp(passwordLogin(target, "main", { password: "not-the-password" }), target.deps));
    expect(err).toBeInstanceOf(AuthExpired);
    expect(isConnectFatal(err)).toBe(true);
    expect(err.code).toBe("AuthFailed");
    expect(err.message).toBe("sftp connect failed: AuthFailed");
    const entries = await closedLog("main", target.tag);
    expect(authOps(entries)).toEqual(["auth:password:fail"]); // one try, not one per method
  });

  it("each of the ed25519, ECDSA (P-256, P-384, P-521) and RSA keys logs in; the passphrase-protected key logs in with its passphrase", async () => {
    const { keys } = env.TEST_SFTP;
    const target = await listener("main");
    const cases: Array<[string, string, string]> = [
      ["ed25519", keys.ed25519, ""],
      ["ecdsa (P-256)", keys.ecdsa, ""],
      ["ecdsa (P-384)", keys.ecdsa384, ""],
      ["ecdsa (P-521)", keys.ecdsa521, ""],
      ["rsa", keys.rsa, ""],
      ["ed25519 with a passphrase", keys.ed25519Encrypted.key, keys.ed25519Encrypted.passphrase],
    ];
    for (const [name, privateKey, passphrase] of cases) {
      const session = await openSftp(keyLogin(target, "main", privateKey, passphrase), target.deps);
      try {
        expect(await realpath(session, "."), name).toBe("/home/key");
      } finally {
        session.close();
      }
    }
    const entries = await closedLog("main", target.tag, cases.length);
    // One signed login per key: the fake verified each signature (an ECDSA one included).
    expect(authOps(entries)).toEqual(cases.map(() => "auth:publickey:ok"));
  });

  it("ECDSA P-384 and P-521 keys made in workerd pass privateKeyProblem: workerd signs with them as ssh2 holds them", async () => {
    // The fake's ECDSA user keys (P-256, P-384, P-521) log in above; they were made in Node. This
    // checks keys made inside workerd: ssh2's parsed key signing through workerd's node:crypto.
    const ssh2 = (await import("ssh2")).default;
    for (const bits of [384, 521] as const) {
      const key = ssh2.utils.generateKeyPairSync("ecdsa", { bits }).private;
      expect((ssh2.utils.parseKey(key) as ParsedKey).type, String(bits)).toBe(`ecdsa-sha2-nistp${bits}`);
      expect(await privateKeyProblem(key, ""), String(bits)).toBeNull();
    }
  });

  it("the gcm-only server is Fatal NoCommonAlgorithm", async () => {
    const target = await listener("gcm");
    const err = await rejection(openSftp(passwordLogin(target, "gcm"), target.deps));
    expect(err).toBeInstanceOf(Fatal);
    expect(isConnectFatal(err)).toBe(true);
    expect(err.code).toBe("NoCommonAlgorithm");
    expect(err.message).toBe("sftp connect failed: NoCommonAlgorithm");
    const entries = await closedLog("gcm", target.tag);
    expect(ops(entries)).toEqual(["connect", "kex-failed", "close"]);
  });

  it("openSftp refuses 10.0.0.5 and 127.0.0.1-without-the-switch with HostNotAllowed and never dials", async () => {
    const counting = countingDial();
    const cases: Array<{ host: string; port: number; vars: { ALLOW_LOCAL_HTTP?: string } }> = [
      { host: "10.0.0.5", port: 22, vars: { ALLOW_LOCAL_HTTP: "true" } },
      { host: "127.0.0.1", port: 22, vars: {} },
      { host: "LOCALHOST", port: 22, vars: {} },
      { host: "[::1]", port: 22, vars: { ALLOW_LOCAL_HTTP: "true" } },
      { host: "::ffff:7f00:1", port: 22, vars: { ALLOW_LOCAL_HTTP: "true" } },
      { host: "sftp.example.com", port: 25, vars: {} },
      { host: "sftp.example.com", port: 0, vars: {} },
    ];
    for (const { host, port, vars } of cases) {
      const deps: SftpDeps = { dial: counting.dial, vars };
      const err = await rejection(openSftp(passwordLogin({ host, port }, "main"), deps));
      expect(err, host).toBeInstanceOf(Fatal);
      expect(isConnectFatal(err), host).toBe(true);
      expect(err.code, host).toBe("HostNotAllowed");
      expect(err.message, host).toBe("sftp connect failed: HostNotAllowed");

      const fetchErr = await rejection(fetchHostKey(host, port, deps));
      expect(fetchErr.code, host).toBe("HostNotAllowed");
      expect(fetchErr.message, host).toBe("sftp host key failed: HostNotAllowed");
    }
    expect(counting.dials()).toBe(0);
  });

  it("a dial that rejects is Transient; a server that stalls the handshake times out as Transient", async () => {
    const target = await listener("main");
    const refused = await rejection(
      openSftp(passwordLogin(target, "main"), {
        dial: async () => {
          throw new Error("connection refused");
        },
      }),
    );
    expect(refused).toBeInstanceOf(Transient);
    expect(refused.code).toBe("ConnectFailed");
    expect(refused.message).toBe("sftp connect failed: ConnectFailed");
    expect(isConnectFatal(refused)).toBe(false);

    await post("main", "__fault", { op: "connect", status: "stall", tag: target.tag });
    const started = Date.now();
    const stalled = await rejection(openSftp(passwordLogin(target, "main"), { ...target.deps, timeouts: QUICK }));
    const elapsed = Date.now() - started;
    expect(stalled).toBeInstanceOf(Transient);
    expect(stalled.code).toBe("Timeout");
    expect(stalled.message).toBe("sftp connect failed: Timeout");
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(5_000);

    await post("main", "__fault", { op: "connect", status: "drop", tag: target.tag });
    const dropped = await rejection(openSftp(passwordLogin(target, "main"), { ...target.deps, timeouts: QUICK }));
    expect(dropped).toBeInstanceOf(Transient);
    // Closed right after the accept: usually after the socket opened (ConnectionLost); a reset
    // that lands before `opened` settles reads as a failed dial. Either way Transient, no login.
    expect(["ConnectionLost", "ConnectFailed"]).toContain(dropped.code);

    // One connection each (openSftp never retries), and no login on either.
    const entries = await closedLog("main", target.tag, 2);
    expect(ops(entries).filter((op) => op === "connect")).toHaveLength(2);
    expect(authOps(entries)).toEqual([]);
  });

  it("a server that never answers the login is AuthFailed at the deadline, never retried", async () => {
    const target = await listener("main");
    await post("main", "__fault", { op: "auth", status: "stall", tag: target.tag });
    const started = Date.now();
    const err = await rejection(openSftp(passwordLogin(target, "main"), { ...target.deps, timeouts: QUICK }));
    const elapsed = Date.now() - started;
    expect(err).toBeInstanceOf(AuthExpired);
    expect(isConnectFatal(err)).toBe(true);
    expect(err.code).toBe("AuthFailed");
    expect(err.message).toBe(
      "sftp connect failed: AuthFailed (the server did not answer the login in time: wrong credentials, or it blocked this address)",
    );
    expect(elapsed).toBeLessThan(5_000);
    const entries = await closedLog("main", target.tag);
    expect(ops(entries).filter((op) => op === "connect")).toHaveLength(1);
    expect(authOps(entries)).toEqual(["auth:password:stalled"]);
  });

  it("a dial still pending at the deadline is told to give up (its socket closes then), for openSftp and fetchHostKey", async () => {
    const signals: AbortSignal[] = [];
    const deps: SftpDeps = {
      dial: (_host, _port, signal) => {
        if (signal !== undefined) signals.push(signal);
        return new Promise<never>(() => undefined); // never opens
      },
      timeouts: QUICK,
    };
    const target = sftpTestDeps("main");
    const err = await rejection(openSftp(passwordLogin(target, "main"), deps));
    expect(err.code).toBe("Timeout");
    const fetchErr = await rejection(fetchHostKey(target.host, target.port, deps));
    expect(fetchErr.code).toBe("Timeout");
    expect(signals).toHaveLength(2);
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
  });

  it("extensions: main reports posixRename and fsync, plain reports neither", async () => {
    for (const [server, expected] of [
      ["main", { posixRename: true, fsync: true }],
      ["plain", { posixRename: false, fsync: false }],
    ] as const) {
      const target = sftpTestDeps(server);
      const session = await openSftp(passwordLogin(target, server), target.deps);
      try {
        expect(session.extensions, server).toEqual(expected);
      } finally {
        session.close();
      }
    }
  });

  it("close() ends the connection: the fake's openConnections returns to its value before", async () => {
    const target = await listener("plain");
    const before = await openConnections("plain", target.tag);
    const session = await openSftp(passwordLogin(target, "plain"), target.deps);
    await waitFor(() => openConnections("plain", target.tag), (n) => n === before + 1, "the connection to show");
    session.close();
    session.close(); // twice is fine
    await waitFor(() => openConnections("plain", target.tag), (n) => n === before, "the connection to close");
  });
});

describe("fetchHostKey", () => {
  it("fetchHostKey returns the fake's fingerprint and type, and the server saw no login attempt", async () => {
    for (const server of ["main", "plain"] as const) {
      const target = await listener(server);
      const key = await fetchHostKey(target.host, target.port, target.deps);
      expect(key, server).toEqual({
        sha256: env.TEST_SFTP.servers[server].hostKeySha256,
        type: env.TEST_SFTP.servers[server].hostKeyType,
      });
      expect(HOST_KEY_PATTERN.test(key.sha256), server).toBe(true);
      const entries = await closedLog(server, target.tag);
      expect(ops(entries), server).toEqual(["connect", "kex-failed", "close"]);
    }
    expect(env.TEST_SFTP.servers.plain.hostKeyType).toBe("ecdsa-sha2-nistp256"); // an ECDSA host key verifies fine
  });

  it("fetchHostKey against a server that stalls gives up as Transient within its timeout, after one connection", async () => {
    expect(HOST_KEY_FETCH_TIMEOUT_MS).toBe(10_000);
    const target = await listener("main");
    await post("main", "__fault", { op: "connect", status: "stall", tag: target.tag });
    const started = Date.now();
    const err = await rejection(fetchHostKey(target.host, target.port, { ...target.deps, timeouts: QUICK }));
    const elapsed = Date.now() - started;
    expect(err).toBeInstanceOf(Transient);
    expect(err.code).toBe("Timeout");
    expect(err.message).toBe("sftp host key failed: Timeout");
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(5_000);
    const entries = await closedLog("main", target.tag);
    expect(ops(entries).filter((op) => op === "connect")).toHaveLength(1);
  });

  it("the gcm-only server: no host key, NoCommonAlgorithm", async () => {
    const target = await listener("gcm");
    const err = await rejection(fetchHostKey(target.host, target.port, target.deps));
    expect(err.code).toBe("NoCommonAlgorithm");
    expect(isConnectFatal(err)).toBe(true);
  });

  it("fetchHostKey reports an RSA host key's size, 1024 bits here (reported, not refused); a non-RSA key has no size", async () => {
    const small = await listener("main", { hostKeys: ["rsa1024"] });
    const rsa = keyOf(small, "ssh-rsa");
    expect(await fetchHostKey(small.host, small.port, small.deps)).toEqual({ sha256: rsa.sha256, type: "ssh-rsa", bits: 1024 });

    const p384 = await listener("main", { hostKeys: ["ecdsa384"] });
    const fetched = await fetchHostKey(p384.host, p384.port, p384.deps);
    expect(fetched).toEqual({ sha256: keyOf(p384, "ecdsa-sha2-nistp384").sha256, type: "ecdsa-sha2-nistp384" });
    expect("bits" in fetched).toBe(false);
  });
});

describe("privateKeyProblem", () => {
  it("privateKeyProblem: garbage, a public key, a wrong passphrase, a key the build cannot use", async () => {
    const { keys } = env.TEST_SFTP;
    const ssh2 = (await import("ssh2")).default;
    const ed25519 = ssh2.utils.parseKey(keys.ed25519) as ParsedKey;
    const publicLine = `${ed25519.type} ${ed25519.getPublicSSH().toString("base64")}`;
    // RSA under 2048 bits, as PKCS#1 PEM (a format ssh2 reads).
    const rsa1024 = generateKeyPairSync("rsa", {
      modulusLength: 1024,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    }).privateKey;

    const cases: Array<[string, string, string, string | null]> = [
      ["garbage", "not a key at all", "", "not a private key"],
      ["empty", "", "", "not a private key"],
      ["a truncated key", keys.ed25519.slice(0, 120), "", "not a private key"],
      ["a public key", publicLine, "", "not a private key"],
      ["an encrypted key without its passphrase", keys.ed25519Encrypted.key, "", "passphrase is missing or wrong"],
      ["an encrypted key with a wrong passphrase", keys.ed25519Encrypted.key, "wrong", "passphrase is missing or wrong"],
      ["RSA 1024", rsa1024, "", "key type is not supported"],
      ["ed25519", keys.ed25519, "", null],
      ["ECDSA P-256", keys.ecdsa, "", null],
      ["RSA 2048", keys.rsa, "", null],
      ["ed25519 with its passphrase", keys.ed25519Encrypted.key, keys.ed25519Encrypted.passphrase, null],
      ["an unencrypted key with a needless passphrase", keys.ed25519, "anything", null],
    ];
    for (const [name, key, passphrase, expected] of cases) {
      expect(await privateKeyProblem(key, passphrase), name).toBe(expected);
    }

    // openSftp refuses such a key before any socket, with a fixed message (no key in it).
    const counting = countingDial();
    const err = await rejection(
      openSftp(keyLogin({ host: "127.0.0.1", port: env.TEST_SFTP.servers.main.port }, "main", rsa1024), { dial: counting.dial }),
    );
    expect(err).toBeInstanceOf(AuthExpired);
    expect(isConnectFatal(err)).toBe(true);
    expect(err.code).toBe("AuthFailed");
    expect(err.message).toBe("sftp connect failed: AuthFailed (key type is not supported)");
    expect(counting.dials()).toBe(0);
  });
});

describe("fingerprints and errors", () => {
  it("fingerprintOf matches a known ssh-keygen vector", () => {
    // `ssh-keygen -lf` on "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIN6NoQzTRiQVhShAG7YpLLQuy3G7L6cwQLwK4G2j0sOc"
    // (a throwaway key; only its public half was kept) prints this fingerprint.
    const blob = Uint8Array.from(atob("AAAAC3NzaC1lZDI1NTE5AAAAIN6NoQzTRiQVhShAG7YpLLQuy3G7L6cwQLwK4G2j0sOc"), (c) => c.charCodeAt(0));
    const fingerprint = fingerprintOf(blob);
    expect(fingerprint).toBe("SHA256:FqXRiDRNpe5zdOi5kL+3nYnHRdnNYDovf4ZUjITocRc");
    expect(HOST_KEY_PATTERN.test(fingerprint)).toBe(true);
    for (const bad of [`${fingerprint}=`, fingerprint.replace("SHA256:", "sha256:"), fingerprint.slice(0, -1), ` ${fingerprint}`, "MD5:aa:bb"]) {
      expect(HOST_KEY_PATTERN.test(bad), bad).toBe(false);
    }
  });

  it("socketHostname: an IPv6 literal goes to connect() in square brackets; an IPv4 literal and a name go unchanged", () => {
    // Measured on Cloudflare: connect() refuses a bare IPv6 literal and opens the bracketed one.
    expect(socketHostname("2001:db8::868b:1")).toBe("[2001:db8::868b:1]");
    expect(socketHostname("2a01:4f8::1")).toBe("[2a01:4f8::1]");
    expect(socketHostname("::ffff:8.8.8.8")).toBe("[::ffff:8.8.8.8]");
    expect(socketHostname("8.8.8.8")).toBe("8.8.8.8");
    expect(socketHostname("127.0.0.1")).toBe("127.0.0.1");
    expect(socketHostname("sftp.example.com")).toBe("sftp.example.com");
    expect(socketHostname("localhost")).toBe("localhost");
  });

  it("sftpError maps SFTP statuses and lost connections to fixed messages, never the server's text", () => {
    const status = (code: number) => Object.assign(new Error("No such file: /home/test/secret.txt"), { code });
    const cases: Array<[unknown, new (...args: never[]) => ProviderError, string]> = [
      [status(2), NotFound, "NoSuchFile"],
      [status(3), Fatal, "PermissionDenied"],
      [status(4), Fatal, "SftpFailure"],
      [status(5), Fatal, "SftpFailure"],
      [status(8), Fatal, "Unsupported"],
      [status(7), Transient, "ConnectionLost"],
      [new Error("No response from server"), Transient, "ConnectionLost"],
      [Object.assign(new Error("Timed out while waiting for handshake"), { level: "client-timeout" }), Transient, "Timeout"],
      [new Error("something odd at /home/test"), Fatal, "SftpFailure"],
      ["not even an Error", Fatal, "SftpFailure"],
    ];
    for (const [input, type, code] of cases) {
      const err = sftpError(input, "sftp stat");
      expect(err, code).toBeInstanceOf(type);
      expect(err.code, code).toBe(code);
      expect(err.message, code).toBe(`sftp stat failed: ${code}`);
      expect(isConnectFatal(err), code).toBe(false);
    }
    const already = new Transient("sftp read failed: Timeout", { code: "Timeout" });
    expect(sftpError(already, "sftp read")).toBe(already);
  });
});

describe("how an openSftp attempt's failure reads (paths the test server cannot produce)", () => {
  const { newConnectState, connectionFailure, loginAuthHandler } = __testing;
  const op = "sftp connect";
  const handshakeError = (message: string) => Object.assign(new Error(message), { level: "handshake" });

  it("the pinned key accepted, then its signature fails to verify: HostKeyMismatch with no presented fingerprint", () => {
    // ssh2 calls hostVerifier with the key blob before it checks the server's signature over the
    // exchange; a server that shows the pinned blob without holding the key fails that check.
    const state = newConnectState();
    state.hostKeyAccepted = true;
    for (const message of ["Handshake failed: signature verification failed", "Malformed signature", "Wrong signature type: x, expected: y"]) {
      const err = connectionFailure(state, handshakeError(message), op);
      expect(err, message).toBeInstanceOf(Fatal);
      expect(isConnectFatal(err), message).toBe(true);
      expect(err.code, message).toBe("HostKeyMismatch");
      expect(err.message, message).toBe("sftp connect failed: HostKeyMismatch");
      expect(presentedHostKey(err), message).toBeNull();
    }
    // Before any key was accepted the same error is a plain handshake failure, not a mismatch.
    const before = connectionFailure(newConnectState(), handshakeError("Handshake failed: signature verification failed"), op);
    expect(before.code).toBe("HandshakeFailed");
    expect(isConnectFatal(before)).toBe(false);
    // A different key keeps its presented fingerprint.
    const other = newConnectState();
    other.mismatchPresented = WRONG_PIN;
    expect(presentedHostKey(connectionFailure(other, handshakeError("Host denied (verification failed)"), op))).toBe(WRONG_PIN);
  });

  it("a password-change demand is AuthFailed; a close or no answer during login is AuthFailed, before it or after the login a lost connection", () => {
    const beforeLoginState = () => {
      const state = newConnectState();
      state.hostKeyAccepted = true;
      return state;
    };
    const change = newConnectState();
    change.credentialsOffered = true;
    change.passwordChangeRequested = true;
    const changeErr = connectionFailure(change, undefined, op);
    expect(changeErr).toBeInstanceOf(AuthExpired);
    expect(isConnectFatal(changeErr)).toBe(true);
    expect(changeErr.message).toBe("sftp connect failed: AuthFailed (the server requires a password change)");

    const during = newConnectState();
    during.hostKeyAccepted = true;
    during.credentialsOffered = true;
    for (const err of [undefined, Object.assign(new Error("read ECONNRESET"), { level: "client-socket" })]) {
      const failure = connectionFailure(during, err, op);
      expect(failure).toBeInstanceOf(AuthExpired);
      expect(failure.code).toBe("AuthFailed");
      expect(isConnectFatal(failure)).toBe(true);
    }
    // No answer to the login before the deadline: AuthFailed too (never retried).
    const silent = connectionFailure(during, Object.assign(new Error("Timed out"), { level: "client-timeout" }), op);
    expect(silent).toBeInstanceOf(AuthExpired);
    expect(isConnectFatal(silent)).toBe(true);
    expect(silent.message).toBe(
      "sftp connect failed: AuthFailed (the server did not answer the login in time: wrong credentials, or it blocked this address)",
    );
    // A timeout before the credentials were offered stays Transient.
    expect(connectionFailure(beforeLoginState(), Object.assign(new Error("Timed out"), { level: "client-timeout" }), op)).toBeInstanceOf(Transient);

    expect(connectionFailure(beforeLoginState(), undefined, op)).toBeInstanceOf(Transient);
    const afterLogin = { ...during, ready: true };
    const lost = connectionFailure(afterLogin, undefined, op);
    expect(lost).toBeInstanceOf(Transient);
    expect(lost.code).toBe("ConnectionLost");
  });

  it("the login offers one method once; an RSA key goes to ssh2 wrapped, and the wrapper refuses SHA-1", async () => {
    const { keys } = env.TEST_SFTP;
    const ssh2 = (await import("ssh2")).default;
    const rsa = ssh2.utils.parseKey(keys.rsa) as ParsedKey;
    const ed25519 = ssh2.utils.parseKey(keys.ed25519) as ParsedKey;

    const offered = (key: ParsedKey | undefined, state = newConnectState()) => {
      const handler = loginAuthHandler({ username: KEY_USER, password: "pw" }, key, state);
      const seen: Array<AnyAuthMethod | false> = [];
      const next = ((m: AnyAuthMethod | false) => seen.push(m)) as unknown as NextAuthHandler;
      handler([], false, next);
      handler(["publickey"], false, next); // a second call: no second method, no second try
      return { seen, state };
    };

    const password = offered(undefined);
    expect(password.seen).toEqual([{ type: "password", username: KEY_USER, password: "pw" }, false]);
    expect(password.state.credentialsOffered).toBe(true);

    expect((offered(ed25519).seen[0] as PublicKeyAuthMethod).key).toBe(ed25519); // only RSA is wrapped

    const { seen, state } = offered(rsa);
    expect(seen[1]).toBe(false);
    const handed = (seen[0] as PublicKeyAuthMethod).key as ParsedKey;
    expect(handed).not.toBe(rsa);
    expect(Object.getPrototypeOf(handed)).toBe(rsa);
    expect(ssh2.utils.parseKey(handed)).toBe(handed); // ssh2 takes the wrapper as a parsed key, as it is
    expect(handed.type).toBe("ssh-rsa");

    const data = new TextEncoder().encode("exchange hash");
    for (const algo of ["sha256", "sha512"]) {
      const signature: unknown = handed.sign(data as never, algo);
      expect(signature, algo).toBeInstanceOf(Uint8Array);
      expect(rsa.verify(data as never, signature as never, algo), algo).toBe(true);
    }
    expect(state.rsaSha1Refused).toBe(false);

    expect(handed.sign(data as never, "sha1") as unknown).toBeInstanceOf(Error);
    expect(state.rsaSha1Refused).toBe(true);
    const authErr = Object.assign(new Error("All configured authentication methods failed"), { level: "client-authentication" });
    const failure = connectionFailure(state, authErr, op);
    expect(failure.code).toBe("NoCommonAlgorithm");
    expect(isConnectFatal(failure)).toBe(true);

    // No algorithm named: ssh2's default for an RSA key is SHA-1, refused too.
    const fresh = offered(rsa);
    const wrapped = (fresh.seen[0] as PublicKeyAuthMethod).key as ParsedKey;
    expect(wrapped.sign(data as never) as unknown).toBeInstanceOf(Error);
    expect(fresh.state.rsaSha1Refused).toBe(true);
  });
});

describe("key exchanges and host keys (plan 2026-12-15)", () => {
  // Host keys are made on first use and kept per server (test/fakes/fake-sftp.ts): made here, so
  // each test's duration below is its connections', not the fake's key generation (the stop rule
  // reads these durations).
  beforeAll(async () => {
    await listener("main", { hostKeys: ["rsa", "ecdsa384", "ecdsa521"] });
    await listener("plain", { hostKeys: ["ed25519", "rsa", "ecdsa384"] });
  });

  /** Logs in with a password and lists "."; the handshake the fake logged for that one connection. */
  async function connectsOver(
    target: SftpTestTarget & { tag: string },
    server: FakeSftpServerName,
    over: Partial<SftpLogin>,
  ): Promise<{ kex: string | undefined; serverHostKey: string | undefined; logins: string[] }> {
    const session = await openSftp(passwordLogin(target, server, over), target.deps);
    try {
      expect(await realpath(session, ".")).toBe("/home/test");
    } finally {
      session.close();
    }
    const entries = await closedLog(server, target.tag);
    const handshakes = entries.filter((e) => e.op === "handshake");
    expect(handshakes).toHaveLength(1);
    return { kex: handshakes[0]?.detail?.kex, serverHostKey: handshakes[0]?.detail?.serverHostKey, logins: authOps(entries) };
  }

  // One test per key exchange, so each has its own duration (the stop rule for nistp521 and
  // nistp384; group 16's time is a recorded cost, about 5 s, Revision 3). No row asserts a
  // duration; the pool's 30 s test timeout covers the DH rows. The ssh2 client runs inside workerd here.
  it.each([
    "ecdh-sha2-nistp521",
    "ecdh-sha2-nistp384",
    "diffie-hellman-group14-sha256",
    "diffie-hellman-group16-sha512",
    "ecdh-sha2-nistp256",
  ])("key exchange %s: a password login against a server that offers only it", async (name) => {
    const target = await listener("main", { kex: [name] });
    const seen = await connectsOver(target, "main", {});
    expect(seen.kex).toBe(name);
    expect(seen.logins).toEqual(["auth:password:ok"]);
  });

  it("a listener offering group 16 and group 14 negotiates group 14 (the client's order decides, not the server's)", async () => {
    const target = await listener("main", { kex: ["diffie-hellman-group16-sha512", "diffie-hellman-group14-sha256"] });
    const seen = await connectsOver(target, "main", {});
    expect(seen.kex).toBe("diffie-hellman-group14-sha256");
    expect(seen.logins).toEqual(["auth:password:ok"]);
  });

  // One test per host key (the stop rule: each must pass in workerd within 2 s): ssh2 in workerd
  // verifies the server's signature with it, and the fetch reports it.
  const hostKeyCases: Array<{ kind: FakeSftpHostKeyKind; type: string; algorithm: string }> = [
    { kind: "rsa", type: "ssh-rsa", algorithm: "rsa-sha2-512" },
    { kind: "ecdsa384", type: "ecdsa-sha2-nistp384", algorithm: "ecdsa-sha2-nistp384" },
    { kind: "ecdsa521", type: "ecdsa-sha2-nistp521", algorithm: "ecdsa-sha2-nistp521" },
  ];
  it.each(hostKeyCases)("host key $type: fetched with its type, and a login typed and pinned to it connects over $algorithm", async ({ kind, type, algorithm }) => {
    const target = await listener("main", { hostKeys: [kind] });
    const served = keyOf(target, type);
    const fetched = await fetchHostKey(target.host, target.port, target.deps);
    expect(fetched).toEqual(type === "ssh-rsa" ? { sha256: served.sha256, type, bits: 2048 } : { sha256: served.sha256, type });
    await closedLog("main", target.tag); // the fetch's connection, refused during the key exchange

    const session = await openSftp(passwordLogin(target, "main", { hostKeySha256: served.sha256, hostKeyType: type }), target.deps);
    try {
      expect(await realpath(session, ".")).toBe("/home/test");
    } finally {
      session.close();
    }
    const entries = await closedLog("main", target.tag, 2);
    // Only the login completed a key exchange (the fetch refused the key first).
    expect(entries.filter((e) => e.op === "handshake").map((e) => e.detail?.serverHostKey)).toEqual([algorithm]);
    expect(authOps(entries)).toEqual(["auth:password:ok"]);
  });

  it("the server shows the key of the pinned type: a server with Ed25519, RSA and ECDSA P-384 keys", async () => {
    const three: SftpListenerOptions = { hostKeys: ["ed25519", "rsa", "ecdsa384"] };
    const target = await listener("plain", three);
    const ed25519 = keyOf(target, "ssh-ed25519");
    const rsa = keyOf(target, "ssh-rsa");
    const p384 = keyOf(target, "ecdsa-sha2-nistp384");

    // The fetch: the list's order without a saved pin, the saved pin's type beside one.
    expect(await fetchHostKey(target.host, target.port, target.deps)).toEqual({ sha256: p384.sha256, type: "ecdsa-sha2-nistp384" });
    expect(await fetchHostKey(target.host, target.port, target.deps, hostKeyOrderFor(""))).toEqual({
      sha256: ed25519.sha256,
      type: "ssh-ed25519",
    });
    expect(await fetchHostKey(target.host, target.port, target.deps, hostKeyOrderFor("ssh-rsa"))).toEqual({
      sha256: rsa.sha256,
      type: "ssh-rsa",
      bits: 2048,
    });

    // A pin saved without a type (the Ed25519 key, as the untyped order fetched it) still connects to it.
    const untyped = await connectsOver(await listener("plain", three), "plain", { hostKeySha256: ed25519.sha256 });
    expect(untyped.serverHostKey).toBe("ssh-ed25519");

    // A typed pin connects with its own key, whichever it is.
    const typed: Array<[FakeHostKey, string]> = [
      [ed25519, "ssh-ed25519"],
      [rsa, "rsa-sha2-512"],
      [p384, "ecdsa-sha2-nistp384"],
    ];
    for (const [key, algorithm] of typed) {
      const seen = await connectsOver(await listener("plain", three), "plain", { hostKeySha256: key.sha256, hostKeyType: key.type });
      expect(seen.serverHostKey, key.type).toBe(algorithm);
    }

    // The RSA fingerprint without its type: the untyped order shows the Ed25519 key, which fails the
    // pin. Fail closed: one connection, refused during the key exchange, no login attempt.
    const wrong = await listener("plain", three);
    const err = await rejection(openSftp(passwordLogin(wrong, "plain", { hostKeySha256: rsa.sha256 }), wrong.deps));
    expect(err).toBeInstanceOf(Fatal);
    expect(isConnectFatal(err)).toBe(true);
    expect(err.code).toBe("HostKeyMismatch");
    expect(presentedHostKey(err)).toBe(ed25519.sha256);
    expect(ops(await closedLog("plain", wrong.tag))).toEqual(["connect", "kex-failed", "close"]);
  });

  it("a pinned type the server lacks is a mismatch showing the key it has, not NoCommonAlgorithm", async () => {
    const target = await listener("plain", { hostKeys: ["rsa"] });
    const rsa = keyOf(target, "ssh-rsa");
    const err = await rejection(openSftp(passwordLogin(target, "plain", { hostKeySha256: WRONG_PIN, hostKeyType: "ssh-ed25519" }), target.deps));
    expect(err).toBeInstanceOf(Fatal);
    expect(isConnectFatal(err)).toBe(true);
    expect(err.code).toBe("HostKeyMismatch");
    expect(presentedHostKey(err)).toBe(rsa.sha256);
    expect(ops(await closedLog("plain", target.tag))).toEqual(["connect", "kex-failed", "close"]);
  });

  it("hostKeyOrderFor: a host-key type's algorithms first, then the rest in list order; any other value gives the untyped order", () => {
    const typed: Array<[string, string[]]> = [
      ["ssh-ed25519", ["ssh-ed25519", "ecdsa-sha2-nistp521", "ecdsa-sha2-nistp384", "rsa-sha2-512", "rsa-sha2-256", "ecdsa-sha2-nistp256"]],
      ["ecdsa-sha2-nistp256", ["ecdsa-sha2-nistp256", "ecdsa-sha2-nistp521", "ecdsa-sha2-nistp384", "rsa-sha2-512", "rsa-sha2-256", "ssh-ed25519"]],
      ["ecdsa-sha2-nistp384", ["ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "rsa-sha2-512", "rsa-sha2-256", "ssh-ed25519", "ecdsa-sha2-nistp256"]],
      ["ecdsa-sha2-nistp521", ["ecdsa-sha2-nistp521", "ecdsa-sha2-nistp384", "rsa-sha2-512", "rsa-sha2-256", "ssh-ed25519", "ecdsa-sha2-nistp256"]],
      ["ssh-rsa", ["rsa-sha2-512", "rsa-sha2-256", "ecdsa-sha2-nistp521", "ecdsa-sha2-nistp384", "ssh-ed25519", "ecdsa-sha2-nistp256"]],
    ];
    for (const [type, expected] of typed) {
      const order = hostKeyOrderFor(type);
      expect(order, type).toEqual(expected);
      expect(new Set(order).size, type).toBe(6);
      expect([...order].sort(), type).toEqual([...SFTP_ALGORITHMS.serverHostKey].sort());
    }
    // A stored config is not validated again on load: any value must fall back, never index an object.
    const odd: unknown[] = [undefined, "", "unknown", "constructor", "__proto__", "toString", "ssh-dss", "rsa-sha2-512", 7, null];
    for (const value of odd) {
      expect(hostKeyOrderFor(value as string | undefined), String(value)).toEqual([...UNTYPED_PIN_HOST_KEY_ORDER]);
    }
    // A fresh array each time: a caller cannot change the next one's order.
    hostKeyOrderFor("ssh-rsa").reverse();
    hostKeyOrderFor(undefined).reverse();
    expect(hostKeyOrderFor("ssh-rsa")[0]).toBe("rsa-sha2-512");
    expect(hostKeyOrderFor(undefined)[0]).toBe("ssh-ed25519");
  });
});
