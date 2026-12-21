// The test SFTP server (test/fakes/fake-sftp.ts) checked against ssh2's own Client over node:net
// to 127.0.0.1, so the fake is proven against a real client before the adapter exists. This file
// starts its own instance (the worker project's singleton lives in the vitest main process).
import { createHash, randomBytes } from "node:crypto";
import { connect as netConnect } from "node:net";
import { duplexPair } from "node:stream";
import ssh2 from "ssh2";
import type { Client as SshClient, ConnectConfig, FileEntry, SFTPWrapper, Stats } from "ssh2";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FAKE_SFTP_PASSWORD,
  FAKE_SFTP_SERVER_NAMES,
  generateValid,
  KEY_GENERATION_ATTEMPTS,
  startFakeSftp,
  type FakeSftp,
  type FakeSftpLogEntry,
  type FakeSftpServerName,
} from "../fakes/fake-sftp.js";

const { Client } = ssh2;

let fake: FakeSftp;
beforeAll(async () => {
  fake = await startFakeSftp();
});
afterAll(async () => {
  await fake?.close();
});

const PASSWORD_LOGIN = { username: "test", password: FAKE_SFTP_PASSWORD };
const STATUS_EOF = 1;
const NO_SUCH_FILE = 2;
const PERMISSION_DENIED = 3;
const FAILURE = 4;
const OP_UNSUPPORTED = 8;

/** Logs in; rejects with ssh2's error (e.g. level "client-authentication"). */
function connect(server: FakeSftpServerName, config: ConnectConfig): Promise<SshClient> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    client.once("ready", () => resolve(client));
    // Stays registered: a later error (a dropped connection) must not become an uncaught one.
    client.on("error", (err) => {
      client.end();
      reject(err);
    });
    client.connect({ host: "127.0.0.1", port: fake.servers[server].port, readyTimeout: 20_000, ...config });
  });
}

function sftpOf(client: SshClient): Promise<SFTPWrapper> {
  return new Promise((resolve, reject) => client.sftp((err, sftp) => (err ? reject(err) : resolve(sftp))));
}

/** Promisifies a node-style call. */
function call<T = void>(fn: (cb: (err: Error | null | undefined, value?: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => fn((err, value) => (err ? reject(err) : resolve(value as T))));
}

/** The SFTP status code an operation failed with, or "ok". */
async function codeOf(p: Promise<unknown>): Promise<number | "ok"> {
  try {
    await p;
    return "ok";
  } catch (err) {
    return (err as { code: number }).code;
  }
}

async function control(server: FakeSftpServerName, path: string, body?: unknown): Promise<any> {
  const init: RequestInit =
    body === undefined
      ? {}
      : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const res = await fake.control(new Request(`http://sftp.fake.test/${server}/${path}`, init));
  const json: unknown = await res.json();
  if (!res.ok) throw new Error(`control ${server}/${path}: ${res.status} ${JSON.stringify(json)}`);
  return json;
}

async function lastSeq(server: FakeSftpServerName): Promise<number> {
  const log = (await control(server, "__log")) as FakeSftpLogEntry[];
  return log.at(-1)?.seq ?? 0;
}

async function eventually<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 5_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v) || Date.now() > until) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function readAll(s: SFTPWrapper, path: string): Promise<Buffer> {
  const h = await call<Buffer>((cb) => s.open(path, "r", cb));
  const parts: Buffer[] = [];
  let pos = 0;
  for (;;) {
    const buf = Buffer.alloc(32_768);
    const n = await new Promise<number>((resolve, reject) =>
      s.read(h, buf, 0, buf.length, pos, (err, bytesRead) => (err ? reject(err) : resolve(bytesRead))),
    );
    if (n === 0) break;
    parts.push(buf.subarray(0, n));
    pos += n;
  }
  await call((cb) => s.close(h, cb));
  return Buffer.concat(parts);
}

/**
 * One READDIR page, "." and ".." kept (ssh2's `{ full: true }`, which @types/ssh2 does not
 * declare).
 */
function readdirFull(s: SFTPWrapper, handle: Buffer, cb: (err: Error | undefined, list: FileEntry[]) => void): void {
  type ReaddirWithOptions = (where: Buffer, opts: { full: boolean }, cb: (err: Error | undefined, list: FileEntry[]) => void) => void;
  (s.readdir as unknown as ReaddirWithOptions).call(s, handle, { full: true }, cb);
}

/** The first line a server sends on a raw TCP connection: its SSH identification string. */
function identOf(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = netConnect({ host: "127.0.0.1", port });
    let text = "";
    sock.on("data", (chunk: Buffer) => {
      text += chunk.toString("latin1");
      const end = text.indexOf("\r\n");
      if (end !== -1) {
        sock.destroy();
        resolve(text.slice(0, end));
      }
    });
    sock.once("error", reject);
  });
}

/** A tagged listener of `server` for this test alone. */
async function listener(server: FakeSftpServerName, tag: string): Promise<number> {
  const res = (await control(server, "__listener", { tag })) as { port: number; tag: string };
  expect(res.tag).toBe(tag);
  return res.port;
}

/** Logs in on a given port (a tagged listener). */
function connectPort(port: number, config: ConnectConfig): Promise<SshClient> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    client.once("ready", () => resolve(client));
    client.on("error", (err) => {
      client.end();
      reject(err);
    });
    client.connect({ host: "127.0.0.1", port, readyTimeout: 20_000, ...config });
  });
}

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const b64 = (s: string) => Buffer.from(s).toString("base64");

/**
 * Writes `data` from offset 0 in `chunk`-byte WRITEs sent all at once, in offset order, as the
 * adapter pipelines them (each under ssh2's single-WRITE limit, so one request each). Resolves
 * with the WRITE indexes in the order their answers came.
 */
function writePipelined(s: SFTPWrapper, h: Buffer, data: Buffer, chunk: number): Promise<number[]> {
  const answered: number[] = [];
  const writes: Promise<void>[] = [];
  for (let i = 0; i * chunk < data.length; i++) {
    const at = i * chunk;
    const n = Math.min(chunk, data.length - at);
    writes.push(
      new Promise<void>((res, rej) =>
        s.write(h, data, at, n, at, (e) => {
          if (e) return rej(e);
          answered.push(i);
          res();
        }),
      ),
    );
  }
  return Promise.all(writes).then(() => answered);
}

/** The log entries after `since` of the connection that opened `path`. */
async function connLogOf(server: FakeSftpServerName, since: number, path: string): Promise<FakeSftpLogEntry[]> {
  const log = (await control(server, `__log?since=${since}`)) as FakeSftpLogEntry[];
  const conn = log.find((e) => e.op === "OPEN" && e.path === path)?.conn;
  return conn === undefined ? [] : log.filter((e) => e.conn === conn);
}

type DumpFile = { path: string; size: number; sha256: string };

describe("the test SFTP server", () => {
  it("a generated key that does not parse is generated again (ssh2's generator writes a bad one about 0.2% of the time)", () => {
    const parse = (pem: string) => {
      const k = ssh2.utils.parseKey(pem);
      if (k instanceof Error) throw k;
      return k;
    };
    const garbage = "-----BEGIN OPENSSH PRIVATE KEY-----\nbm90IGEga2V5\n-----END OPENSSH PRIVATE KEY-----\n";
    const good = fake.keys.ed25519; // already proven to parse by startFakeSftp
    let calls = 0;
    const result = generateValid("ed25519 user", () => (++calls < 3 ? garbage : good), parse);
    expect(calls).toBe(3);
    expect(result.pem).toBe(good);

    let attempts = 0;
    expect(() =>
      generateValid(
        "RSA user",
        () => {
          attempts++;
          return garbage;
        },
        parse,
      ),
    ).toThrow(/no usable RSA user key after 10 attempts/);
    expect(attempts).toBe(KEY_GENERATION_ATTEMPTS);
  });

  it("listens on 127.0.0.1 only", async () => {
    for (const name of FAKE_SFTP_SERVER_NAMES) {
      const stats = await control(name, "__stats");
      expect(stats.address).toBe("127.0.0.1");
      expect(stats.port).toBe(fake.servers[name].port);
      // Not on the IPv6 loopback either (an error either way: refused, or no IPv6 at all).
      const err = await new Promise<Error | null>((resolve) => {
        const sock = netConnect({ host: "::1", port: fake.servers[name].port });
        sock.once("connect", () => {
          sock.destroy();
          resolve(null);
        });
        sock.once("error", resolve);
      });
      expect(err).not.toBeNull();
    }
  });

  it("password login works; a wrong password and an unknown user are rejected", async () => {
    const since = await lastSeq("main");
    const client = await connect("main", PASSWORD_LOGIN);
    client.end();
    await expect(connect("main", { username: "test", password: "not-the-password" })).rejects.toMatchObject({
      level: "client-authentication",
    });
    await expect(connect("main", { username: "nobody", password: FAKE_SFTP_PASSWORD })).rejects.toMatchObject({
      level: "client-authentication",
    });
    const log = (await control("main", `__log?since=${since}`)) as FakeSftpLogEntry[];
    const auths = log.filter((e) => e.op.startsWith("auth:password:")).map((e) => `${e.op}/${e.user}`);
    expect(auths).toEqual(["auth:password:ok/test", "auth:password:fail/test", "auth:password:fail/nobody"]);
    // The log never carries a password.
    expect(JSON.stringify(await control("main", "__log"))).not.toContain(FAKE_SFTP_PASSWORD);
  });

  it("each of the ed25519, ECDSA (P-256, P-384, P-521) and RSA user keys logs in; the unknown key does not", async () => {
    const { keys } = fake;
    const logins: ConnectConfig[] = [
      { username: "key", privateKey: keys.ed25519 },
      { username: "key", privateKey: keys.ecdsa },
      { username: "key", privateKey: keys.ecdsa384 },
      { username: "key", privateKey: keys.ecdsa521 },
      { username: "key", privateKey: keys.rsa },
      { username: "key", privateKey: keys.ed25519Encrypted.key, passphrase: keys.ed25519Encrypted.passphrase },
    ];
    for (const login of logins) {
      const client = await connect("main", login);
      client.end();
    }
    await expect(connect("main", { username: "key", privateKey: keys.unknown })).rejects.toMatchObject({
      level: "client-authentication",
    });
    // An accepted key is accepted only for user "key".
    await expect(connect("main", { username: "test", privateKey: keys.ed25519 })).rejects.toMatchObject({
      level: "client-authentication",
    });
  });

  it("the host-key fingerprint a client computes equals servers.main.hostKeySha256", async () => {
    for (const name of ["main", "plain"] as const) {
      let seen = "";
      const client = await connect(name, {
        ...PASSWORD_LOGIN,
        hostVerifier: (key: Buffer) => {
          seen = `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;
          return true;
        },
      });
      client.end();
      expect(seen).toBe(fake.servers[name].hostKeySha256);
      expect(seen).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    }
    expect(fake.servers.main.hostKeyType).toBe("ssh-ed25519");
    expect(fake.servers.plain.hostKeyType).toBe("ecdsa-sha2-nistp256");
    expect(fake.servers.gcm.hostKeyType).toBe("ssh-ed25519");
  });

  it("write at offsets out of order, fstat, read back: bytes and size are exact", async () => {
    for (const name of ["main", "plain"] as const) {
      await control(name, "__reset", { pathPrefix: "/home/test/ooo/" });
      await control(name, "__seed", { dirs: ["/home/test/ooo"] });
      const client = await connect(name, PASSWORD_LOGIN);
      try {
        const s = await sftpOf(client);
        const head = randomBytes(40_000);
        const tail = randomBytes(25_000);
        const h = await call<Buffer>((cb) => s.open("ooo/f.bin", "w", cb)); // relative: under /home/test
        await call((cb) => s.write(h, tail, 0, tail.length, head.length, cb));
        await call((cb) => s.write(h, head, 0, head.length, 0, cb));
        const st = await call<Stats>((cb) => s.fstat(h, cb));
        expect(st.size).toBe(65_000);
        expect(st.isFile()).toBe(true);
        await call((cb) => s.close(h, cb));
        const expected = Buffer.concat([head, tail]);
        expect(sha256(await readAll(s, "/home/test/ooo/f.bin"))).toBe(sha256(expected));
        const dump = await control(name, "__dump?prefix=/home/test/ooo/");
        expect(dump.files).toEqual([
          { path: "/home/test/ooo/f.bin", size: 65_000, sha256: sha256(expected), mtime: expect.any(Number) },
        ]);
      } finally {
        client.end();
      }
    }
  });

  it("main advertises posix-rename and replaces an existing target; plain refuses RENAME onto an existing name", async () => {
    const seedAB = (name: FakeSftpServerName) =>
      control(name, "__seed", {
        files: [
          { path: "/home/test/mv/a", base64: b64("AAA") },
          { path: "/home/test/mv/b", base64: b64("BB") },
        ],
      });
    await control("main", "__reset", { pathPrefix: "/home/test/mv/" });
    await seedAB("main");
    const mainClient = await connect("main", PASSWORD_LOGIN);
    try {
      const s = await sftpOf(mainClient);
      // A plain SFTPv3 RENAME onto an existing name fails on main too.
      expect(await codeOf(call((cb) => s.rename("/home/test/mv/a", "/home/test/mv/b", cb)))).toBe(FAILURE);
      await call((cb) => s.ext_openssh_rename("/home/test/mv/a", "/home/test/mv/b", cb));
      const dump = await control("main", "__dump?prefix=/home/test/mv/");
      expect(dump.files.map((f: { path: string; sha256: string }) => [f.path, f.sha256])).toEqual([
        ["/home/test/mv/b", sha256(Buffer.from("AAA"))],
      ]);
      const h = await call<Buffer>((cb) => s.open("/home/test/mv/b", "r+", cb));
      await call((cb) => s.ext_openssh_fsync(h, cb));
      await call((cb) => s.close(h, cb));
    } finally {
      mainClient.end();
    }

    await control("plain", "__reset", { pathPrefix: "/home/test/mv/" });
    await seedAB("plain");
    const plainClient = await connect("plain", PASSWORD_LOGIN);
    try {
      const s = await sftpOf(plainClient);
      expect(await codeOf(call((cb) => s.rename("/home/test/mv/a", "/home/test/mv/b", cb)))).toBe(FAILURE);
      // No extension advertised: ssh2's client refuses to send it at all.
      expect(() => s.ext_openssh_rename("/home/test/mv/a", "/home/test/mv/b", () => undefined)).toThrow(/does not support/);
      const dump = await control("plain", "__dump?prefix=/home/test/mv/");
      expect(dump.files.map((f: { path: string }) => f.path)).toEqual(["/home/test/mv/a", "/home/test/mv/b"]);
      // RENAME onto a free name works.
      await call((cb) => s.rename("/home/test/mv/a", "/home/test/mv/c", cb));
      expect(await codeOf(call((cb) => s.stat("/home/test/mv/a", cb)))).toBe(NO_SUCH_FILE);
    } finally {
      plainClient.end();
    }
  });

  it("REMOVE of a folder fails; RMDIR of a non-empty folder fails; paths cannot leave the root", async () => {
    for (const name of ["main", "plain"] as const) {
      await control(name, "__reset", { pathPrefix: "/home/test/rm/" });
      await control(name, "__seed", { files: [{ path: "/home/test/rm/d/f", base64: b64("x") }] });
      const client = await connect(name, PASSWORD_LOGIN);
      try {
        const s = await sftpOf(client);
        expect(await codeOf(call((cb) => s.unlink("/home/test/rm/d", cb)))).toBe(FAILURE);
        expect(await codeOf(call((cb) => s.rmdir("/home/test/rm/d", cb)))).toBe(FAILURE);
        expect(await call<string>((cb) => s.realpath(".", cb))).toBe("/home/test");
        expect(await call<string>((cb) => s.realpath("/../../..", cb))).toBe("/");
        expect(await call<string>((cb) => s.realpath("../../../../home/test/rm/./d/../d", cb))).toBe("/home/test/rm/d");
        // "../../../escape" from /home/test is /escape: outside the home folder, refused.
        expect(await codeOf(call((cb) => s.mkdir("../../../escape", cb)))).toBe(PERMISSION_DENIED);
        expect((await control(name, "__dump?prefix=/escape")).dirs).toEqual([]);
        const st = await call<Stats>((cb) => s.stat("/../../home/test/rm/d/f", cb));
        expect(st.size).toBe(1);
        // Emptied, the folder goes.
        await call((cb) => s.unlink("/home/test/rm/d/f", cb));
        await call((cb) => s.rmdir("/home/test/rm/d", cb));
        expect((await control(name, "__dump?prefix=/home/test/rm/")).dirs).toEqual([]);
      } finally {
        client.end();
      }
    }
  });

  it("readdir pages 250 names in three answers and then EOF; a seeded link shows as a link in LSTAT and as its target in STAT", async () => {
    await control("main", "__reset", { pathPrefix: "/home/test/ls/" });
    await control("main", "__seed", {
      files: [
        ...Array.from({ length: 250 }, (_, i) => ({ path: `/home/test/ls/many/f${String(i).padStart(3, "0")}`, base64: "" })),
        { path: "/home/test/ls/target.txt", base64: b64("hello") },
      ],
      links: [{ path: "/home/test/ls/ln", target: "target.txt" }],
    });
    const client = await connect("main", PASSWORD_LOGIN);
    try {
      const s = await sftpOf(client);
      const h = await call<Buffer>((cb) => s.opendir("/home/test/ls/many", cb));
      const pages: FileEntry[][] = [];
      for (;;) {
        const page = await new Promise<FileEntry[] | null>((resolve, reject) =>
          readdirFull(s, h, (err, list) =>
            err ? ((err as { code?: number }).code === STATUS_EOF ? resolve(null) : reject(err)) : resolve(list),
          ),
        );
        if (page === null) break;
        pages.push(page);
      }
      await call((cb) => s.close(h, cb));
      // "." and ".." come first, as OpenSSH sends them: 252 names in all.
      expect(pages.map((p) => p.length)).toEqual([100, 100, 52]);
      const names = pages.flat().map((e) => e.filename);
      expect(names.slice(0, 3)).toEqual([".", "..", "f000"]);
      expect(names.at(-1)).toBe("f249");

      const l = await call<Stats>((cb) => s.lstat("/home/test/ls/ln", cb));
      expect(l.isSymbolicLink()).toBe(true);
      const st = await call<Stats>((cb) => s.stat("/home/test/ls/ln", cb));
      expect(st.isFile()).toBe(true);
      expect(st.size).toBe(5);
      expect(await call<string>((cb) => s.readlink("/home/test/ls/ln", cb))).toBe("target.txt");
    } finally {
      client.end();
    }
  });

  it("a fault 'drop' on WRITE after 100 000 bytes closes the connection once, then writes work", async () => {
    await control("main", "__reset", { pathPrefix: "/home/test/drop/" });
    await control("main", "__seed", { dirs: ["/home/test/drop"] });
    await control("main", "__fault", {
      pathPrefix: "/home/test/drop/",
      op: "WRITE",
      status: "drop",
      times: 1,
      afterBytes: 100_000,
    });
    // 25 000-byte writes stay under ssh2's single-WRITE limit, so each is one request.
    const chunk = randomBytes(25_000);
    const writeAll = async (s: SFTPWrapper, path: string, total: number) => {
      const h = await call<Buffer>((cb) => s.open(path, "w", cb));
      let written = 0;
      try {
        while (written < total) {
          await call((cb) => s.write(h, chunk, 0, chunk.length, written, cb));
          written += chunk.length;
        }
        await call((cb) => s.close(h, cb));
      } catch {
        // the connection went away mid-file
      }
      return written;
    };

    const first = await connect("main", PASSWORD_LOGIN);
    const closed = new Promise<void>((resolve) => first.once("close", () => resolve()));
    const s1 = await sftpOf(first);
    expect(await writeAll(s1, "/home/test/drop/one", 200_000)).toBe(100_000);
    await closed;

    const second = await connect("main", PASSWORD_LOGIN);
    try {
      const s2 = await sftpOf(second);
      expect(await writeAll(s2, "/home/test/drop/two", 200_000)).toBe(200_000);
      const st = await call<Stats>((cb) => s2.stat("/home/test/drop/two", cb));
      expect(st.size).toBe(200_000);
    } finally {
      second.end();
    }
  });

  it("gcm negotiates no cipher with a client limited to aes128-ctr", async () => {
    const since = await lastSeq("gcm");
    await expect(connect("gcm", { ...PASSWORD_LOGIN, algorithms: { cipher: ["aes128-ctr"] } })).rejects.toThrow(
      /no matching .*cipher/i,
    );
    const log = await eventually(
      async () => (await control("gcm", `__log?since=${since}`)) as FakeSftpLogEntry[],
      (l) => l.some((e) => e.op === "close"),
    );
    expect(log.map((e) => e.op)).toEqual(["connect", "kex-failed", "close"]);
  });

  it("control: reset is scoped to its prefix; the log records op, path and offset", async () => {
    await control("main", "__reset", { pathPrefix: "/home/test/ctl/" });
    await control("main", "__seed", {
      files: [
        { path: "/home/test/ctl/r1/a", base64: b64("a") },
        { path: "/home/test/ctl/r2/b", base64: b64("0123456789") },
      ],
    });
    await control("main", "__reset", { pathPrefix: "/home/test/ctl/r1/" });
    const dump = await control("main", "__dump?prefix=/home/test/ctl/");
    expect(dump.files.map((f: { path: string }) => f.path)).toEqual(["/home/test/ctl/r2/b"]);
    // The folder named by the prefix stays (only what is under "r1/" goes); r2 is untouched.
    expect(dump.dirs).toEqual(["/home/test/ctl/r1", "/home/test/ctl/r2"]);
    // An unscoped reset is refused on the shared fake.
    const refused = await fake.control(new Request("http://sftp.fake.test/main/__reset", { method: "POST", body: "{}" }));
    expect(refused.status).toBe(400);

    const since = await lastSeq("main");
    const client = await connect("main", PASSWORD_LOGIN);
    try {
      const s = await sftpOf(client);
      const h = await call<Buffer>((cb) => s.open("ctl/r2/b", "r+", cb));
      await call((cb) => s.write(h, Buffer.from("xyz"), 0, 3, 7, cb));
      await call((cb) => s.close(h, cb));
    } finally {
      client.end();
    }
    const log = (await control("main", `__log?prefix=/home/test/ctl/&since=${since}`)) as FakeSftpLogEntry[];
    const ops = log.filter((e) => e.path !== undefined).map(({ op, path, offset, length }) => ({ op, path, offset, length }));
    expect(ops).toEqual([
      { op: "OPEN", path: "/home/test/ctl/r2/b", offset: undefined, length: undefined },
      { op: "WRITE", path: "/home/test/ctl/r2/b", offset: 7, length: 3 },
      { op: "CLOSE", path: "/home/test/ctl/r2/b", offset: undefined, length: undefined },
    ]);
    expect(log.some((e) => e.op === "connect")).toBe(true);
    expect((await control("main", "__dump?prefix=/home/test/ctl/r2/")).files[0].sha256).toBe(sha256(Buffer.from("0123456xyz")));
  });

  it("plain is served by ssh2's own server SFTP and main by ours: the same script of 30 requests gives the same answers on both", async () => {
    expect((await control("main", "__stats")).implementation).toBe("own");
    expect((await control("plain", "__stats")).implementation).toBe("ssh2");

    type Outcome = { ok: true; value?: unknown } | { ok: false; code: unknown };
    const statsOf = (st: Stats) => ({ mode: st.mode, size: st.size, uid: st.uid, gid: st.gid });

    async function runScript(name: FakeSftpServerName): Promise<Outcome[]> {
      await control(name, "__reset", { pathPrefix: "/home/test/script" });
      const client = await connect(name, PASSWORD_LOGIN);
      const out: Outcome[] = [];
      const rec = async <T>(p: Promise<T>, map: (v: T) => unknown = () => undefined): Promise<T | undefined> => {
        try {
          const v = await p;
          out.push({ ok: true, value: map(v) });
          return v;
        } catch (err) {
          out.push({ ok: false, code: (err as { code?: unknown }).code });
          return undefined;
        }
      };
      try {
        const s = await sftpOf(client);
        const handle = (path: string, flags: "r" | "w" | "wx") => rec(call<Buffer>((cb) => s.open(path, flags, cb)), () => "handle");
        await rec(call<string>((cb) => s.realpath(".", cb)), (v) => v); // 1
        await rec(call((cb) => s.mkdir("script", cb))); // 2
        await rec(call((cb) => s.mkdir("script", cb))); // 3
        const h = (await handle("script/a.txt", "w"))!; // 4
        await rec(call((cb) => s.write(h, Buffer.from("hello world"), 0, 11, 0, cb))); // 5
        await rec(call((cb) => s.write(h, Buffer.from("!!"), 0, 2, 11, cb))); // 6
        await rec(call<Stats>((cb) => s.fstat(h, cb)), statsOf); // 7
        await rec(call((cb) => s.close(h, cb))); // 8
        await rec(call<Stats>((cb) => s.stat("script/a.txt", cb)), statsOf); // 9
        await rec(call<Stats>((cb) => s.lstat("/home/test/script/a.txt", cb)), statsOf); // 10
        const h2 = (await handle("script/a.txt", "r"))!; // 11
        const buf = Buffer.alloc(5);
        await rec(
          new Promise<number>((res, rej) => s.read(h2, buf, 0, 5, 0, (e, n) => (e ? rej(e) : res(n)))),
          (n) => buf.subarray(0, n).toString(),
        ); // 12
        await rec(
          new Promise<number>((res, rej) => s.read(h2, Buffer.alloc(5), 0, 5, 100, (e, n) => (e ? rej(e) : res(n)))),
          (n) => n,
        ); // 13: past the end
        await rec(call((cb) => s.close(h2, cb))); // 14
        await handle("script/missing", "r"); // 15
        await handle("script/a.txt", "wx"); // 16
        await rec(call((cb) => s.rename("script/a.txt", "script/b.txt", cb))); // 17
        await rec(call<Stats>((cb) => s.stat("script/a.txt", cb)), statsOf); // 18
        const h3 = (await handle("script/c.txt", "w"))!; // 19
        await rec(call((cb) => s.close(h3, cb))); // 20
        await rec(call((cb) => s.rename("script/b.txt", "script/c.txt", cb))); // 21
        const h4 = (await rec(call<Buffer>((cb) => s.opendir("script", cb)), () => "handle"))!; // 22
        await rec(
          new Promise<FileEntry[]>((res, rej) => readdirFull(s, h4, (e, l) => (e ? rej(e) : res(l)))),
          (l) => l.map((e) => [e.filename, e.attrs.mode, e.attrs.size]),
        ); // 23
        await rec(new Promise<FileEntry[]>((res, rej) => s.readdir(h4, (e, l) => (e ? rej(e) : res(l))))); // 24: EOF
        await rec(call((cb) => s.close(h4, cb))); // 25
        await rec(call((cb) => s.utimes("script/b.txt", 1_000_000, 1_000_000, cb))); // 26
        await rec(call<Stats>((cb) => s.stat("script/b.txt", cb)), (st) => ({ ...statsOf(st), mtime: st.mtime })); // 27
        await rec(call((cb) => s.unlink("script", cb))); // 28
        await rec(call((cb) => s.rmdir("script", cb))); // 29
        await rec(call((cb) => s.mkdir("/outside", cb))); // 30
      } finally {
        client.end();
      }
      return out;
    }

    const onMain = await runScript("main");
    const onPlain = await runScript("plain");
    expect(onMain).toHaveLength(30);
    expect(onPlain).toEqual(onMain);
    // A few anchors, so "equal" cannot mean "equally broken".
    expect(onMain[0]).toEqual({ ok: true, value: "/home/test" });
    expect(onMain[2]).toEqual({ ok: false, code: FAILURE });
    expect(onMain[11]).toEqual({ ok: true, value: "hello" });
    expect(onMain[12]).toEqual({ ok: true, value: 0 });
    expect(onMain[14]).toEqual({ ok: false, code: NO_SUCH_FILE });
    expect(onMain[20]).toEqual({ ok: false, code: FAILURE });
    expect(onMain[23]).toEqual({ ok: false, code: STATUS_EOF });
    expect(onMain[26]).toMatchObject({ ok: true, value: { size: 13, mtime: 1_000_000 } });
    expect(onMain[29]).toEqual({ ok: false, code: PERMISSION_DENIED });
  });

  it("options: shortReads halves READ answers, reverseWriteAcks answers pipelined WRITEs last first, noMode lists a name without mode bits", async () => {
    for (const name of ["main", "plain"] as const) {
      await control(name, "__reset", { pathPrefix: "/home/test/opt/" });
      await control(name, "__seed", {
        files: [
          { path: "/home/test/opt/short/f", size: 1000, seed: 7 },
          { path: "/home/test/opt/nomode/f", base64: b64("x") },
        ],
        dirs: ["/home/test/opt/rev"],
        noMode: ["/home/test/opt/nomode/f"],
      });
      await control(name, "__options", { pathPrefix: "/home/test/opt/short/", shortReads: true });
      await control(name, "__options", { pathPrefix: "/home/test/opt/rev/", reverseWriteAcks: { batch: 4 } });
      const client = await connect(name, PASSWORD_LOGIN);
      try {
        const s = await sftpOf(client);
        const h = await call<Buffer>((cb) => s.open("/home/test/opt/short/f", "r", cb));
        const n = await new Promise<number>((res, rej) =>
          s.read(h, Buffer.alloc(1000), 0, 1000, 0, (e, got) => (e ? rej(e) : res(got))),
        );
        expect(n).toBe(500);
        await call((cb) => s.close(h, cb));

        const w = await call<Buffer>((cb) => s.open("/home/test/opt/rev/f", "w", cb));
        const order: number[] = [];
        await Promise.all(
          [0, 1, 2, 3].map(
            (i) =>
              new Promise<void>((res, rej) =>
                s.write(w, Buffer.alloc(10, i), 0, 10, i * 10, (e) => {
                  if (e) return rej(e);
                  order.push(i);
                  res();
                }),
              ),
          ),
        );
        expect(order).toEqual([3, 2, 1, 0]);
        await call((cb) => s.close(w, cb));
        expect((await control(name, "__dump?prefix=/home/test/opt/rev/")).files[0].size).toBe(40);

        const list = await call<FileEntry[]>((cb) => s.readdir("/home/test/opt/nomode", cb));
        expect(list).toHaveLength(1);
        expect(list[0]!.attrs.mode).toBeUndefined();
        expect(list[0]!.attrs.size).toBe(1);
      } finally {
        client.end();
      }
    }
  });

  it("wholeFilesOnly: create + truncate, sequential WRITEs, fsync, exclusive create, read-only open and remove pass; a reopen for writing, APPEND and a WRITE off the end are refused", async () => {
    for (const name of ["main", "plain"] as const) {
      await control(name, "__reset", { pathPrefix: "/home/test/whole/" });
      await control(name, "__seed", { files: [{ path: "/home/test/whole/old", base64: b64("old bytes") }] });
      await control(name, "__options", { pathPrefix: "/home/test/whole/", wholeFilesOnly: true });
      const client = await connect(name, PASSWORD_LOGIN);
      try {
        const s = await sftpOf(client);
        // Create + truncate of a file that exists, then pipelined WRITEs in offset order.
        const data = randomBytes(200_000);
        const h = await call<Buffer>((cb) => s.open("/home/test/whole/old", "w", cb));
        await writePipelined(s, h, data, 16_384);
        if (name === "main") await call((cb) => s.ext_openssh_fsync(h, cb));
        await call((cb) => s.close(h, cb));
        // The mode refuses reopening for writing, never reading: a read-only open and a full read.
        expect(sha256(await readAll(s, "/home/test/whole/old"))).toBe(sha256(data));
        // Exclusive create of a new file.
        const x = await call<Buffer>((cb) => s.open("/home/test/whole/new", "wx", cb));
        await call((cb) => s.write(x, Buffer.from("abc"), 0, 3, 0, cb));
        await call((cb) => s.close(x, cb));

        // A reopen for writing (no CREAT) of a file that exists, and APPEND (to an existing file
        // or a new one) are refused; nothing is created or changed.
        expect(await codeOf(call<Buffer>((cb) => s.open("/home/test/whole/old", "r+", cb)))).toBe(OP_UNSUPPORTED);
        expect(await codeOf(call<Buffer>((cb) => s.open("/home/test/whole/old", "a", cb)))).toBe(OP_UNSUPPORTED);
        expect(await codeOf(call<Buffer>((cb) => s.open("/home/test/whole/fresh", "a", cb)))).toBe(OP_UNSUPPORTED);
        // Without CREAT, a missing file is still answered as missing.
        expect(await codeOf(call<Buffer>((cb) => s.open("/home/test/whole/missing", "r+", cb)))).toBe(NO_SUCH_FILE);

        // A WRITE at a gap and a WRITE back over taken bytes are refused and take nothing: the
        // next WRITE at the end still passes.
        const g = await call<Buffer>((cb) => s.open("/home/test/whole/gap", "w", cb));
        await call((cb) => s.write(g, Buffer.from("0123456789"), 0, 10, 0, cb));
        expect(await codeOf(call((cb) => s.write(g, Buffer.from("x"), 0, 1, 20, cb)))).toBe(OP_UNSUPPORTED);
        expect(await codeOf(call((cb) => s.write(g, Buffer.from("x"), 0, 1, 5, cb)))).toBe(OP_UNSUPPORTED);
        await call((cb) => s.write(g, Buffer.from("abc"), 0, 3, 10, cb));
        await call((cb) => s.close(g, cb));

        await call((cb) => s.unlink("/home/test/whole/new", cb));
        const dump = await control(name, "__dump?prefix=/home/test/whole/");
        expect(dump.files.map((f: DumpFile) => [f.path, f.size, f.sha256])).toEqual([
          ["/home/test/whole/gap", 13, sha256(Buffer.from("0123456789abc"))],
          ["/home/test/whole/old", 200_000, sha256(data)],
        ]);
      } finally {
        client.end();
      }
    }
  });

  it("wholeFilesOnly: a rename onto a file passes with posix-rename (main) and by the adapter's rename-aside sequence without it (plain)", async () => {
    const seedPair = async (name: FakeSftpServerName) => {
      await control(name, "__reset", { pathPrefix: "/home/test/wren/" });
      await control(name, "__seed", {
        files: [
          { path: "/home/test/wren/temp", base64: b64("new") },
          { path: "/home/test/wren/final", base64: b64("old!") },
        ],
      });
      await control(name, "__options", { pathPrefix: "/home/test/wren/", wholeFilesOnly: true });
    };
    const onlyNewFinal = async (name: FakeSftpServerName) => {
      const dump = await control(name, "__dump?prefix=/home/test/wren/");
      expect(dump.files.map((f: DumpFile) => [f.path, f.sha256])).toEqual([["/home/test/wren/final", sha256(Buffer.from("new"))]]);
    };

    await seedPair("main");
    const mainClient = await connect("main", PASSWORD_LOGIN);
    try {
      const s = await sftpOf(mainClient);
      await call((cb) => s.ext_openssh_rename("/home/test/wren/temp", "/home/test/wren/final", cb));
    } finally {
      mainClient.end();
    }
    await onlyNewFinal("main");

    // Exactly the requests SftpProvider.move sends without posix-rename (src/providers/sftp.ts).
    await seedPair("plain");
    const plainClient = await connect("plain", PASSWORD_LOGIN);
    try {
      const s = await sftpOf(plainClient);
      const aside = "/home/test/wren/.aside";
      expect(await codeOf(call((cb) => s.rename("/home/test/wren/temp", "/home/test/wren/final", cb)))).toBe(FAILURE);
      expect((await call<Stats>((cb) => s.stat("/home/test/wren/temp", cb))).size).toBe(3);
      expect((await call<Stats>((cb) => s.stat("/home/test/wren/final", cb))).isFile()).toBe(true);
      await call((cb) => s.rename("/home/test/wren/final", aside, cb));
      await call((cb) => s.rename("/home/test/wren/temp", "/home/test/wren/final", cb));
      await call((cb) => s.unlink(aside, cb));
    } finally {
      plainClient.end();
    }
    await onlyNewFinal("plain");
  });

  it("wholeFilesOnly with reverseWriteAcks: pipelined WRITEs in offset order pass whatever the order of their answers", async () => {
    for (const name of ["main", "plain"] as const) {
      await control(name, "__reset", { pathPrefix: "/home/test/wrev/" });
      await control(name, "__seed", { dirs: ["/home/test/wrev"] });
      await control(name, "__options", { pathPrefix: "/home/test/wrev/", wholeFilesOnly: true, reverseWriteAcks: { batch: 4 } });
      const client = await connect(name, PASSWORD_LOGIN);
      try {
        const s = await sftpOf(client);
        const data = randomBytes(40);
        const w = await call<Buffer>((cb) => s.open("/home/test/wrev/f", "w", cb));
        expect(await writePipelined(s, w, data, 10)).toEqual([3, 2, 1, 0]);
        await call((cb) => s.close(w, cb));
        const dump = await control(name, "__dump?prefix=/home/test/wrev/");
        expect(dump.files.map((f: DumpFile) => [f.size, f.sha256])).toEqual([[40, sha256(data)]]);
      } finally {
        client.end();
      }
    }
  });

  it("__reset clears wholeFilesOnly and rekeyAfterBytes; bad option values are refused", async () => {
    const file = { path: "/home/test/wclr/f", base64: b64("abc") };
    await control("main", "__reset", { pathPrefix: "/home/test/wclr/" });
    await control("main", "__options", { pathPrefix: "/home/test/wclr/", wholeFilesOnly: true, rekeyAfterBytes: 1 });
    await control("main", "__reset", { pathPrefix: "/home/test/wclr/" });
    await control("main", "__seed", { files: [file] });
    const since = await lastSeq("main");
    const client = await connect("main", PASSWORD_LOGIN);
    try {
      const s = await sftpOf(client);
      // Both would be refused with the mode on; and one byte taken would start a rekey.
      const h = await call<Buffer>((cb) => s.open(file.path, "r+", cb));
      await call((cb) => s.write(h, Buffer.from("z"), 0, 1, 10, cb));
      await call((cb) => s.close(h, cb));
    } finally {
      client.end();
    }
    expect((await control("main", "__dump?prefix=/home/test/wclr/")).files[0].size).toBe(11);
    const log = await connLogOf("main", since, file.path);
    expect(log.some((e) => e.op === "WRITE")).toBe(true);
    expect(log.filter((e) => e.op.startsWith("rekey"))).toEqual([]);

    for (const bad of [{ wholeFilesOnly: "yes" }, { rekeyAfterBytes: 0 }, { rekeyAfterBytes: 1.5 }, { rekeyAfterBytes: true }]) {
      const res = await fake.control(
        new Request("http://sftp.fake.test/main/__options", {
          method: "POST",
          body: JSON.stringify({ pathPrefix: "/home/test/wclr/", ...bad }),
        }),
      );
      expect(res.status).toBe(400);
    }
  });

  it("rekeyAfterBytes: a 3 MiB pipelined write goes on through one key re-exchange the server starts mid-write, and lands whole", async () => {
    const path = "/home/test/rekey/f";
    await control("main", "__reset", { pathPrefix: "/home/test/rekey/" });
    await control("main", "__seed", { dirs: ["/home/test/rekey"] });
    // With the mode on too, so the WRITEs around the exchange are also checked for order.
    await control("main", "__options", { pathPrefix: "/home/test/rekey/", wholeFilesOnly: true, rekeyAfterBytes: 1024 * 1024 });
    const data = randomBytes(3 * 1024 * 1024);
    const since = await lastSeq("main");
    const client = await connect("main", PASSWORD_LOGIN);
    try {
      const s = await sftpOf(client);
      const h = await call<Buffer>((cb) => s.open(path, "w", cb));
      await writePipelined(s, h, data, 32_768);
      await call((cb) => s.close(h, cb));
    } finally {
      client.end();
    }
    const dump = await control("main", "__dump?prefix=/home/test/rekey/");
    expect(dump.files.map((f: DumpFile) => [f.path, f.size, f.sha256])).toEqual([[path, data.length, sha256(data)]]);

    const log = await eventually(
      () => connLogOf("main", since, path),
      (l) => l.some((e) => e.op === "rekey"),
    );
    const ops = log.map((e) => e.op);
    expect(ops.filter((op) => op === "rekey-start")).toHaveLength(1);
    expect(ops.filter((op) => op === "rekey")).toHaveLength(1);
    // The first exchange and the re-exchange.
    expect(ops.filter((op) => op === "handshake")).toHaveLength(2);
    expect(log.find((e) => e.op === "rekey-start")?.path).toBe(path);
    // Started after the 32nd WRITE of 32 KiB (1 MiB taken); the other 64 were served after it.
    expect(ops.slice(ops.indexOf("rekey-start")).filter((op) => op === "WRITE")).toHaveLength(64);
  });

  it("a tagged listener serves the same tree; its log, stats and faults are its own; a reset by tag clears its faults", async () => {
    await control("main", "__reset", { pathPrefix: "/home/test/tag/" });
    await control("main", "__seed", { files: [{ path: "/home/test/tag/f", base64: b64("tagged") }] });
    const port = await listener("main", "tag-a");
    expect(port).not.toBe(fake.servers.main.port);
    expect((await control("main", "__stats?tag=tag-a")).port).toBe(port);
    // A tag in use is refused.
    const again = await fake.control(
      new Request("http://sftp.fake.test/main/__listener", { method: "POST", body: JSON.stringify({ tag: "tag-a" }) }),
    );
    expect(again.status).toBe(400);

    // A STAT fault limited to the tag: the shared port is not affected.
    await control("main", "__fault", { pathPrefix: "/home/test/tag/", op: "STAT", status: "FAILURE", tag: "tag-a" });
    const shared = await connect("main", PASSWORD_LOGIN);
    const tagged = await connectPort(port, PASSWORD_LOGIN);
    try {
      const s1 = await sftpOf(shared);
      const s2 = await sftpOf(tagged);
      expect((await call<Stats>((cb) => s1.stat("/home/test/tag/f", cb))).size).toBe(6);
      expect(await codeOf(call((cb) => s2.stat("/home/test/tag/f", cb)))).toBe(FAILURE);
      // Same tree: the tagged connection sees the file once the fault is spent.
      expect((await call<Stats>((cb) => s2.stat("/home/test/tag/f", cb))).size).toBe(6);
      const h = await call<Buffer>((cb) => s2.open("/home/test/tag/f", "r", cb));
      expect((await control("main", "__stats?tag=tag-a")).openConnections).toBe(1);
      expect((await control("main", "__stats?tag=tag-a")).openHandles).toBe(1);
      await call((cb) => s2.close(h, cb));
      // `peakHandles` keeps the most that were open at once; `openHandles` is the number open now.
      expect(await control("main", "__stats?tag=tag-a")).toMatchObject({ openHandles: 0, peakHandles: 1 });

      // A reset by tag clears that tag's faults, whatever their path.
      await control("main", "__fault", { pathPrefix: "/home/test/elsewhere/", op: "*", status: 4, tag: "tag-a", times: 5 });
      await control("main", "__fault", { pathPrefix: "/home/test/tag/", op: "STAT", status: 4, tag: "tag-a" });
      await control("main", "__reset", { tag: "tag-a" });
      expect((await call<Stats>((cb) => s2.stat("/home/test/tag/f", cb))).size).toBe(6);
    } finally {
      shared.end();
      tagged.end();
    }

    // The tag's log holds only its own connection, every entry tagged.
    const log = await eventually(
      async () => (await control("main", "__log?tag=tag-a")) as FakeSftpLogEntry[],
      (l) => l.some((e) => e.op === "close"),
    );
    expect(new Set(log.map((e) => e.conn)).size).toBe(1);
    expect(log.every((e) => e.tag === "tag-a")).toBe(true);
    expect(log.map((e) => e.op)).toEqual(expect.arrayContaining(["connect", "handshake", "auth:password:ok", "STAT", "close"]));

    // A connect fault must name a tag; with one it hits only that listener.
    const untagged = await fake.control(
      new Request("http://sftp.fake.test/main/__fault", { method: "POST", body: JSON.stringify({ op: "connect", status: "drop" }) }),
    );
    expect(untagged.status).toBe(400);
    await control("main", "__fault", { op: "connect", status: "drop", tag: "tag-a" });
    const stillFine = await connect("main", PASSWORD_LOGIN);
    stillFine.end();
    await expect(connectPort(port, PASSWORD_LOGIN)).rejects.toThrow();
    const after = await connectPort(port, PASSWORD_LOGIN); // the fault was used once
    after.end();

    await control("main", "__unlisten", { tag: "tag-a" });
    const refused = await new Promise<Error | null>((resolve) => {
      const sock = netConnect({ host: "127.0.0.1", port });
      sock.once("connect", () => {
        sock.destroy();
        resolve(null);
      });
      sock.once("error", resolve);
    });
    expect(refused).not.toBeNull();
  });

  it("faults: a numeric status answers once, 'stall' never answers while the connection stays up, a connect 'stall' never speaks SSH", async () => {
    await control("plain", "__reset", { pathPrefix: "/home/test/fx/" });
    await control("plain", "__seed", { files: [{ path: "/home/test/fx/a", base64: b64("a") }, { path: "/home/test/fx/b", base64: b64("bb") }] });
    await control("plain", "__fault", { pathPrefix: "/home/test/fx/a", op: "OPEN", status: PERMISSION_DENIED });
    await control("plain", "__fault", { pathPrefix: "/home/test/fx/a", op: "STAT", status: "stall" });
    const client = await connect("plain", PASSWORD_LOGIN);
    try {
      const s = await sftpOf(client);
      expect(await codeOf(call<Buffer>((cb) => s.open("/home/test/fx/a", "r", cb)))).toBe(PERMISSION_DENIED);
      const h = await call<Buffer>((cb) => s.open("/home/test/fx/a", "r", cb)); // used once
      await call((cb) => s.close(h, cb));
      const stalled = call<Stats>((cb) => s.stat("/home/test/fx/a", cb)).then(
        () => "answered",
        () => "failed",
      );
      const waited = await Promise.race([stalled, new Promise((r) => setTimeout(() => r("no answer"), 500))]);
      expect(waited).toBe("no answer");
      // The connection is still up and later requests are answered.
      expect((await call<Stats>((cb) => s.stat("/home/test/fx/b", cb))).size).toBe(2);
    } finally {
      client.end();
    }

    const port = await listener("plain", "fx-connect");
    await control("plain", "__fault", { op: "connect", status: "stall", tag: "fx-connect" });
    await expect(connectPort(port, { ...PASSWORD_LOGIN, readyTimeout: 500 })).rejects.toMatchObject({ level: "client-timeout" });
    const log = await eventually(
      async () => (await control("plain", "__log?tag=fx-connect")) as FakeSftpLogEntry[],
      (l) => l.some((e) => e.op === "close"),
    );
    // Accepted, never handed to SSH: no key exchange was even attempted, so no kex-failed.
    expect(log.map((e) => e.op)).toEqual(["connect", "close"]);
    await control("plain", "__unlisten", { tag: "fx-connect" });
  });

  it("OpenSSH-like answers: wrong-mode READ/WRITE, RENAME onto itself, SETSTAT size; prefixes match whole segments; main says OpenSSH_9.6", async () => {
    expect(await identOf(fake.servers.main.port)).toBe("SSH-2.0-OpenSSH_9.6");
    expect(await identOf(fake.servers.plain.port)).toMatch(/^SSH-2\.0-ssh2js/);

    for (const name of ["main", "plain"] as const) {
      await control(name, "__reset", { pathPrefix: "/home/test/ossh/" });
      await control(name, "__seed", { files: [{ path: "/home/test/ossh/a", base64: b64("abcdef") }], dirs: ["/home/test/ossh/d"] });
      const client = await connect(name, PASSWORD_LOGIN);
      try {
        const s = await sftpOf(client);
        const r = await call<Buffer>((cb) => s.open("/home/test/ossh/a", "r", cb));
        expect(await codeOf(call((cb) => s.write(r, Buffer.from("x"), 0, 1, 0, cb)))).toBe(FAILURE);
        await call((cb) => s.close(r, cb));
        const w = await call<Buffer>((cb) => s.open("/home/test/ossh/a", "a", cb));
        const read = new Promise<number>((res, rej) => s.read(w, Buffer.alloc(4), 0, 4, 0, (e, n) => (e ? rej(e) : res(n))));
        expect(await codeOf(read)).toBe(FAILURE);
        await call((cb) => s.close(w, cb));

        expect(await codeOf(call((cb) => s.rename("/home/test/ossh/a", "/home/test/ossh/a", cb)))).toBe(FAILURE);
        if (name === "main") await call((cb) => s.ext_openssh_rename("/home/test/ossh/a", "/home/test/ossh/a", cb));

        await call((cb) => s.setstat("/home/test/ossh/a", { size: 3 }, cb));
        expect((await call<Stats>((cb) => s.stat("/home/test/ossh/a", cb))).size).toBe(3);
        await call((cb) => s.setstat("/home/test/ossh/a", { size: 5 }, cb));
        expect((await control(name, "__dump?prefix=/home/test/ossh/a")).files[0].sha256).toBe(
          sha256(Buffer.from([0x61, 0x62, 0x63, 0, 0])),
        );
        expect(await codeOf(call((cb) => s.setstat("/home/test/ossh/d", { size: 0 }, cb)))).toBe(FAILURE);
      } finally {
        client.end();
      }
    }

    await control("main", "__reset", { pathPrefix: "/home/test/seg/" });
    await control("main", "__seed", {
      files: [
        { path: "/home/test/seg/t1/a", base64: b64("1") },
        { path: "/home/test/seg/t10/b", base64: b64("10") },
      ],
    });
    await control("main", "__reset", { pathPrefix: "/home/test/seg/t1" });
    const dump = await control("main", "__dump?prefix=/home/test/seg/t1");
    expect(dump.files).toEqual([]);
    expect(dump.dirs).toEqual([]);
    expect((await control("main", "__dump?prefix=/home/test/seg/t10")).files.map((f: { path: string }) => f.path)).toEqual([
      "/home/test/seg/t10/b",
    ]);
  });

  it("attach(): a client speaking through an in-memory stream pair logs in and lists a folder", async () => {
    const [mine, theirs] = duplexPair();
    fake.attach("main", theirs);
    const client = await new Promise<SshClient>((resolve, reject) => {
      const c = new Client();
      c.once("ready", () => resolve(c));
      c.on("error", reject);
      c.connect({ sock: mine, ...PASSWORD_LOGIN, readyTimeout: 20_000 });
    });
    try {
      const s = await sftpOf(client);
      const list = await call<FileEntry[]>((cb) => s.readdir("/home", cb));
      expect(list.map((e) => e.filename).sort()).toEqual(["key", "test"]);
    } finally {
      client.end();
    }
  });

  it("a listener's kex and hostKeys: it offers that exchange and serves exactly those keys; bad values are 400; a plain listener's answer has no hostKeys", async () => {
    type Answer = { port: number; tag: string; hostKeys?: Array<{ type: string; sha256: string }> };
    const fingerprintOf = (key: Buffer) => `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;

    // kex: the listener offers only that exchange, and the log names it.
    const dh = (await control("main", "__listener", { tag: "kex-g16", kex: ["diffie-hellman-group16-sha512"] })) as Answer;
    expect(dh.hostKeys).toBeUndefined();
    const dhClient = await connectPort(dh.port, PASSWORD_LOGIN);
    dhClient.end();
    const dhLog = await eventually(
      async () => (await control("main", "__log?tag=kex-g16")) as FakeSftpLogEntry[],
      (l) => l.some((e) => e.op === "close"),
    );
    expect(dhLog.find((e) => e.op === "handshake")?.detail?.kex).toBe("diffie-hellman-group16-sha512");

    // hostKeys: two keys, listed in the order asked; each served to a client that asks for its type.
    const two = (await control("plain", "__listener", { tag: "keys-two", hostKeys: ["ed25519", "rsa"] })) as Answer;
    expect(two.hostKeys?.map((k) => k.type)).toEqual(["ssh-ed25519", "ssh-rsa"]);
    const [ed25519, rsa] = two.hostKeys ?? [];
    expect(ed25519?.sha256).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(rsa?.sha256).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(rsa?.sha256).not.toBe(ed25519?.sha256);
    for (const [algorithm, expected] of [
      ["rsa-sha2-512", rsa?.sha256],
      ["ssh-ed25519", ed25519?.sha256],
    ] as const) {
      let seen = "";
      const client = await connectPort(two.port, {
        ...PASSWORD_LOGIN,
        algorithms: { serverHostKey: [algorithm] },
        hostVerifier: (key: Buffer) => {
          seen = fingerprintOf(key);
          return true;
        },
      });
      client.end();
      expect(seen, algorithm).toBe(expected);
    }
    // A key is kept per server and kind: another listener of the server serves the same RSA key.
    const again = (await control("plain", "__listener", { tag: "keys-again", hostKeys: ["rsa"] })) as Answer;
    expect(again.hostKeys).toEqual([{ type: "ssh-rsa", sha256: rsa?.sha256 }]);

    // Bad values (and a name ssh2 does not know) are 400, and no listener is opened for them.
    const bodies: unknown[] = [
      { kex: [] },
      { kex: "diffie-hellman-group16-sha512" },
      { kex: [7] },
      { kex: ["ecdh-sha2-nistp256", "ecdh-sha2-nistp256"] },
      { kex: ["no-such-exchange"] },
      { kex: Array.from({ length: 21 }, (_, i) => `name-${i}`) },
      { hostKeys: [] },
      { hostKeys: "rsa" },
      { hostKeys: ["dsa"] },
      { hostKeys: ["ed25519", "ed25519"] },
      { hostKeys: ["rsa", "rsa1024"] },
    ];
    for (const body of bodies) {
      const res = await fake.control(new Request("http://sftp.fake.test/main/__listener", { method: "POST", body: JSON.stringify(body) }));
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(((await res.json()) as { error: string }).error, JSON.stringify(body)).toMatch(/^(kex|hostKeys|ssh2 refused)/);
    }
    // The cap is stated in the message.
    const tooMany = await fake.control(
      new Request("http://sftp.fake.test/main/__listener", {
        method: "POST",
        body: JSON.stringify({ kex: Array.from({ length: 21 }, () => "ecdh-sha2-nistp256").map((n, i) => `${n}-${i}`) }),
      }),
    );
    expect(tooMany.status).toBe(400);
    expect(((await tooMany.json()) as { error: string }).error).toBe("kex must be a non-empty array of at most 20 distinct key exchange names");

    // Without the options the answer is as it always was: no hostKeys.
    const plainAnswer = (await control("main", "__listener", { tag: "no-options" })) as Answer;
    expect(Object.keys(plainAnswer).sort()).toEqual(["port", "tag"]);

    await control("main", "__unlisten", { tag: "kex-g16" });
    await control("plain", "__unlisten", { tag: "keys-two" });
    await control("plain", "__unlisten", { tag: "keys-again" });
    await control("main", "__unlisten", { tag: "no-options" });
  });
});
