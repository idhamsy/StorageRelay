// The SFTP adapter (src/providers/sftp.ts; Plan 3B Tasks 6 and 7) inside workerd, over cloudflare:sockets
// to the test SFTP server on 127.0.0.1 (test/fakes/fake-sftp.ts): the shared provider contract on
// `main` (posix-rename, OpenSSH ident) and on `plain` (ssh2's own SFTPv3, no extension), plus the
// SFTP-specific cases. The fake is one instance shared by every worker test file: each test uses
// its own root folder under a unique prefix and resets only that prefix; tests that look at the
// fake's log, counts or faults use their own tagged listener (closed in afterAll). Every provider
// built here is closed after its test (closeProviders, as a Workflow step's scope does).
import { connect } from "cloudflare:sockets";
import { env } from "cloudflare:workers";
import { Buffer } from "node:buffer";
import { Duplex } from "node:stream";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { SFTP_WHOLE_MAX_BYTES, SFTP_WHOLE_MAX_GIB, sizeLimitText } from "../../../shared/whole-file-limits.js";
import { isTempName, tempPathFor } from "../../../src/engine/streams.js";
import { closeProviders } from "../../../src/providers/scope.js";
import { openSftp, presentedHostKey, SFTP_TIMEOUTS, type SftpDeps } from "../../../src/providers/sftp-conn.js";
import {
  __testing,
  createSftpProvider,
  SFTP_CASE_SENSITIVE_NAMES,
  SFTP_IO_BYTES,
  SFTP_MAX_UPLOAD,
  SFTP_WINDOW,
  type SftpConfig,
} from "../../../src/providers/sftp.js";
import {
  AuthExpired,
  Fatal,
  isConnectFatal,
  NotFound,
  ProviderError,
  Transient,
  type ListPage,
  type PartReceipt,
  type Provider,
  type UploadSession,
} from "../../../src/providers/types.js";
import { SIZE_CHANGED } from "../../../src/providers/upload.js";
import type { FakeSftpServerName } from "../../fakes/fake-sftp.js";
import { sftpTestDeps, sftpTestListener, type SftpTestTarget } from "../sftp-dial.js";
import { collect, providerContract, streamOf, testBytes } from "./contract.js";

const CONTROL = "http://sftp.fake.test";
/** The fake's password account (test/fakes/fake-sftp.ts; that module is Node-only). */
const PASSWORD_USER = "test";
const PASSWORD = "test-password";
const HOME = "/home/test";
const WRONG_PIN = `SHA256:${"A".repeat(43)}`;
const RUN = crypto.randomUUID().slice(0, 8);
const MiB = 1024 * 1024;
const LONG = { timeout: 120_000 };
const noSleep = { sleep: async () => {} };
const NOTE = "this server has no atomic rename: while a file is replaced, the old copy sits under a temporary name for a moment";
const STOPPED_ANSWERING = "the server accepted the login, then stopped answering — try again later";
/** File names the fault cases use: none may appear in an error message. */
const NAMES = [
  "old.bin",
  "new.bin",
  "drop.bin",
  "long.bin",
  "short.bin",
  "missing.bin",
  "nothing.bin",
  "dirt",
  "big.bin",
  "w.bin",
  "joined.bin",
  "off.bin",
  "keep.bin",
  "retried.bin",
  "refuse.bin",
  "gone.bin",
  "target.bin",
  "kept.bin",
  "victim.bin",
  "x.bin",
  "json.bin",
  "stall.bin",
  "paced.bin",
  ".ecs-tmp",
];

interface LogEntry {
  seq: number;
  conn: number;
  tag?: string;
  op: string;
  path?: string;
  to?: string;
  offset?: number;
  length?: number;
}
interface Dump {
  files: Array<{ path: string; size: number; sha256: string; mtime: number }>;
  dirs: string[];
  links: Array<{ path: string; target: string }>;
  special: string[];
}

// ------------------------------------------------------------------------------------- the fake

async function post(server: FakeSftpServerName, endpoint: string, body: unknown): Promise<void> {
  const res = await fetch(`${CONTROL}/${server}/${endpoint}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`fake SFTP ${endpoint}: ${res.status} ${await res.text()}`);
  await res.body?.cancel();
}

async function get<T>(server: FakeSftpServerName, endpointAndQuery: string): Promise<T> {
  const res = await fetch(`${CONTROL}/${server}/${endpointAndQuery}`);
  if (!res.ok) throw new Error(`fake SFTP ${endpointAndQuery}: ${res.status} ${await res.text()}`);
  return res.json<T>();
}

const dump = (server: FakeSftpServerName, prefix: string) => get<Dump>(server, `__dump?prefix=${encodeURIComponent(prefix)}`);
const log = (server: FakeSftpServerName, tag: string, since = 0) =>
  get<LogEntry[]>(server, `__log?tag=${encodeURIComponent(tag)}&since=${since}`);
const stats = (server: FakeSftpServerName, tag: string) =>
  get<{ openConnections: number; openHandles: number; peakHandles: number }>(server, `__stats?tag=${encodeURIComponent(tag)}`);
/** The log's SFTP requests (connection events carry no path). */
const requests = (entries: LogEntry[]) => entries.filter((e) => e.path !== undefined);
const ops = (entries: LogEntry[]) => entries.map((e) => e.op);
const lastSeq = (entries: LogEntry[]) => entries.reduce((m, e) => Math.max(m, e.seq), 0);
const fileAt = (d: Dump, path: string) => d.files.find((f) => f.path === path);
const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);

/** Polls `read` until `done` holds. */
async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string): Promise<T> {
  const until = Date.now() + 10_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const roots: Array<{ server: FakeSftpServerName; root: string }> = [];
let rootCount = 0;

/** A new, empty folder for one test on `server`'s tree (reset in afterAll). */
async function freshRoot(server: FakeSftpServerName, name: string): Promise<string> {
  const root = `${HOME}/t6-${RUN}-${name}-${++rootCount}`;
  await post(server, "__seed", { dirs: [root] });
  roots.push({ server, root });
  return root;
}

const listeners: Array<{ server: FakeSftpServerName; tag: string }> = [];

/** A tagged listener of the fake for one test (closed in afterAll). */
async function listener(server: FakeSftpServerName): Promise<SftpTestTarget & { tag: string }> {
  const target = await sftpTestListener(server);
  listeners.push({ server, tag: target.tag });
  return target;
}

// ------------------------------------------------------------------------------------- providers

const opened: Provider[] = [];

function sftp(
  server: FakeSftpServerName,
  root: string,
  opts: { target?: SftpTestTarget; config?: Partial<SftpConfig>; deps?: SftpDeps } = {},
): Provider {
  const target = opts.target ?? sftpTestDeps(server);
  const p = createSftpProvider(
    {
      host: target.host,
      port: target.port,
      username: PASSWORD_USER,
      auth: "password",
      password: PASSWORD,
      privateKey: "",
      passphrase: "",
      hostKeySha256: env.TEST_SFTP.servers[server].hostKeySha256,
      root,
      ...opts.config,
    },
    { ...target.deps, retry: noSleep, ...opts.deps },
  );
  opened.push(p);
  return p;
}

afterEach(async () => {
  await closeProviders(...opened.splice(0));
});

afterAll(async () => {
  for (const { server, root } of roots) await post(server, "__reset", { pathPrefix: root }).catch(() => undefined);
  for (const { server, tag } of listeners) await post(server, "__unlisten", { tag }).catch(() => undefined);
});

/** Every error a fault case got, for the message-hygiene case at the end. */
const thrown: ProviderError[] = [];

/** The rejection of `promise` (fails the test if it resolves); recorded for the hygiene check. */
async function rejection(promise: Promise<unknown>): Promise<ProviderError> {
  const outcome = await promise.then(
    (value) => ({ resolved: value }),
    (err: unknown) => ({ err }),
  );
  if (!("err" in outcome)) throw new Error("expected a rejection");
  expect(outcome.err).toBeInstanceOf(ProviderError);
  thrown.push(outcome.err as ProviderError);
  return outcome.err as ProviderError;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Compare without handing vitest megabytes to diff. */
function expectSameBytes(actual: Uint8Array, expected: Uint8Array): void {
  expect(actual.length).toBe(expected.length);
  let first = -1;
  for (let i = 0; i < actual.length; i++) {
    if (actual[i] !== expected[i]) {
      first = i;
      break;
    }
  }
  expect(first, "index of the first differing byte").toBe(-1);
}

const put = (p: Provider, path: string, bytes: Uint8Array) => p.write(path, streamOf(bytes), bytes.length);

/**
 * Plan 2026-11-23 Task 1: `n` small files (1 to 64 KiB) written at once on one instance, as a batch
 * step's small lane sends them: `mkdirs(parent)`, then `write(temp)` and `move(temp, final)` on an
 * adapter with atomic moves, else `write(final)`. Three folders: `lane/old` (made beforehand by
 * `other`, with a file in it), `lane/new` and `lane/new/deeper` (both new). Then every file reads
 * back byte for byte, and no folder lists a temp name.
 */
async function smallFilesAtOnce(p: Provider, other: Provider, n: number): Promise<void> {
  await other.mkdirs("lane/old");
  await other.write("lane/old/keep.bin", streamOf(testBytes(10, 9)), 10);
  const dirs = ["lane/old", "lane/new", "lane/new/deeper"];
  const files = Array.from({ length: n }, (_, i) => ({
    path: `${dirs[i % dirs.length]}/f${i}.bin`,
    bytes: testBytes(1024 * (1 + ((i * 37) % 64)), 200 + i),
  }));
  await Promise.all(
    files.map(async ({ path, bytes }) => {
      await p.mkdirs(path.slice(0, path.lastIndexOf("/")));
      if (p.capabilities.atomicMove) {
        const temp = await tempPathFor(path, "0123abcd-small-lane", "5e1ec7ed");
        await p.write(temp, streamOf(bytes), bytes.length);
        await p.move(temp, path);
      } else {
        await p.write(path, streamOf(bytes), bytes.length);
      }
    }),
  );
  for (const { path, bytes } of files) {
    const got = await collect(await p.read(path));
    expect(got.length, path).toBe(bytes.length);
    expect(got.findIndex((b, i) => b !== bytes[i]), path).toBe(-1);
  }
  for (const dir of dirs) {
    const listed = (await p.list(dir)).entries.filter((e) => !e.isDir).map((e) => e.path);
    expect(listed.filter((x) => isTempName(x.slice(x.lastIndexOf("/") + 1))), dir).toEqual([]);
    const mine = files.filter((f) => f.path.slice(0, f.path.lastIndexOf("/")) === dir).map((f) => f.path);
    expect(listed, dir).toEqual(expect.arrayContaining(mine));
  }
}

/** Plan 2026-11-23 Task 1: `n` small files (written one at a time by `writer`) read at once through `p`. */
async function smallReadsAtOnce(p: Provider, writer: Provider, n: number): Promise<void> {
  const files = Array.from({ length: n }, (_, i) => ({
    path: `reads/d${i % 2}/r${i}.bin`,
    bytes: testBytes(1024 * (1 + ((i * 29) % 64)), 300 + i),
  }));
  for (const { path, bytes } of files) {
    await writer.mkdirs(path.slice(0, path.lastIndexOf("/")));
    await writer.write(path, streamOf(bytes), bytes.length);
  }
  const got = await Promise.all(files.map(async ({ path }) => collect(await p.read(path))));
  for (const [i, { path, bytes }] of files.entries()) {
    expect(got[i]!.length, path).toBe(bytes.length);
    expect(got[i]!.findIndex((b, j) => b !== bytes[j]), path).toBe(-1);
  }
}

// Multipart helpers: part n of `data` cut at `partSize` (the last one shorter), as the engine cuts.
const partOf = (data: Uint8Array, partSize: number, n: number) =>
  data.subarray((n - 1) * partSize, Math.min(n * partSize, data.length));
const sendPart = (p: Provider, s: UploadSession, data: Uint8Array, partSize: number, n: number) => {
  const bytes = partOf(data, partSize, n);
  return p.uploadPart(s, n, streamOf(bytes), bytes.length);
};
/** The temp file of upload `s` under `root`, as the fake names it. */
const tmpOf = (root: string, s: UploadSession) => `${root}/${String(s.tmp)}`;
const tempFiles = (d: Dump) => d.files.filter((f) => isTempName(basename(f.path)));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const socketError = (e: unknown) => (e instanceof Error ? e : new Error("socket error"));

/**
 * A plain dial (pacedDial without pacing) whose `n`-th call waits until `open()` before it
 * connects; `reached` resolves when that call starts. Lets a test change the fake's tree while
 * the adapter is about to reconnect (a request that "landed with its answer lost").
 */
function gatedDial(n: number) {
  const base = pacedDial({});
  let calls = 0;
  let arrive!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const dial: NonNullable<SftpDeps["dial"]> = async (host, port, signal) => {
    if (++calls === n) {
      arrive();
      await gate;
    }
    return base(host, port, signal);
  };
  return { dial, reached, open: () => release() };
}

/** Bytes the paced dial delivers at a time. */
const PACED_PIECE = 16 * 1024;

/**
 * A dial to the fake over cloudflare:sockets, like the adapter's own, that paces the bytes: those
 * to the server at `up` and those from it at `down` bytes per second. With 64 requests of 32 KiB
 * queued, the last of them waits seconds before its answer, while answers keep arriving every
 * few tens of milliseconds: a slow link that is progressing. `beforeDown`, when set, runs before
 * each read from the server is handed to the client, which waits for it: a gate on the answers.
 */
function pacedDial(rates: { up?: number; down?: number; beforeDown?: () => Promise<void> }): NonNullable<SftpDeps["dial"]> {
  const pause = (bytes: number, rate: number | undefined) => (rate === undefined ? Promise.resolve() : sleep((bytes / rate) * 1000));
  return async (host, port) => {
    const socket = connect({ hostname: host, port });
    await socket.opened;
    const writer = socket.writable.getWriter();
    const reader = socket.readable.getReader();
    let pumping = false;
    const pump = async (): Promise<void> => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) {
            duplex.push(null);
            return;
          }
          const bytes = value as Uint8Array;
          await rates.beforeDown?.();
          if (duplex.destroyed) return;
          // In pieces, so one large read from the socket does not arrive as one late burst.
          let more = true;
          for (let at = 0; at < bytes.byteLength; at += PACED_PIECE) {
            const piece = bytes.subarray(at, Math.min(at + PACED_PIECE, bytes.byteLength));
            await pause(piece.byteLength, rates.down);
            if (duplex.destroyed) return;
            more = duplex.push(Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength)) && more;
          }
          if (!more) {
            pumping = false;
            return;
          }
        }
      } catch (e) {
        duplex.destroy(socketError(e));
      }
    };
    const duplex: Duplex = new Duplex({
      allowHalfOpen: false,
      read() {
        if (pumping) return;
        pumping = true;
        void pump();
      },
      write(chunk: Buffer, _encoding, done) {
        writer
          .write(chunk)
          .then(() => pause(chunk.length, rates.up))
          .then(
            () => done(),
            (e: unknown) => done(socketError(e)),
          );
      },
      final(done) {
        writer.close().then(
          () => done(),
          (e: unknown) => done(socketError(e)),
        );
      },
      destroy(err, done) {
        reader.cancel().catch(() => undefined);
        socket.close().catch(() => undefined);
        done(err);
      },
    });
    return duplex;
  };
}

// ------------------------------------------------------------------------------------- the contract

function contractOn(server: FakeSftpServerName) {
  const root = `${HOME}/t6-${RUN}-contract-${server}`;
  roots.push({ server, root });
  return {
    make: () => sftp(server, root),
    reset: async () => {
      await post(server, "__reset", { pathPrefix: root });
      await post(server, "__seed", { dirs: [root] });
    },
    pendingUploads: async () => (await dump(server, root)).files.filter((f) => isTempName(basename(f.path))).length,
  };
}

const onMain = contractOn("main");
const onPlain = contractOn("plain");
// The two multipart cases of each suite turn green in Task 7.
providerContract("sftp (posix-rename)", onMain.make, { reset: onMain.reset, multipart: true, copy: false, pendingUploads: onMain.pendingUploads });
providerContract("sftp (plain SFTPv3)", onPlain.make, { reset: onPlain.reset, multipart: true, copy: false, pendingUploads: onPlain.pendingUploads });

// ------------------------------------------------------------------------------------- SFTP cases

describe("sftp adapter", () => {
  it("every entry and stat has validator null and mtime in milliseconds", async () => {
    const root = await freshRoot("main", "mtime");
    const T = 1_700_000_123;
    await post("main", "__seed", { files: [{ path: `${root}/a.bin`, size: 10, seed: 1, mtime: T }], dirs: [`${root}/d`] });
    const p = sftp("main", root);
    const page = await p.list("");
    expect(page.cursor).toBeUndefined();
    const file = { path: "a.bin", size: 10, mtime: T * 1000, isDir: false, validator: null };
    const dir = { path: "d", size: 0, mtime: null, isDir: true, validator: null };
    expect([...page.entries].sort((a, b) => a.path.localeCompare(b.path))).toEqual([file, dir]);
    expect(await p.stat("a.bin")).toEqual(file);
    expect(await p.stat("d")).toEqual(dir);
  });

  it("read with ifMatch set reads normally", async () => {
    const root = await freshRoot("main", "ifmatch");
    const p = sftp("main", root);
    const data = testBytes(5000, 3);
    await put(p, "f.bin", data);
    expectSameBytes(await collect(await p.read("f.bin", undefined, { ifMatch: "not-a-validator" })), data);
    expectSameBytes(await collect(await p.read("f.bin", { start: 10, end: 4000 }, { ifMatch: "x" })), data.subarray(10, 4000));
  });

  it("read keeps at most 64 requests in flight and survives short reads", LONG, async () => {
    expect(SFTP_WINDOW).toBe(64);
    expect(SFTP_IO_BYTES).toBe(32 * 1024);
    const t = await listener("main");
    const root = await freshRoot("main", "window");
    const p = sftp("main", root, { target: t });
    await put(p, "big.bin", testBytes(4 * MiB, 11)); // 128 READs' worth

    // The first READ never answers: nothing can be delivered, so the window stays full.
    await post("main", "__fault", { pathPrefix: `${root}/big.bin`, op: "READ", status: "stall", tag: t.tag });
    const mark = lastSeq(await log("main", t.tag));
    const reader = (await p.read("big.bin")).getReader();
    const first = reader.read();
    first.catch(() => undefined);
    const readsSince = async () => requests(await log("main", t.tag, mark)).filter((e) => e.op === "READ");
    await waitFor(readsSince, (r) => r.length >= SFTP_WINDOW, "a full window of READs");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await readsSince()).length).toBe(SFTP_WINDOW);
    await reader.cancel();

    // Short reads: the fake answers about half of each READ; the rest is asked for.
    await post("main", "__options", { pathPrefix: `${root}/short.bin`, shortReads: true });
    const data = testBytes(MiB + 5, 12);
    await put(p, "short.bin", data);
    const mark2 = lastSeq(await log("main", t.tag));
    expectSameBytes(await collect(await p.read("short.bin")), data);
    expectSameBytes(await collect(await p.read("short.bin", { start: 5, end: 300_005 })), data.subarray(5, 300_005));
    const reads = requests(await log("main", t.tag, mark2)).filter((e) => e.op === "READ");
    expect(reads.some((e) => (e.offset ?? 0) % SFTP_IO_BYTES !== 0 && (e.offset ?? 0) % SFTP_IO_BYTES !== 5)).toBe(true);
  });

  it("a range [3 MiB + 5, 5 MiB + 9) of an 8 MiB file is exact", LONG, async () => {
    const root = await freshRoot("main", "range");
    const p = sftp("main", root);
    const data = testBytes(8 * MiB, 13);
    await put(p, "eight.bin", data);
    const got = await collect(await p.read("eight.bin", { start: 3 * MiB + 5, end: 5 * MiB + 9 }));
    expectSameBytes(got, data.subarray(3 * MiB + 5, 5 * MiB + 9));
    // A range past the end of the file is an error of the stream, not short data.
    const reader = (await p.read("eight.bin", { start: 8 * MiB - 10, end: 8 * MiB + 10 })).getReader();
    let err: unknown;
    try {
      for (;;) if ((await reader.read()).done) break;
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Transient);
    expect((err as Error).message).toBe("sftp read failed: file ended before the requested range");
    thrown.push(err as ProviderError);
  });

  it("write of 5 MiB + 3 arrives intact when the server acknowledges writes in reverse order", LONG, async () => {
    const root = await freshRoot("main", "reverse");
    // 161 WRITEs of 32 KiB (the last one 3 bytes): batches of 7 divide them exactly.
    await post("main", "__options", { pathPrefix: root, reverseWriteAcks: { batch: 7 } });
    const p = sftp("main", root);
    const data = testBytes(5 * MiB + 3, 14);
    await put(p, "rev.bin", data);
    const f = fileAt(await dump("main", root), `${root}/rev.bin`);
    expect(f?.size).toBe(data.length);
    expect(f?.sha256).toBe(await sha256Hex(data));
  });

  it("a source longer or shorter than the declared size is Fatal(SIZE_CHANGED) and leaves no file", LONG, async () => {
    const root = await freshRoot("main", "sizechanged");
    const p = sftp("main", root);
    for (const [name, bytes, declared] of [
      ["long.bin", 100, 50],
      ["long.bin", 300 * 1024, 200 * 1024], // some WRITEs were sent before the excess showed
      ["short.bin", 50, 100],
      ["short.bin", 200 * 1024, 300 * 1024],
    ] as const) {
      const err = await rejection(p.write(name, streamOf(testBytes(bytes, 15)), declared));
      expect(err).toBeInstanceOf(Fatal);
      expect(err.message).toBe(SIZE_CHANGED);
      expect((await dump("main", root)).files).toEqual([]);
    }
  });

  it("a connection dropped mid-write is Transient, and the next operation reconnects", LONG, async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "dropwrite");
    const p = sftp("main", root, { target: t });
    await post("main", "__fault", { pathPrefix: `${root}/drop.bin`, op: "WRITE", status: "drop", afterBytes: 256 * 1024, tag: t.tag });
    const err = await rejection(put(p, "drop.bin", testBytes(MiB, 16)));
    expect(err).toBeInstanceOf(Transient);
    await put(p, "after.bin", testBytes(10, 17));
    expect((await p.stat("after.bin"))?.size).toBe(10);
    expect(ops(await log("main", t.tag)).filter((op) => op === "connect")).toHaveLength(2);
  });

  it("list: a link to a file is a file with the target's size; a link to a folder, a broken link and a socket are unsupported 'link'", async () => {
    const root = await freshRoot("main", "links");
    const T = 1_700_000_456;
    await post("main", "__seed", {
      files: [{ path: `${root}/f.bin`, size: 10, seed: 2, mtime: T }],
      dirs: [`${root}/d`],
      links: [
        { path: `${root}/lf`, target: `${root}/f.bin` },
        { path: `${root}/ld`, target: `${root}/d` },
        { path: `${root}/lb`, target: `${root}/gone` },
      ],
      special: [`${root}/sock`],
    });
    const p = sftp("main", root);
    const page = await p.list("");
    const entries = [...page.entries].sort((a, b) => a.path.localeCompare(b.path));
    expect(entries).toEqual([
      { path: "d", size: 0, mtime: null, isDir: true, validator: null },
      { path: "f.bin", size: 10, mtime: T * 1000, isDir: false, validator: null },
      { path: "lf", size: 10, mtime: T * 1000, isDir: false, validator: null },
    ]);
    const unsupported = [...(page.unsupported ?? [])].sort((a, b) => a.path.localeCompare(b.path));
    expect(unsupported).toEqual([
      { path: "lb", isDir: false, reason: "link" },
      { path: "ld", isDir: true, reason: "link" },
      { path: "sock", isDir: false, reason: "link" },
    ]);
    // A link to a file reads as that file.
    expect((await collect(await p.read("lf"))).length).toBe(10);
  });

  it("list of 250 names returns them all in one page; '.' and '..' never appear", async () => {
    const root = await freshRoot("plain", "many");
    const names = Array.from({ length: 250 }, (_, i) => `n${String(i).padStart(3, "0")}`);
    await post("plain", "__seed", { files: names.map((n, i) => ({ path: `${root}/sub/${n}`, size: 1, seed: i + 1 })) });
    const p = sftp("plain", root);
    const page = await p.list("sub");
    expect(page.cursor).toBeUndefined();
    expect(page.unsupported).toBeUndefined();
    const paths = page.entries.map((e) => e.path);
    expect(paths).toHaveLength(250);
    expect([...paths].sort()).toEqual(names.map((n) => `sub/${n}`));
    expect(paths.some((x) => x.endsWith("/.") || x.endsWith("/.."))).toBe(false);
  });

  it("lists several folders at once on its one connection: the same pages as one at a time (scan-parallel, R4)", async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "parlist");
    const T = 1_700_000_789;
    const dirs = Array.from({ length: 8 }, (_, i) => `f${i}`);
    await post("main", "__seed", {
      files: dirs.flatMap((d, i) => [
        { path: `${root}/${d}/a.bin`, size: i + 1, seed: i + 1, mtime: T },
        { path: `${root}/${d}/b.bin`, size: i + 2, seed: i + 11, mtime: T },
      ]),
      // f6 also holds a folder; f2 a link to a file (one STAT, pipelined beside the other lists).
      dirs: [`${root}/f6/sub`],
      links: [{ path: `${root}/f2/lf`, target: `${root}/f2/a.bin` }],
    });
    const p = sftp("main", root, { target: t });
    const together = await Promise.all(dirs.map((d) => p.list(d)));

    const entries = await log("main", t.tag);
    expect(ops(entries).filter((op) => op === "connect")).toHaveLength(1);
    const sent = requests(entries);
    expect(sent.filter((e) => e.op === "OPENDIR").map((e) => e.path).sort()).toEqual(dirs.map((d) => `${root}/${d}`));
    // Folder handles open at the same time, in the order the server saw the requests.
    let open = 0;
    let peak = 0;
    for (const e of [...sent].sort((a, b) => a.seq - b.seq)) {
      if (e.op === "OPENDIR") peak = Math.max(peak, ++open);
      else if (e.op === "CLOSE") open--;
    }
    expect(peak).toBeGreaterThan(1);
    expect((await stats("main", t.tag)).openHandles).toBe(0);

    const alone: ListPage[] = [];
    for (const d of dirs) alone.push(await sftp("main", root).list(d));
    expect(alone.map((page) => page.entries.length)).toEqual([2, 2, 3, 2, 2, 2, 3, 2]);
    const link = { path: "f2/lf", size: 3, mtime: T * 1000, isDir: false, validator: null };
    expect(alone[2]!.entries.find((e) => e.path === "f2/lf")).toEqual(link);
    expect(alone[6]!.entries.find((e) => e.path === "f6/sub")?.isDir).toBe(true);
    expect(together).toEqual(alone);
  });

  for (const server of ["main", "plain"] as const) {
    it(`${server}: writes smallWrites (4) small files at once on one connection: the same bytes as one at a time, each folder's MKDIR once (plan 2026-11-23, Task 1)`, LONG, async () => {
      const t = await listener(server);
      const root = await freshRoot(server, "lane");
      const p = sftp(server, root, { target: t });
      expect(p.capabilities.smallWrites).toBe(4);
      await smallFilesAtOnce(p, sftp(server, root), p.capabilities.smallWrites);
      const entries = await log(server, t.tag);
      expect(ops(entries).filter((op) => op === "connect")).toHaveLength(1);
      // All four start in `lane`, two in `lane/old` and two in `lane/new`'s tree, at once: each
      // level's MKDIR is sent once (overlapping mkdirs share it).
      expect(requests(entries).filter((e) => e.op === "MKDIR").map((e) => e.path).sort()).toEqual([
        `${root}/lane`,
        `${root}/lane/new`,
        `${root}/lane/new/deeper`,
        `${root}/lane/old`,
      ]);
      expect(tempFiles(await dump(server, root))).toEqual([]);
    });

    it(`${server}: reads smallReads (6) small files at once on one connection, all six open together: each the bytes written (plan 2026-11-23, Task 1; speed plan 2026-12-18, Task 5)`, LONG, async () => {
      const t = await listener(server);
      const root = await freshRoot(server, "reads");
      const p = sftp(server, root, { target: t });
      expect(p.capabilities.smallReads).toBe(6);
      // Written through the shared port, so this listener's connection holds only the reads' handles.
      await smallReadsAtOnce(p, sftp(server, root), p.capabilities.smallReads);
      expect(ops(await log(server, t.tag)).filter((op) => op === "connect")).toHaveLength(1);
      // The overlap is proven, not assumed: six read handles were open at once on the one connection.
      expect((await stats(server, t.tag)).peakHandles).toBe(6);
      await waitFor(() => stats(server, t.tag), (s) => s.openHandles === 0, "the read handles to close");
    });
  }

  it("an entry listed without mode bits is stat'd once and comes out as the file or folder it is", async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "nomode");
    await post("main", "__seed", {
      files: [
        { path: `${root}/nm.bin`, size: 5, seed: 3 },
        { path: `${root}/ok.bin`, size: 6, seed: 4 },
      ],
      dirs: [`${root}/nmd`],
      noMode: [`${root}/nm.bin`, `${root}/nmd`],
    });
    const p = sftp("main", root, { target: t });
    const page = await p.list("");
    expect([...page.entries].map((e) => [e.path, e.isDir, e.size]).sort()).toEqual([
      ["nm.bin", false, 5],
      ["nmd", true, 0],
      ["ok.bin", false, 6],
    ]);
    const statted = requests(await log("main", t.tag)).filter((e) => e.op === "STAT");
    expect(statted.map((e) => e.path).sort()).toEqual([`${root}/nm.bin`, `${root}/nmd`]);
  });

  it("a listing over the cap is Fatal 'sftp list response is too large' and closes its handle", async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "cap");
    await post("main", "__seed", { files: Array.from({ length: 50 }, (_, i) => ({ path: `${root}/file-${i}`, size: 1, seed: i + 1 })) });
    const p = sftp("main", root, { target: t, deps: { maxListingBytes: 1000 } });
    const err = await rejection(p.list(""));
    expect(err).toBeInstanceOf(Fatal);
    expect(err.message).toBe("sftp list response is too large");
    expect((await stats("main", t.tag)).openHandles).toBe(0);
    expect(ops(requests(await log("main", t.tag)))).toContain("CLOSE");
  });

  it("list of a missing folder is NotFound; stat of a socket is null", async () => {
    const root = await freshRoot("main", "missing");
    await post("main", "__seed", { special: [`${root}/sock`] });
    const p = sftp("main", root);
    expect(await rejection(p.list("nothing"))).toBeInstanceOf(NotFound);
    expect(await p.stat("sock")).toBeNull();
    expect(await p.stat("nothing.bin")).toBeNull();
  });

  // ----------------------------------------------------------------------------------- move

  /** old.bin and new.bin, with different bytes, in a fresh root on `server`; their dump hashes. */
  async function twoFiles(server: FakeSftpServerName, name: string) {
    const root = await freshRoot(server, name);
    await post(server, "__seed", {
      files: [
        { path: `${root}/old.bin`, size: 3000, seed: 21 },
        { path: `${root}/new.bin`, size: 4000, seed: 22 },
      ],
    });
    const d = await dump(server, root);
    return { root, oldSha: fileAt(d, `${root}/old.bin`)!.sha256, newSha: fileAt(d, `${root}/new.bin`)!.sha256 };
  }

  it("move without posix-rename onto a missing target is one RENAME", async () => {
    const t = await listener("plain");
    const { root, newSha } = await twoFiles("plain", "mvfree");
    const p = sftp("plain", root, { target: t });
    await p.stat("new.bin"); // connected
    const mark = lastSeq(await log("plain", t.tag));
    await p.move("new.bin", "free.bin");
    const sent = requests(await log("plain", t.tag, mark));
    expect(sent.map((e) => [e.op, e.path, e.to])).toEqual([["RENAME", `${root}/new.bin`, `${root}/free.bin`]]);
    expect(fileAt(await dump("plain", root), `${root}/free.bin`)?.sha256).toBe(newSha);
  });

  it("move without posix-rename replaces a file by rename-aside: the log is RENAME(fail), STAT, STAT, RENAME to→aside, RENAME from→to, REMOVE aside — and never REMOVE of the target", async () => {
    const t = await listener("plain");
    const { root, newSha } = await twoFiles("plain", "mvaside");
    const p = sftp("plain", root, { target: t });
    await p.stat("new.bin");
    const mark = lastSeq(await log("plain", t.tag));
    await p.move("new.bin", "old.bin");
    const sent = requests(await log("plain", t.tag, mark));
    const from = `${root}/new.bin`;
    const to = `${root}/old.bin`;
    expect(ops(sent)).toEqual(["RENAME", "STAT", "STAT", "RENAME", "RENAME", "REMOVE"]);
    const aside = sent[3]!.to!;
    expect([sent[0]!.path, sent[0]!.to]).toEqual([from, to]);
    expect(sent[1]!.path).toBe(from);
    expect(sent[2]!.path).toBe(to);
    expect([sent[3]!.path, sent[3]!.to]).toEqual([to, aside]);
    expect([sent[4]!.path, sent[4]!.to]).toEqual([from, to]);
    expect(sent[5]!.path).toBe(aside);
    expect(sent.some((e) => e.op === "REMOVE" && e.path === to)).toBe(false);
    const d = await dump("plain", root);
    expect(d.files.map((f) => f.path)).toEqual([to]);
    expect(fileAt(d, to)?.sha256).toBe(newSha);
  });

  it("the aside name is a temp-form name in the target's folder (isTempName)", async () => {
    const t = await listener("plain");
    const root = await freshRoot("plain", "mvname");
    await post("plain", "__seed", {
      files: [
        { path: `${root}/sub/old.bin`, size: 10, seed: 23 },
        { path: `${root}/new.bin`, size: 20, seed: 24 },
      ],
    });
    const p = sftp("plain", root, { target: t });
    await p.move("new.bin", "sub/old.bin");
    const rename = requests(await log("plain", t.tag)).find((e) => e.op === "RENAME" && e.path === `${root}/sub/old.bin`);
    const aside = rename!.to!;
    expect(aside.slice(0, aside.lastIndexOf("/"))).toBe(`${root}/sub`);
    expect(isTempName(basename(aside))).toBe(true);
    const hash = (await sha256Hex(new TextEncoder().encode("sub/old.bin"))).slice(0, 16);
    expect(basename(aside).endsWith(`-${hash}`)).toBe(true);
  });

  it("drop fault between the two renames (ruling I-1): the old file is put back at the target over a new connection and no aside is left; the engine's retry then replaces it", LONG, async () => {
    const t = await listener("plain");
    const { root, oldSha, newSha } = await twoFiles("plain", "mvdrop");
    // The first RENAME of new.bin answers FAILURE (as the server would: the target exists); the
    // second one (after old.bin went aside) loses the connection.
    await post("plain", "__fault", { pathPrefix: `${root}/new.bin`, op: "RENAME", status: "FAILURE", tag: t.tag });
    await post("plain", "__fault", { pathPrefix: `${root}/new.bin`, op: "RENAME", status: "drop", tag: t.tag });
    const p = sftp("plain", root, { target: t });
    const err = await rejection(p.move("new.bin", "old.bin"));
    expect(err).toBeInstanceOf(Transient);

    const to = `${root}/old.bin`;
    let d = await dump("plain", root);
    expect(d.files.filter((f) => isTempName(basename(f.path)))).toEqual([]);
    expect(fileAt(d, to)?.sha256).toBe(oldSha);
    expect(fileAt(d, `${root}/new.bin`)?.sha256).toBe(newSha);
    const entries = await log("plain", t.tag);
    expect(ops(entries).filter((op) => op === "connect")).toHaveLength(2);
    // The put-back is a plain RENAME of the aside onto the target, on the second connection.
    const renames = requests(entries).filter((e) => e.op === "RENAME");
    const aside = renames[1]!.to!;
    expect(renames.map((e) => [e.path, e.to])).toEqual([
      [`${root}/new.bin`, to],
      [to, aside],
      [`${root}/new.bin`, to],
      [aside, to],
    ]);
    expect(renames[3]!.conn).not.toBe(renames[2]!.conn);

    // The engine's retry: the whole sequence again, uninterrupted this time.
    await p.move("new.bin", "old.bin");
    d = await dump("plain", root);
    expect(d.files.map((f) => [f.path, f.sha256])).toEqual([[to, newSha]]);
  });

  it("the second rename answering FAILURE puts the old file back at the target and rethrows", async () => {
    const t = await listener("plain");
    const { root, oldSha, newSha } = await twoFiles("plain", "mvback");
    await post("plain", "__fault", { pathPrefix: `${root}/new.bin`, op: "RENAME", status: "FAILURE", times: 2, tag: t.tag });
    const p = sftp("plain", root, { target: t });
    const err = await rejection(p.move("new.bin", "old.bin"));
    expect(err).toBeInstanceOf(Fatal);
    const sent = requests(await log("plain", t.tag));
    expect(ops(sent)).toEqual(["RENAME", "STAT", "STAT", "RENAME", "RENAME", "RENAME"]);
    expect([sent[5]!.path, sent[5]!.to]).toEqual([sent[3]!.to, `${root}/old.bin`]);
    const d = await dump("plain", root);
    expect(d.files.map((f) => [f.path, f.sha256])).toEqual([
      [`${root}/new.bin`, newSha],
      [`${root}/old.bin`, oldSha],
    ]);
  });

  it("a connection lost at the first rename (target → aside): if it landed, the target is renamed back from the aside over a new connection; if it did not, the put-back finds nothing and the target is untouched", LONG, async () => {
    const t = await listener("plain");
    const { root, oldSha, newSha } = await twoFiles("plain", "mvfirst");
    const from = `${root}/new.bin`;
    const to = `${root}/old.bin`;
    const both = [
      [from, newSha],
      [to, oldSha],
    ];

    // Landed, answer lost: the fake never serves a dropped request, so the test moves the old
    // file aside itself while the adapter waits to reconnect.
    await post("plain", "__fault", { pathPrefix: from, op: "RENAME", status: "FAILURE", tag: t.tag });
    await post("plain", "__fault", { pathPrefix: to, op: "RENAME", status: "drop", tag: t.tag });
    const gated = gatedDial(2);
    const p = sftp("plain", root, { target: t, deps: { dial: gated.dial } });
    const moving = rejection(p.move("new.bin", "old.bin"));
    await gated.reached;
    const aside = requests(await log("plain", t.tag)).find((e) => e.op === "RENAME" && e.path === to)!.to!;
    await post("plain", "__reset", { pathPrefix: to });
    await post("plain", "__seed", { files: [{ path: aside, size: 3000, seed: 21 }] }); // old.bin's bytes
    expect(fileAt(await dump("plain", root), aside)?.sha256).toBe(oldSha);
    gated.open();
    expect(await moving).toBeInstanceOf(Transient);
    expect((await dump("plain", root)).files.map((f) => [f.path, f.sha256])).toEqual(both);
    let renames = requests(await log("plain", t.tag)).filter((e) => e.op === "RENAME");
    expect(renames.map((e) => [e.path, e.to])).toEqual([
      [from, to],
      [to, aside],
      [aside, to],
    ]);
    expect(renames[2]!.conn).not.toBe(renames[1]!.conn);

    // Not landed: the put-back answers NoSuchFile, which is fine.
    const mark = lastSeq(await log("plain", t.tag));
    await post("plain", "__fault", { pathPrefix: from, op: "RENAME", status: "FAILURE", tag: t.tag });
    await post("plain", "__fault", { pathPrefix: to, op: "RENAME", status: "drop", tag: t.tag });
    expect(await rejection(sftp("plain", root, { target: t }).move("new.bin", "old.bin"))).toBeInstanceOf(Transient);
    expect((await dump("plain", root)).files.map((f) => [f.path, f.sha256])).toEqual(both);
    renames = requests(await log("plain", t.tag, mark)).filter((e) => e.op === "RENAME");
    expect(renames).toHaveLength(3);
    expect([renames[2]!.path, renames[2]!.to]).toEqual([renames[1]!.to, to]);
  });

  it("the second rename landed but its answer was lost: the put-back is refused (the new file is at the target) and the old copy under the aside name is removed", LONG, async () => {
    const t = await listener("plain");
    const { root, newSha } = await twoFiles("plain", "mvlanded");
    const from = `${root}/new.bin`;
    const to = `${root}/old.bin`;
    await post("plain", "__fault", { pathPrefix: from, op: "RENAME", status: "FAILURE", tag: t.tag });
    await post("plain", "__fault", { pathPrefix: from, op: "RENAME", status: "drop", tag: t.tag });
    const gated = gatedDial(2);
    const p = sftp("plain", root, { target: t, deps: { dial: gated.dial } });
    const moving = rejection(p.move("new.bin", "old.bin"));
    await gated.reached;
    // The old file really went aside; make it as if the dropped RENAME(from → to) had landed.
    await post("plain", "__reset", { pathPrefix: from });
    await post("plain", "__seed", { files: [{ path: to, size: 4000, seed: 22 }] }); // new.bin's bytes
    gated.open();
    expect(await moving).toBeInstanceOf(Transient);
    expect((await dump("plain", root)).files.map((f) => [f.path, f.sha256])).toEqual([[to, newSha]]);
    const sent = requests(await log("plain", t.tag));
    const aside = sent.find((e) => e.op === "RENAME" && e.path === to)!.to!;
    // The put-back is refused; the source is gone and the target has the source's size: removed.
    expect(sent.slice(-4).map((e) => [e.op, e.path])).toEqual([
      ["RENAME", aside],
      ["STAT", from],
      ["STAT", to],
      ["REMOVE", aside],
    ]);
  });

  it("an ANSWERED second-rename failure with a foreign file at the target keeps the aside: nothing is removed, the old, new and foreign files all stay", LONG, async () => {
    const t = await listener("plain");
    const { root, oldSha, newSha } = await twoFiles("plain", "mvforeign");
    const from = `${root}/new.bin`;
    const to = `${root}/old.bin`;
    // A gate on the server's answers: each is handed to the adapter only once the test has looked
    // at the fake's log. When the log shows the target renamed aside, the test puts a foreign
    // file at the target BEFORE that rename's answer reaches the adapter, so RENAME(from → to)
    // is sent only after the foreign file is there (deterministic, no timing); the server then
    // refuses it (FAILURE, answered: it did not land) and refuses the put-back.
    const gate: { beforeDown?: () => Promise<void> } = {};
    const p = sftp("plain", root, { target: t, deps: { dial: pacedDial(gate) } });
    await p.stat("new.bin"); // connected, no gate yet
    const found: { aside?: string } = {};
    gate.beforeDown = async () => {
      if (found.aside !== undefined) return;
      const renamed = requests(await log("plain", t.tag)).find((e) => e.op === "RENAME" && e.path === to);
      if (renamed === undefined) return;
      found.aside = renamed.to!;
      await post("plain", "__seed", { files: [{ path: to, size: 777, seed: 59 }] });
    };
    const err = await rejection(p.move("new.bin", "old.bin"));
    expect(found.aside).toBeDefined();
    const aside = found.aside!;
    const foreignSha = fileAt(await dump("plain", root), to)!.sha256;
    expect(err).toBeInstanceOf(Fatal);
    const d = await dump("plain", root);
    expect(fileAt(d, from)?.sha256).toBe(newSha);
    expect(fileAt(d, to)?.sha256).toBe(foreignSha);
    expect(fileAt(d, aside)?.sha256).toBe(oldSha); // the only copy of the old file: kept
    const sent = requests(await log("plain", t.tag));
    expect(sent.slice(-2).map((e) => [e.op, e.path, e.to])).toEqual([
      ["RENAME", from, to],
      ["RENAME", aside, to],
    ]);
    expect(sent.some((e) => e.op === "REMOVE")).toBe(false);
  });

  it("the first RENAME answering PERMISSION_DENIED or NO_SUCH_FILE tries nothing else", async () => {
    const t = await listener("plain");
    const { root, oldSha, newSha } = await twoFiles("plain", "mvdenied");
    const p = sftp("plain", root, { target: t });
    await p.stat("new.bin");
    for (const [status, type] of [
      ["PERMISSION_DENIED", Fatal],
      ["NO_SUCH_FILE", NotFound],
    ] as const) {
      await post("plain", "__fault", { pathPrefix: `${root}/new.bin`, op: "RENAME", status, tag: t.tag });
      const mark = lastSeq(await log("plain", t.tag));
      const err = await rejection(p.move("new.bin", "old.bin"));
      expect(err).toBeInstanceOf(type);
      expect(ops(requests(await log("plain", t.tag, mark)))).toEqual(["RENAME"]);
    }
    const d = await dump("plain", root);
    expect(d.files.map((f) => [f.path, f.sha256])).toEqual([
      [`${root}/new.bin`, newSha],
      [`${root}/old.bin`, oldSha],
    ]);
  });

  it("FAILURE with the source missing is NotFound and the target is untouched; a folder at the target is Fatal and untouched", async () => {
    const t = await listener("plain");
    const { root, oldSha, newSha } = await twoFiles("plain", "mvchecks");
    await post("plain", "__seed", { dirs: [`${root}/dirt`] });
    await post("plain", "__fault", { pathPrefix: `${root}/missing.bin`, op: "RENAME", status: "FAILURE", tag: t.tag });
    const p = sftp("plain", root, { target: t });
    expect(await rejection(p.move("missing.bin", "old.bin"))).toBeInstanceOf(NotFound);
    const folder = await rejection(p.move("new.bin", "dirt"));
    expect(folder).toBeInstanceOf(Fatal);
    expect(folder.message).toBe("sftp move failed: the target is a folder");
    const d = await dump("plain", root);
    expect(d.dirs).toContain(`${root}/dirt`);
    expect(d.files.map((f) => [f.path, f.sha256])).toEqual([
      [`${root}/new.bin`, newSha],
      [`${root}/old.bin`, oldSha],
    ]);
  });

  it("move with posix-rename sends one EXTENDED request and no REMOVE", async () => {
    const t = await listener("main");
    const { root, newSha } = await twoFiles("main", "mvposix");
    const p = sftp("main", root, { target: t });
    await p.stat("new.bin");
    const mark = lastSeq(await log("main", t.tag));
    await p.move("new.bin", "old.bin");
    const sent = requests(await log("main", t.tag, mark));
    expect(sent.map((e) => [e.op, e.path, e.to])).toEqual([["posix-rename@openssh.com", `${root}/new.bin`, `${root}/old.bin`]]);
    const d = await dump("main", root);
    expect(d.files.map((f) => [f.path, f.sha256])).toEqual([[`${root}/old.bin`, newSha]]);
    // A missing source is NotFound there too.
    expect(await rejection(p.move("missing.bin", "old.bin"))).toBeInstanceOf(NotFound);
  });

  // ----------------------------------------------------------------------------------- the rest

  it("delete of a missing file succeeds; delete of a folder is Fatal and removes nothing", async () => {
    const root = await freshRoot("main", "delete");
    await post("main", "__seed", { dirs: [`${root}/d`], files: [{ path: `${root}/f.bin`, size: 3, seed: 5 }] });
    const p = sftp("main", root);
    await p.delete("nothing.bin");
    expect(await rejection(p.delete("d"))).toBeInstanceOf(Fatal);
    await p.delete("f.bin");
    const d = await dump("main", root);
    expect(d.dirs).toContain(`${root}/d`);
    expect(d.files).toEqual([]);
  });

  it("copy() is Fatal without sending a request", async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "copy");
    const p = sftp("main", root, { target: t });
    const err = await rejection(p.copy("a.bin", "b.bin"));
    expect(err).toBeInstanceOf(Fatal);
    expect(err.message).toBe("sftp copy is not supported");
    expect(await log("main", t.tag)).toEqual([]); // not even a connection
  });

  it("mkdirs sends no MKDIR for a folder it already made", async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "mkdirs");
    await post("main", "__seed", { files: [{ path: `${root}/f`, size: 1, seed: 6 }] });
    const p = sftp("main", root, { target: t });
    await p.mkdirs("a/b");
    await p.mkdirs("a/b");
    await p.mkdirs("a");
    expect(requests(await log("main", t.tag)).filter((e) => e.op === "MKDIR").map((e) => e.path)).toEqual([`${root}/a`, `${root}/a/b`]);
    // Another instance finds them there (MKDIR fails, STAT shows a folder).
    await sftp("main", root).mkdirs("a/b");
    // A file in the way is Fatal.
    expect(await rejection(p.mkdirs("f/g"))).toBeInstanceOf(Fatal);
    expect((await dump("main", root)).dirs).toEqual([root, `${root}/a`, `${root}/a/b`]);
  });

  it("root: '' uses the login folder, a relative root resolves under it, an absolute root is used as is", async () => {
    const loginFile = `t6-${RUN}-login.txt`;
    roots.push({ server: "main", root: `${HOME}/${loginFile}` });
    await put(sftp("main", ""), loginFile, testBytes(3, 7));
    expect(fileAt(await dump("main", `${HOME}/${loginFile}`), `${HOME}/${loginFile}`)?.size).toBe(3);

    const rel = `t6-${RUN}-rel`;
    roots.push({ server: "main", root: `${HOME}/${rel}` });
    await post("main", "__seed", { dirs: [`${HOME}/${rel}`] });
    const relative = sftp("main", rel);
    await put(relative, "a.txt", testBytes(4, 8));
    expect(fileAt(await dump("main", `${HOME}/${rel}`), `${HOME}/${rel}/a.txt`)?.size).toBe(4);
    expect((await relative.list("")).entries.map((e) => e.path)).toEqual(["a.txt"]);
    expect(await relative.testConnection()).toEqual({ ok: true });

    const abs = await freshRoot("main", "abs");
    await put(sftp("main", abs), "b.txt", testBytes(5, 9));
    expect(fileAt(await dump("main", abs), `${abs}/b.txt`)?.size).toBe(5);
  });

  it("capabilities: atomicMove and multipartUpload true, caseSensitiveNames and backslashInNames false, maxPathBytes shrinks by the root", () => {
    const caps = (root: string) =>
      createSftpProvider({
        host: "127.0.0.1",
        port: 22,
        username: PASSWORD_USER,
        auth: "password",
        password: PASSWORD,
        privateKey: "",
        passphrase: "",
        hostKeySha256: WRONG_PIN,
        root,
      }).capabilities; // no connection: capabilities are static
    expect(caps("")).toEqual({
      rangeRead: true,
      multipartUpload: true,
      fixedPartSize: true,
      minPartSize: 1,
      maxParts: 10_000,
      maxSingleUpload: SFTP_MAX_UPLOAD,
      maxRequestBody: Number.MAX_SAFE_INTEGER,
      maxNameBytes: 255,
      maxPathBytes: 4096,
      atomicMove: true,
      backslashInNames: false,
      caseSensitiveNames: false,
      uploadCarryBytes: 0,
      secretSession: false,
      restrictedNames: false,
      scanConcurrency: 4,
      smallReads: 6,
      smallWrites: 4,
      // F2: a server on Windows drops dots and spaces at the end of a name.
      trailingDotsSpacesMayFold: true,
    });
    expect(SFTP_CASE_SENSITIVE_NAMES).toBe(false);
    expect(SFTP_MAX_UPLOAD).toBe(2 * 1024 * 1024 * 1024);
    expect(caps("/data/backups").maxPathBytes).toBe(4096 - 14);
    expect(caps("dé").maxPathBytes).toBe(4096 - 4); // UTF-8 bytes, plus the "/"
    expect(caps("/").maxPathBytes).toBe(4096 - 1); // "/" + rel, never "//" + rel
  });

  it("testConnection: ok; a missing folder; a wrong pin names the presented fingerprint; a wrong password; plain answers ok with the note", LONG, async () => {
    const root = await freshRoot("main", "test");
    await post("main", "__seed", { files: [{ path: `${root}/file`, size: 1, seed: 7 }] });
    expect(await sftp("main", root).testConnection()).toEqual({ ok: true });
    const plainRoot = await freshRoot("plain", "test");
    expect(await sftp("plain", plainRoot).testConnection()).toEqual({ ok: true, note: NOTE });

    expect(await sftp("main", `${root}/nowhere`).testConnection()).toEqual({
      ok: false,
      detail: "the folder was not found — check the folder",
    });
    expect(await sftp("main", `${root}/file`).testConnection()).toEqual({ ok: false, detail: "the folder setting names a file" });

    const fingerprint = env.TEST_SFTP.servers.main.hostKeySha256;
    expect(await sftp("main", root, { config: { hostKeySha256: WRONG_PIN } }).testConnection()).toEqual({
      ok: false,
      detail:
        `the server's host key is not the one saved with this remote (it now presents ${fingerprint}) — ` +
        "if you changed the server, edit the remote and confirm the new key; otherwise the connection may be intercepted",
    });
    expect(await sftp("main", root, { config: { password: "wrong-password" } }).testConnection()).toEqual({
      ok: false,
      detail: "the server rejected the user name, password or key",
    });

    // A port nobody listens on any more.
    const gone = await listener("main");
    await post("main", "__unlisten", { tag: gone.tag });
    expect(await sftp("main", root, { target: gone }).testConnection()).toEqual({
      ok: false,
      detail: "the server could not be reached — Workers cannot connect to private, local or Cloudflare-proxied addresses",
    });
  });

  it("all operations of one provider share one connection, and close() releases it", async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "shared");
    const p = sftp("main", root, { target: t });
    expect((await stats("main", t.tag)).openConnections).toBe(0);
    await Promise.all([
      p.mkdirs("x/y"),
      p.stat("nothing.bin"),
      p.list(""),
      put(p, "w.bin", testBytes(100_000, 10)),
      p.testConnection(),
    ]);
    expectSameBytes(await collect(await p.read("w.bin")), testBytes(100_000, 10));
    expect((await stats("main", t.tag)).openConnections).toBe(1);
    await p.close!();
    await p.close!(); // twice is fine
    await waitFor(() => stats("main", t.tag), (s) => s.openConnections === 0, "the connection to close");
    expect(ops(await log("main", t.tag)).filter((op) => op === "connect")).toHaveLength(1);
  });

  it("after a wrong pin, ten more operations on the same provider throw HostKeyMismatch and the fake's log shows exactly one connect and no login", async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "pin");
    const p = sftp("main", root, { target: t, config: { hostKeySha256: WRONG_PIN } });
    const first = await rejection(p.stat("a.bin"));
    expect(isConnectFatal(first)).toBe(true);
    expect(first.code).toBe("HostKeyMismatch");
    expect(presentedHostKey(first)).toBe(env.TEST_SFTP.servers.main.hostKeySha256);
    const more: Array<() => Promise<unknown>> = [
      () => p.stat("a.bin"),
      () => p.list(""),
      () => p.read("a.bin"),
      () => p.write("w.bin", streamOf(testBytes(1)), 1),
      () => p.mkdirs("m"),
      () => p.delete("a.bin"),
      () => p.move("a.bin", "b.bin"),
      () => p.stat("b.bin"),
      () => p.list("m"),
      () => p.read("b.bin", { start: 0, end: 1 }),
    ];
    for (const op of more) expect(await rejection(op())).toBe(first);
    expect((await p.testConnection()).ok).toBe(false);
    await p.close!();
    expect(await rejection(p.stat("a.bin"))).toBe(first); // also after close()
    const entries = await waitFor(() => log("main", t.tag), (l) => ops(l).includes("close"), "the refused connection to close");
    expect(ops(entries).filter((op) => op === "connect")).toHaveLength(1);
    expect(ops(entries).filter((op) => op.startsWith("auth:"))).toEqual([]);
  });

  it("after a wrong password, ten more operations throw AuthFailed and the log shows exactly one connect and one login attempt", async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "password");
    const p = sftp("main", root, { target: t, config: { password: "wrong-password" } });
    const first = await rejection(p.list(""));
    expect(first).toBeInstanceOf(AuthExpired);
    expect(isConnectFatal(first)).toBe(true);
    expect(first.code).toBe("AuthFailed");
    for (let i = 0; i < 10; i++) {
      expect(await rejection(i % 2 === 0 ? p.stat(`f${i}`) : p.mkdirs(`d${i}`))).toBe(first);
    }
    await p.close!();
    const entries = await waitFor(() => log("main", t.tag), (l) => ops(l).includes("close"), "the refused connection to close");
    expect(ops(entries).filter((op) => op === "connect")).toHaveLength(1);
    expect(ops(entries).filter((op) => op.startsWith("auth:"))).toEqual(["auth:password:fail"]);
  });

  it("a Transient connect failure is not remembered: the next operation dials again", async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "transient");
    // Every attempt of the first operation's connect (withRetry: 4) is dropped.
    await post("main", "__fault", { op: "connect", status: "drop", times: 4, tag: t.tag });
    const p = sftp("main", root, { target: t });
    const err = await rejection(p.stat("a.bin"));
    expect(err).toBeInstanceOf(Transient);
    expect(isConnectFatal(err)).toBe(false);
    expect(await p.stat("a.bin")).toBeNull(); // dials again, and works
    expect(ops(await log("main", t.tag)).filter((op) => op === "connect")).toHaveLength(5);
  });

  // ----------------------------------------------------------------------------------- multipart (Task 7)

  it("beginUpload without a hint is Fatal and sends nothing; with one it creates an empty temp file whose name isTempName accepts", async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "mpbegin");
    const p = sftp("main", root, { target: t });
    const bad = [
      undefined,
      { partSize: 0, totalSize: 10 },
      { partSize: 10, totalSize: 0 },
      { partSize: 1.5, totalSize: 10 },
      { partSize: -1, totalSize: 5 },
      { partSize: 1, totalSize: 10_001 }, // more parts than maxParts
    ];
    for (const hint of bad) {
      const err = await rejection(p.beginUpload("sub/dir/f.bin", hint));
      expect(err).toBeInstanceOf(Fatal);
      expect(err.message).toBe("sftp beginUpload: the part size and total size are required");
    }
    expect(await log("main", t.tag)).toEqual([]); // not even a connection

    const s = await p.beginUpload("sub/dir/f.bin", { partSize: 4, totalSize: 10 });
    expect(s).toMatchObject({ kind: "sftp", path: "sub/dir/f.bin", partSize: 4, totalSize: 10 });
    const tmp = String(s.tmp);
    expect(tmp.startsWith("sub/dir/")).toBe(true);
    expect(isTempName(basename(tmp))).toBe(true);
    const hash = (await sha256Hex(new TextEncoder().encode("sub/dir/f.bin"))).slice(0, 16);
    expect(basename(tmp).endsWith(`-${hash}`)).toBe(true);
    const d = await dump("main", root);
    expect(d.dirs).toEqual([root, `${root}/sub`, `${root}/sub/dir`]);
    expect(d.files.map((f) => [f.path, f.size])).toEqual([[tmpOf(root, s), 0]]);
  });

  it("a beginUpload that loses its connection after the temp file was made removes that name over a new connection; one lost before it was made leaves nothing", async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "mpbeginlost");
    await post("main", "__seed", { dirs: [`${root}/sub`] });
    const p = sftp("main", root, { target: t });
    await p.mkdirs("sub");
    // The CLOSE is lost: the temp file exists, and nothing would ever name it again.
    await post("main", "__fault", { pathPrefix: `${root}/sub`, op: "CLOSE", status: "drop", tag: t.tag });
    expect(await rejection(p.beginUpload("sub/f.bin", { partSize: 10, totalSize: 10 }))).toBeInstanceOf(Transient);
    const sent = requests(await log("main", t.tag));
    const open = sent.find((e) => e.op === "OPEN")!;
    expect(isTempName(basename(open.path!))).toBe(true);
    const removes = sent.filter((e) => e.op === "REMOVE");
    expect(removes.map((e) => e.path)).toEqual([open.path]);
    expect(removes[0]!.conn).not.toBe(open.conn);
    expect((await dump("main", root)).files).toEqual([]);

    // The OPEN is lost before it was served: the REMOVE finds nothing, and nothing is left.
    const mark = lastSeq(await log("main", t.tag));
    await post("main", "__fault", { pathPrefix: `${root}/sub`, op: "OPEN", status: "drop", tag: t.tag });
    expect(await rejection(p.beginUpload("sub/f.bin", { partSize: 10, totalSize: 10 }))).toBeInstanceOf(Transient);
    const again = requests(await log("main", t.tag, mark));
    expect(again.filter((e) => e.op === "REMOVE").map((e) => e.path)).toEqual([again.find((e) => e.op === "OPEN")!.path]);
    expect((await dump("main", root)).files).toEqual([]);
  });

  it("a server that writes whole files only: OP_UNSUPPORTED on the temp file's OPEN is PartsBeginUnsupported, on a part's OPEN or WRITE PartWriteUnsupported; another refusal keeps its code", async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "mpunsupported");
    const p = sftp("main", root, { target: t });
    const partSize = 1000;
    const data = testBytes(2500, 37);
    // The fake matches whole segments: "<root>/" catches the temp file's OPEN, the only OPEN under the fresh root.
    await post("main", "__fault", { pathPrefix: `${root}/`, op: "OPEN", status: "OP_UNSUPPORTED", tag: t.tag });
    const begin = await rejection(p.beginUpload("parts.bin", { partSize, totalSize: data.length }));
    expect(begin).toBeInstanceOf(Fatal);
    expect(begin.code).toBe("PartsBeginUnsupported");
    expect(begin.message).toBe("sftp beginUpload failed: PartsBeginUnsupported");
    expect(tempFiles(await dump("main", root))).toEqual([]);

    const s = await p.beginUpload("parts.bin", { partSize, totalSize: data.length });
    for (const op of ["OPEN", "WRITE"]) {
      await post("main", "__fault", { pathPrefix: tmpOf(root, s), op, status: "OP_UNSUPPORTED", tag: t.tag });
      const err = await rejection(sendPart(p, s, data, partSize, 1));
      expect(err, op).toBeInstanceOf(Fatal);
      expect(err.code, op).toBe("PartWriteUnsupported");
      expect(err.message, op).toBe("sftp uploadPart failed: PartWriteUnsupported");
    }
    await post("main", "__fault", { pathPrefix: tmpOf(root, s), op: "OPEN", status: "PERMISSION_DENIED", tag: t.tag });
    expect((await rejection(sendPart(p, s, data, partSize, 1))).code).toBe("PermissionDenied");
    // The server still takes the parts once it stops refusing.
    const parts = [];
    for (const n of [1, 2, 3]) parts.push(await sendPart(p, s, data, partSize, n));
    await p.finishUpload(s, parts);
    expect(fileAt(await dump("main", root), `${root}/parts.bin`)?.sha256).toBe(await sha256Hex(data));
  });

  it("two beginUploads of one path make two different temp names", async () => {
    const root = await freshRoot("main", "mptwo");
    const p = sftp("main", root);
    const a = await p.beginUpload("f.bin", { partSize: 10, totalSize: 20 });
    const b = await p.beginUpload("f.bin", { partSize: 10, totalSize: 20 });
    expect(a.tmp).not.toBe(b.tmp);
    expect(String(a.tmp).slice(-16)).toBe(String(b.tmp).slice(-16)); // the same path hash
    expect(tempFiles(await dump("main", root)).map((f) => f.path).sort()).toEqual([tmpOf(root, a), tmpOf(root, b)].sort());
  });

  it("three parts of 2 MiB, 2 MiB and 1 MiB + 7 written in the order 3, 1, 2 read back as one file", LONG, async () => {
    const root = await freshRoot("main", "mporder");
    const p = sftp("main", root);
    const partSize = 2 * MiB;
    const data = testBytes(5 * MiB + 7, 31);
    const s = await p.beginUpload("joined.bin", { partSize, totalSize: data.length });
    const receipts: PartReceipt[] = [];
    for (const n of [3, 1, 2]) receipts.push(await sendPart(p, s, data, partSize, n));
    expect(receipts.map((r) => [r.partNumber, r.etag])).toEqual([
      [3, String(MiB + 7)],
      [1, String(2 * MiB)],
      [2, String(2 * MiB)],
    ]);
    await p.finishUpload(s, receipts);
    expectSameBytes(await collect(await p.read("joined.bin")), data);
    expect(tempFiles(await dump("main", root))).toEqual([]);
  });

  it("part n is written at (n − 1) × partSize: the fake's log shows the first WRITE offset of each part", async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "mpoffset");
    const p = sftp("main", root, { target: t });
    const partSize = 100_000;
    const data = testBytes(250_000, 32);
    const s = await p.beginUpload("off.bin", { partSize, totalSize: data.length });
    for (const n of [2, 3, 1]) {
      const mark = lastSeq(await log("main", t.tag));
      await sendPart(p, s, data, partSize, n);
      const writes = requests(await log("main", t.tag, mark)).filter((e) => e.op === "WRITE");
      expect(writes.every((e) => e.path === tmpOf(root, s))).toBe(true);
      expect(writes[0]!.offset).toBe((n - 1) * partSize);
      expect(Math.min(...writes.map((e) => e.offset ?? -1))).toBe((n - 1) * partSize);
      expect(writes.reduce((sum, e) => sum + (e.length ?? 0), 0)).toBe(partOf(data, partSize, n).length);
    }
  });

  it("uploadPart opens without create or truncate: after part 1, part 2 leaves part 1's bytes in place", async () => {
    const root = await freshRoot("main", "mpkeep");
    const p = sftp("main", root);
    const partSize = 50_000;
    const data = testBytes(120_000, 33);
    const s = await p.beginUpload("keep.bin", { partSize, totalSize: data.length });
    await sendPart(p, s, data, partSize, 1);
    await sendPart(p, s, data, partSize, 2);
    const f = fileAt(await dump("main", root), tmpOf(root, s));
    expect(f?.size).toBe(2 * partSize);
    expect(f?.sha256).toBe(await sha256Hex(data.subarray(0, 2 * partSize)));
    // Without create: once the temp file is gone, a part is NotFound and makes no file.
    await post("main", "__reset", { pathPrefix: tmpOf(root, s) });
    expect(await rejection(sendPart(p, s, data, partSize, 3))).toBeInstanceOf(NotFound);
    expect((await dump("main", root)).files).toEqual([]);
  });

  it("a part retried after a dropped connection rewrites the same range; the finished file is exact", LONG, async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "mpretry");
    const p = sftp("main", root, { target: t });
    const partSize = MiB;
    const data = testBytes(3 * MiB - 11, 34);
    const s = await p.beginUpload("retried.bin", { partSize, totalSize: data.length });
    const r1 = await sendPart(p, s, data, partSize, 1);
    await post("main", "__fault", { pathPrefix: tmpOf(root, s), op: "WRITE", status: "drop", afterBytes: 256 * 1024, tag: t.tag });
    expect(await rejection(sendPart(p, s, data, partSize, 2))).toBeInstanceOf(Transient);
    // The engine's retry of the same part, on a new connection; then the last part.
    const r2 = await sendPart(p, s, data, partSize, 2);
    const r3 = await sendPart(p, s, data, partSize, 3);
    await p.finishUpload(s, [r1, r2, r3]);
    const f = fileAt(await dump("main", root), `${root}/retried.bin`);
    expect(f?.size).toBe(data.length);
    expect(f?.sha256).toBe(await sha256Hex(data));
    expect(ops(await log("main", t.tag)).filter((op) => op === "connect")).toHaveLength(2);
  });

  it("finishUpload refuses a temp file of the wrong size, parts with a gap, and receipts that do not sum to totalSize", async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "mprefuse");
    const p = sftp("main", root, { target: t });
    const partSize = 1000;
    const data = testBytes(2500, 35);
    const s = await p.beginUpload("refuse.bin", { partSize, totalSize: data.length });
    const r1 = await sendPart(p, s, data, partSize, 1);
    const r2 = await sendPart(p, s, data, partSize, 2);
    // Receipts that add up, but part 3 was never written: the temp file is 500 bytes short.
    const incomplete = await rejection(p.finishUpload(s, [r1, r2, { partNumber: 3, etag: "500" }]));
    expect(incomplete).toBeInstanceOf(Fatal);
    expect(incomplete.message).toBe("sftp upload is incomplete");
    const r3 = await sendPart(p, s, data, partSize, 3);
    const mark = lastSeq(await log("main", t.tag));
    const wrong: PartReceipt[][] = [
      [],
      [r1, r3], // a gap
      [r2, r3], // no part 1
      [r1, r2], // short of totalSize
      [r1, r1, r2, r3], // a part twice
      [r1, { partNumber: 2, etag: "999" }, r3], // a count that is off
      [r1, { partNumber: 2, etag: "1e3" }, r3], // not a byte count
    ];
    for (const parts of wrong) {
      const err = await rejection(p.finishUpload(s, parts));
      expect(err).toBeInstanceOf(Fatal);
      expect(err.message).toBe("sftp finishUpload: the parts do not add up to the file");
    }
    expect(requests(await log("main", t.tag, mark))).toEqual([]); // refused before any request
    expect(fileAt(await dump("main", root), `${root}/refuse.bin`)).toBeUndefined();
    await p.finishUpload(s, [r3, r1, r2]); // the right receipts, in any order
    expect(fileAt(await dump("main", root), `${root}/refuse.bin`)?.sha256).toBe(await sha256Hex(data));
  });

  it("finishUpload after the temp file is gone is NotFound and does not touch a file at the target", async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "mpgone");
    await post("main", "__seed", { files: [{ path: `${root}/gone.bin`, size: 3000, seed: 41 }] });
    const oldSha = fileAt(await dump("main", root), `${root}/gone.bin`)!.sha256;
    const p = sftp("main", root, { target: t });
    const data = testBytes(100, 36);
    const s = await p.beginUpload("gone.bin", { partSize: 100, totalSize: 100 });
    const r = await sendPart(p, s, data, 100, 1);
    await post("main", "__reset", { pathPrefix: tmpOf(root, s) });
    const mark = lastSeq(await log("main", t.tag));
    expect(await rejection(p.finishUpload(s, [r]))).toBeInstanceOf(NotFound);
    expect(ops(requests(await log("main", t.tag, mark)))).toEqual(["STAT"]);
    expect((await dump("main", root)).files.map((f) => [f.path, f.sha256])).toEqual([[`${root}/gone.bin`, oldSha]]);
  });

  it("finishUpload replaces an existing target (main: one posix-rename; plain: the rename-aside sequence, no REMOVE of the target)", async () => {
    for (const server of ["main", "plain"] as const) {
      const t = await listener(server);
      const root = await freshRoot(server, "mpreplace");
      await post(server, "__seed", { files: [{ path: `${root}/target.bin`, size: 3000, seed: 42 }] });
      const p = sftp(server, root, { target: t });
      const data = testBytes(5000, 37);
      const s = await p.beginUpload("target.bin", { partSize: 4096, totalSize: data.length });
      const receipts = [await sendPart(p, s, data, 4096, 1), await sendPart(p, s, data, 4096, 2)];
      const tmp = tmpOf(root, s);
      const to = `${root}/target.bin`;
      const mark = lastSeq(await log(server, t.tag));
      await p.finishUpload(s, receipts);
      const sent = requests(await log(server, t.tag, mark));
      if (server === "main") {
        expect(sent.map((e) => [e.op, e.path, e.to])).toEqual([
          ["STAT", tmp, undefined],
          ["posix-rename@openssh.com", tmp, to],
        ]);
      } else {
        expect(ops(sent)).toEqual(["STAT", "RENAME", "STAT", "STAT", "RENAME", "RENAME", "REMOVE"]);
        const aside = sent[4]!.to!;
        expect([sent[1]!.path, sent[1]!.to]).toEqual([tmp, to]);
        expect([sent[4]!.path, sent[4]!.to]).toEqual([to, aside]);
        expect([sent[5]!.path, sent[5]!.to]).toEqual([tmp, to]);
        expect(sent[6]!.path).toBe(aside);
        expect(sent.some((e) => e.op === "REMOVE" && e.path === to)).toBe(false);
      }
      expect((await dump(server, root)).files.map((f) => [f.path, f.sha256])).toEqual([[to, await sha256Hex(data)]]);
    }
  });

  it("a connection lost between the two renames of finishUpload (plain, ruling I-1): the old file is put back at the target, no aside is left, the temp file waits for the abort", LONG, async () => {
    const t = await listener("plain");
    const root = await freshRoot("plain", "mpdrop");
    await post("plain", "__seed", { files: [{ path: `${root}/kept.bin`, size: 3000, seed: 43 }] });
    const to = `${root}/kept.bin`;
    const oldSha = fileAt(await dump("plain", root), to)!.sha256;
    const p = sftp("plain", root, { target: t });
    const data = testBytes(5000, 38);
    const s = await p.beginUpload("kept.bin", { partSize: 5000, totalSize: data.length });
    const r = await sendPart(p, s, data, 5000, 1);
    const tmp = tmpOf(root, s);
    // The first RENAME of the temp file answers FAILURE (the target exists); the second one,
    // after the target went aside, loses the connection.
    await post("plain", "__fault", { pathPrefix: tmp, op: "RENAME", status: "FAILURE", tag: t.tag });
    await post("plain", "__fault", { pathPrefix: tmp, op: "RENAME", status: "drop", tag: t.tag });
    expect(await rejection(p.finishUpload(s, [r]))).toBeInstanceOf(Transient);

    const d = await dump("plain", root);
    expect(fileAt(d, to)?.sha256).toBe(oldSha);
    expect(tempFiles(d).map((f) => [f.path, f.sha256])).toEqual([[tmp, await sha256Hex(data)]]); // only the upload's own
    const entries = await log("plain", t.tag);
    expect(ops(entries).filter((op) => op === "connect")).toHaveLength(2);
    const renames = requests(entries).filter((e) => e.op === "RENAME");
    const putBack = renames[renames.length - 1]!;
    expect(putBack.to).toBe(to);
    expect(putBack.conn).not.toBe(renames[renames.length - 2]!.conn); // on the second connection
    expect(putBack.path).not.toBe(tmp);
    expect(isTempName(basename(putBack.path!))).toBe(true);

    await p.abortUpload(s);
    expect((await dump("plain", root)).files.map((f) => [f.path, f.sha256])).toEqual([[to, oldSha]]);
  });

  it("abortUpload removes the temp file, twice is fine, and a session whose tmp is not a temp name in the target's folder removes nothing", async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "mpabort");
    await post("main", "__seed", { files: [{ path: `${root}/victim.bin`, size: 10, seed: 44 }, { path: `${root}/sub/x.bin`, size: 10, seed: 45 }] });
    const p = sftp("main", root, { target: t });
    const s = await p.beginUpload("sub/x.bin", { partSize: 10, totalSize: 10 });
    const hash = String(s.tmp).slice(-16);
    // Decoys a tampered session could name: a temp name for this path in another folder, and a
    // temp name of another path in this folder.
    const otherFolder = `.ecs-tmp-0123abcd-${hash}`;
    const otherPath = "sub/.ecs-tmp-0123abcd-0123456789abcdef";
    await post("main", "__seed", {
      files: [
        { path: `${root}/${otherFolder}`, size: 5, seed: 46 },
        { path: `${root}/${otherPath}`, size: 5, seed: 47 },
      ],
    });
    const before = await dump("main", root);
    const mark = lastSeq(await log("main", t.tag));
    const tampered: UploadSession[] = [
      { ...s, tmp: "victim.bin" },
      { ...s, tmp: "sub/x.bin" },
      { ...s, tmp: otherFolder },
      { ...s, tmp: otherPath },
      { ...s, tmp: `${String(s.tmp)}/../../victim.bin` },
      { ...s, kind: "s3" },
      { ...s, path: "victim.bin" },
      { ...s, partSize: 0 },
    ];
    for (const bad of tampered) await p.abortUpload(bad);
    expect(requests(await log("main", t.tag, mark))).toEqual([]);
    expect(await dump("main", root)).toEqual(before);

    await p.abortUpload(s);
    await p.abortUpload(s); // twice is fine
    const d = await dump("main", root);
    expect(fileAt(d, tmpOf(root, s))).toBeUndefined();
    expect(d.files.map((f) => f.path)).toEqual(before.files.map((f) => f.path).filter((x) => x !== tmpOf(root, s)));
  });

  it("uploadPart with a tampered session (tmp = an ordinary file) is Fatal and writes nothing", async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "mptamper");
    await post("main", "__seed", { files: [{ path: `${root}/victim.bin`, size: 3000, seed: 48 }] });
    const victimSha = fileAt(await dump("main", root), `${root}/victim.bin`)!.sha256;
    const p = sftp("main", root, { target: t });
    const s = await p.beginUpload("x.bin", { partSize: 100, totalSize: 200 });
    const mark = lastSeq(await log("main", t.tag));
    const tampered: UploadSession[] = [
      { ...s, tmp: "victim.bin" },
      { ...s, tmp: "x.bin" },
      { ...s, tmp: `${String(s.tmp)}/../victim.bin` },
      { ...s, kind: "webdav" },
      { ...s, partSize: 0 },
    ];
    for (const bad of tampered) {
      const err = await rejection(p.uploadPart(bad, 1, streamOf(testBytes(100, 49)), 100));
      expect(err).toBeInstanceOf(Fatal);
      expect(err.message).toBe("sftp upload session is not valid");
    }
    const finish = await rejection(
      p.finishUpload({ ...s, tmp: "victim.bin" }, [
        { partNumber: 1, etag: "100" },
        { partNumber: 2, etag: "100" },
      ]),
    );
    expect(finish.message).toBe("sftp upload session is not valid");
    expect(requests(await log("main", t.tag, mark))).toEqual([]);
    expect(fileAt(await dump("main", root), `${root}/victim.bin`)?.sha256).toBe(victimSha);
  });

  it("the session survives JSON; a part over partSize or past totalSize is Fatal", async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "mpjson");
    const p = sftp("main", root, { target: t });
    const s = await p.beginUpload("json.bin", { partSize: 100, totalSize: 250 });
    const copy = JSON.parse(JSON.stringify(s)) as UploadSession;
    expect(copy).toEqual(s);
    expect(Object.keys(s).sort()).toEqual(["kind", "partSize", "path", "tmp", "totalSize"]);
    expect(s).toMatchObject({ kind: "sftp", path: "json.bin", partSize: 100, totalSize: 250 });
    const mark = lastSeq(await log("main", t.tag));
    const misfits: Array<[number, number]> = [
      [1, 101], // over partSize
      [3, 51], // past totalSize
      [0, 10], // no part 0
      [10_001, 1], // over maxParts
      [1.5, 10],
      [1, -1],
    ];
    for (const [n, size] of misfits) {
      const err = await rejection(p.uploadPart(copy, n, streamOf(testBytes(Math.max(size, 0), 50)), size));
      expect(err).toBeInstanceOf(Fatal);
    }
    expect(requests(await log("main", t.tag, mark))).toEqual([]);
    const data = testBytes(250, 51);
    const receipts: PartReceipt[] = [];
    for (const n of [1, 2, 3]) receipts.push(await sendPart(p, copy, data, 100, n));
    await p.finishUpload(copy, JSON.parse(JSON.stringify(receipts)) as PartReceipt[]);
    expectSameBytes(await collect(await p.read("json.bin")), data);
  });

  it("a part's source that ends short is Fatal(SIZE_CHANGED) and the temp file is still there for the abort", async () => {
    const root = await freshRoot("main", "mpshort");
    const p = sftp("main", root);
    const s = await p.beginUpload("short.bin", { partSize: 200 * 1024, totalSize: 300 * 1024 });
    const short = await rejection(p.uploadPart(s, 1, streamOf(testBytes(100 * 1024, 52)), 200 * 1024));
    expect(short).toBeInstanceOf(Fatal);
    expect(short.message).toBe(SIZE_CHANGED);
    const long = await rejection(p.uploadPart(s, 2, streamOf(testBytes(150 * 1024, 53)), 100 * 1024));
    expect(long).toBeInstanceOf(Fatal);
    expect(long.message).toBe(SIZE_CHANGED);
    expect(tempFiles(await dump("main", root)).map((f) => f.path)).toEqual([tmpOf(root, s)]);
    await p.abortUpload(s);
    expect((await dump("main", root)).files).toEqual([]);
  });

  // ----------------------------------------------------------------------------------- Task 6 review items

  it("root '/' sends '/rel' on the wire, never '//rel': stat, list, mkdirs, write, read, move and a multipart upload", LONG, async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "slashroot");
    const rel = root.slice(1); // "home/test/t6-…": the same folder, seen from "/"
    const p = sftp("main", "/", { target: t });
    expect(await p.testConnection()).toEqual({ ok: true });
    await p.mkdirs(`${rel}/d`);
    await put(p, `${rel}/d/a.bin`, testBytes(10, 54));
    expect((await p.stat(`${rel}/d/a.bin`))?.size).toBe(10);
    expect((await p.list(`${rel}/d`)).entries.map((e) => e.path)).toEqual([`${rel}/d/a.bin`]);
    expectSameBytes(await collect(await p.read(`${rel}/d/a.bin`)), testBytes(10, 54));
    await p.move(`${rel}/d/a.bin`, `${rel}/d/b.bin`);
    const data = testBytes(300, 55);
    const s = await p.beginUpload(`${rel}/d/c.bin`, { partSize: 200, totalSize: data.length });
    const receipts = [await sendPart(p, s, data, 200, 1), await sendPart(p, s, data, 200, 2)];
    await p.finishUpload(s, receipts);
    await p.delete(`${rel}/d/b.bin`);

    const sent = requests(await log("main", t.tag));
    expect(sent.length).toBeGreaterThan(10);
    for (const e of sent) {
      expect(e.path!.startsWith("//")).toBe(false);
      if (e.to !== undefined) expect(e.to.startsWith("//")).toBe(false);
    }
    // The exact wire paths: the root's own "/" and the engine path, joined by nothing else.
    expect(sent.filter((e) => e.op === "REALPATH").map((e) => e.path)).toEqual(["/"]);
    // mkdirs walks the chain from the root: "/home" and "/home/test" exist (FAILURE, then a STAT).
    expect(sent.filter((e) => e.op === "MKDIR").map((e) => e.path)).toEqual(["/home", "/home/test", root, `${root}/d`]);
    expect(sent.filter((e) => e.op === "STAT").map((e) => e.path)).toContain(`${root}/d/a.bin`);
    expect(sent.filter((e) => e.op === "OPENDIR").map((e) => e.path)).toEqual([`${root}/d`]);
    expect(sent.find((e) => e.op === "posix-rename@openssh.com" && e.to === `${root}/d/b.bin`)?.path).toBe(`${root}/d/a.bin`);
    expect(sent.filter((e) => e.op === "WRITE").every((e) => e.path!.startsWith(`${root}/d/`))).toBe(true);
    expect(String(s.tmp).startsWith(`${rel}/d/`)).toBe(true);
    expect(sent.find((e) => e.op === "posix-rename@openssh.com" && e.to === `${root}/d/c.bin`)?.path).toBe(`/${String(s.tmp)}`);
    expect(sent.filter((e) => e.op === "REMOVE").map((e) => e.path)).toEqual([`${root}/d/b.bin`]);
    expect((await dump("main", root)).files.map((f) => [f.path, f.sha256])).toEqual([[`${root}/d/c.bin`, await sha256Hex(data)]]);
  });

  it("ssh2 internals the adapter reads (pinned at 1.17.0): on a live session _maxReadLen and _maxWriteLen are numbers and outgoing.state is 'open'; an ended channel is not 'open'", async () => {
    for (const server of ["main", "plain"] as const) {
      const target = sftpTestDeps(server);
      const session = await openSftp(
        {
          host: target.host,
          port: target.port,
          username: PASSWORD_USER,
          auth: "password",
          password: PASSWORD,
          privateKey: "",
          passphrase: "",
          hostKeySha256: env.TEST_SFTP.servers[server].hostKeySha256,
        },
        { ...target.deps, retry: noSleep },
      );
      try {
        const internals = session.sftp as unknown as { _maxReadLen?: unknown; _maxWriteLen?: unknown; outgoing?: { state?: unknown } };
        expect(typeof internals._maxReadLen).toBe("number");
        expect(typeof internals._maxWriteLen).toBe("number");
        expect(internals._maxReadLen as number).toBeGreaterThan(0);
        expect(internals._maxWriteLen as number).toBeGreaterThan(0);
        expect(internals.outgoing?.state).toBe("open");
        session.sftp.end();
        expect(internals.outgoing?.state).not.toBe("open"); // what channelClosed() relies on
      } finally {
        session.close();
      }
    }
  });

  it("Progress, the idle watch of a connection: requests may wait longer than the timeout while answers keep coming, any answer on the connection counts, and it fires only after the timeout without one, failing every request in flight", () => {
    const { Progress } = __testing;
    // A manual clock: timers run only when `advance` passes their time (no real waiting).
    let now = 0;
    let ids = 0;
    const pending = new Map<number, { at: number; fn: () => void }>();
    const timers = {
      set: (fn: () => void, ms: number) => {
        const id = ++ids;
        pending.set(id, { at: now + ms, fn });
        return id;
      },
      clear: (handle: unknown) => {
        pending.delete(handle as number);
      },
    };
    const advance = (ms: number) => {
      const until = now + ms;
      for (;;) {
        let next: [number, { at: number; fn: () => void }] | undefined;
        for (const item of pending) if (item[1].at <= until && (next === undefined || item[1].at < next[1].at)) next = item;
        if (next === undefined) break;
        pending.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = until;
    };
    const watched = () => {
      const state = { idles: 0, failed: 0 };
      const watch = new Progress(
        300,
        () => {
          state.idles++;
        },
        timers,
      );
      // One callback for every request on purpose: each `sent` must still be its own entry.
      const fail = () => {
        state.failed++;
      };
      return { state, watch, fail };
    };

    // Nothing in flight: no timer runs, and an answer arms nothing.
    {
      const { state, watch, fail } = watched();
      watch.sent(fail)();
      watch.answered();
      expect(pending.size).toBe(0);
      advance(1000);
      expect(state.idles).toBe(0);
    }

    // Four READs or WRITEs in flight; every 100 ms the oldest is answered and a new one is sent,
    // so each waits 400 ms (more than the timeout) while the connection keeps answering.
    {
      const { state, watch, fail } = watched();
      const queue = Array.from({ length: 4 }, () => watch.sent(fail));
      for (let i = 0; i < 15; i++) {
        advance(100);
        queue.shift()!();
        queue.push(watch.sent(fail));
      }
      expect(state).toEqual({ idles: 0, failed: 0 });
      expect(pending.size).toBe(1); // one timer for the connection, not one per request

      // Answers stop: not a moment before the timeout after the last answer...
      advance(299);
      expect(state.idles).toBe(0);
      // ...then every request in flight fails, once.
      advance(1);
      expect(state).toEqual({ idles: 1, failed: 4 });
      expect(pending.size).toBe(0);

      // A late answer changes nothing; a later request fails at once.
      for (const answer of queue) answer();
      watch.answered();
      watch.sent(fail);
      expect(state).toEqual({ idles: 1, failed: 5 });
      advance(1000);
      expect(state.idles).toBe(1);
    }

    // Two transfers sharing a slow connection: one of them gets no answer for a whole second,
    // but the other's answers (and a control request's) keep coming, so neither times out.
    {
      const { state, watch, fail } = watched();
      const stuck = [watch.sent(fail), watch.sent(fail)];
      for (let i = 0; i < 10; i++) {
        advance(150);
        if (i % 3 === 2) watch.answered(); // a STAT or CLOSE answered
        else watch.sent(fail)(); // the other transfer's WRITE, answered
      }
      expect(state).toEqual({ idles: 0, failed: 0 });
      for (const answer of stuck) answer();
      expect(pending.size).toBe(0); // nothing in flight: no timer
      advance(1000);
      expect(state).toEqual({ idles: 0, failed: 0 });
    }
  });

  it("a slow link that keeps answering never times out (write and read with requests waiting far longer than idleMs); a connection that stops answering fails Transient Timeout", LONG, async () => {
    const idleMs = 1000;
    const timeouts = { ...SFTP_TIMEOUTS, idleMs };
    const rate = 256 * 1024;
    const root = await freshRoot("main", "paced");
    const data = testBytes(MiB, 56);
    // All 32 WRITEs of 1 MiB are sent at once and drain at 256 KiB/s: the last one waits about
    // 4 s (4 × idleMs) for its answer, while answers arrive about every 125 ms (idleMs / 8).
    const slowUp = sftp("main", root, { deps: { dial: pacedDial({ up: rate }), timeouts } });
    let began = Date.now();
    await put(slowUp, "paced.bin", data);
    expect(Date.now() - began).toBeGreaterThan(2 * idleMs);
    const f = fileAt(await dump("main", root), `${root}/paced.bin`);
    expect(f?.sha256).toBe(await sha256Hex(data));
    // The same for 32 READ answers arriving at 256 KiB/s.
    const slowDown = sftp("main", root, { deps: { dial: pacedDial({ down: rate }), timeouts } });
    began = Date.now();
    expectSameBytes(await collect(await slowDown.read("paced.bin")), data);
    expect(Date.now() - began).toBeGreaterThan(2 * idleMs);

    // A WRITE that is never answered while the others are: Timeout once nothing more comes.
    const t = await listener("main");
    await post("main", "__fault", { pathPrefix: `${root}/stall.bin`, op: "WRITE", status: "stall", tag: t.tag });
    const p = sftp("main", root, { target: t, deps: { timeouts } });
    const err = await rejection(put(p, "stall.bin", testBytes(MiB, 57)));
    expect(err).toBeInstanceOf(Transient);
    expect(err.code).toBe("Timeout");
    expect(err.message).toBe("sftp write failed: Timeout");
    await put(p, "after.bin", testBytes(10, 58)); // a new connection
    expect(ops(await log("main", t.tag)).filter((op) => op === "connect")).toHaveLength(2);
  });

  it("testConnection: a request that times out or a connection lost after the login reads 'stopped answering', not 'could not be reached'", LONG, async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "midsession");
    // Every attempt of the check (withRetry) meets the fault.
    await post("main", "__fault", { pathPrefix: root, op: "REALPATH", status: "stall", times: 10, tag: t.tag });
    const slow = sftp("main", root, { target: t, deps: { timeouts: { ...SFTP_TIMEOUTS, requestMs: 500 } } });
    expect(await slow.testConnection()).toEqual({ ok: false, detail: STOPPED_ANSWERING });
    await post("main", "__reset", { tag: t.tag });
    await post("main", "__fault", { pathPrefix: root, op: "REALPATH", status: "drop", times: 10, tag: t.tag });
    expect(await sftp("main", root, { target: t }).testConnection()).toEqual({ ok: false, detail: STOPPED_ANSWERING });
    await post("main", "__reset", { tag: t.tag });
    expect(await sftp("main", root, { target: t }).testConnection()).toEqual({ ok: true });
  });

  // -------------------------------------------------------------- whole files only (plan 2026-12-04, Task 2)

  it("sizeLimitText names the largest whole unit; the whole-file limit is SFTP_WHOLE_MAX_GIB GiB", () => {
    expect(sizeLimitText(5 * 1024 ** 3)).toBe("5 GiB");
    expect(sizeLimitText(3 * MiB)).toBe("3 MiB");
    expect(sizeLimitText(1000)).toBe("1000 bytes");
    expect(sizeLimitText(1536 * MiB)).toBe("1536 MiB"); // not a whole number of GiB
    expect(SFTP_WHOLE_MAX_BYTES).toBe(SFTP_WHOLE_MAX_GIB * 1024 ** 3);
    expect(sizeLimitText(SFTP_WHOLE_MAX_BYTES)).toBe(`${SFTP_WHOLE_MAX_GIB} GiB`);
  });

  it("capabilities with wholeFiles: only multipartUpload (false) and maxSingleUpload (the whole-file limit, or the seam's) are set by the option; maxNameBytes and maxPathBytes stay", () => {
    const caps = (config: Partial<SftpConfig>, deps: SftpDeps = {}) =>
      createSftpProvider(
        {
          host: "127.0.0.1",
          port: 22,
          username: PASSWORD_USER,
          auth: "password",
          password: PASSWORD,
          privateKey: "",
          passphrase: "",
          hostKeySha256: WRONG_PIN,
          root: "",
          ...config,
        },
        deps,
      ).capabilities as unknown as Record<string, unknown>; // no connection: capabilities are static
    const off = caps({});
    const on = caps({ wholeFiles: true });
    expect(off).toMatchObject({ multipartUpload: true, maxSingleUpload: SFTP_MAX_UPLOAD });
    expect(on).toEqual({ ...off, multipartUpload: false, maxSingleUpload: SFTP_WHOLE_MAX_BYTES });
    expect(Object.keys(on).sort()).toEqual(Object.keys(off).sort());
    // Which keys the option sets, against the seam: the whole-file limit (SFTP_WHOLE_MAX_BYTES)
    // equals SFTP_MAX_UPLOAD at 2 GiB, so comparing `on` with `off` would not show maxSingleUpload.
    const seamed = caps({ wholeFiles: true }, { maxWholeBytes: 3 * MiB });
    expect(Object.keys(seamed).sort()).toEqual(Object.keys(off).sort());
    expect(Object.keys(off).filter((k) => !Object.is(off[k], seamed[k])).sort()).toEqual(["maxSingleUpload", "multipartUpload"]);
    // The seam sets the limit only with the option on.
    expect(seamed).toEqual({ ...on, maxSingleUpload: 3 * MiB });
    expect(caps({}, { maxWholeBytes: 3 * MiB })).toEqual(off);
    // The name limits decide how encrypted names are stored: the option leaves them alone.
    for (const root of ["", "/data/backups", "dé"]) {
      expect(caps({ wholeFiles: true, root }).maxPathBytes, root).toBe(caps({ root }).maxPathBytes);
      expect(caps({ wholeFiles: true, root }).maxNameBytes, root).toBe(255);
    }
  });

  it("whole files only: a write of 3 MiB + 7 lands in one go, from byte 0 with no gap, and reads back", LONG, async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "wholewrite");
    await post("main", "__options", { pathPrefix: root, wholeFilesOnly: true });
    const p = sftp("main", root, { target: t, config: { wholeFiles: true } });
    const data = testBytes(3 * MiB + 7, 60);
    await put(p, "big.bin", data);
    expectSameBytes(await collect(await p.read("big.bin")), data);
    const writes = requests(await log("main", t.tag)).filter((e) => e.op === "WRITE");
    expect(writes.every((e) => e.path === `${root}/big.bin`)).toBe(true);
    let next = 0;
    for (const w of writes) {
      expect(w.offset).toBe(next);
      next += w.length ?? 0;
    }
    expect(next).toBe(data.length);
    expect(fileAt(await dump("main", root), `${root}/big.bin`)?.sha256).toBe(await sha256Hex(data));
  });

  it("whole files only: a write of exactly the seam's limit lands; one byte over is Fatal and sends nothing (no connection, no OPEN)", LONG, async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "wholelimit");
    await post("main", "__options", { pathPrefix: root, wholeFilesOnly: true });
    const limit = 2 * MiB + 3;
    const p = sftp("main", root, { target: t, config: { wholeFiles: true }, deps: { maxWholeBytes: limit } });
    expect(p.capabilities.maxSingleUpload).toBe(limit);
    const over = () => rejection(put(p, "x.bin", testBytes(limit + 1, 62)));
    const overMessage = `sftp write: ${limit + 1} bytes is over the ${limit}-byte limit`;

    // Before the first connection: not even a connect.
    const first = await over();
    expect(first).toBeInstanceOf(Fatal);
    expect(first.message).toBe(overMessage);
    expect(await log("main", t.tag)).toEqual([]);

    const data = testBytes(limit, 61);
    await put(p, "w.bin", data);
    expect(fileAt(await dump("main", root), `${root}/w.bin`)?.sha256).toBe(await sha256Hex(data));

    // Connected: still no request.
    const mark = lastSeq(await log("main", t.tag));
    const second = await over();
    expect(second).toBeInstanceOf(Fatal);
    expect(second.message).toBe(overMessage);
    expect(requests(await log("main", t.tag, mark))).toEqual([]);
    expect(fileAt(await dump("main", root), `${root}/x.bin`)).toBeUndefined();
  });

  it("whole files only: a write then a move onto an existing file passes (main: posix-rename; plain: the rename-aside sequence)", LONG, async () => {
    for (const server of ["main", "plain"] as const) {
      const t = await listener(server);
      const root = await freshRoot(server, "wholemove");
      await post(server, "__seed", { files: [{ path: `${root}/target.bin`, size: 3000, seed: 63 }] });
      await post(server, "__options", { pathPrefix: root, wholeFilesOnly: true });
      const p = sftp(server, root, { target: t, config: { wholeFiles: true } });
      const data = testBytes(200_000, 64);
      const temp = await tempPathFor("target.bin", "0123abcd-whole-move", "5e1ec7ed");
      await put(p, temp, data);
      const mark = lastSeq(await log(server, t.tag));
      await p.move(temp, "target.bin");
      const sent = requests(await log(server, t.tag, mark));
      const from = `${root}/${temp}`;
      const to = `${root}/target.bin`;
      if (server === "main") {
        expect(sent.map((e) => [e.op, e.path, e.to])).toEqual([["posix-rename@openssh.com", from, to]]);
      } else {
        expect(ops(sent)).toEqual(["RENAME", "STAT", "STAT", "RENAME", "RENAME", "REMOVE"]);
        const aside = sent[3]!.to!;
        expect([sent[0]!.path, sent[0]!.to]).toEqual([from, to]);
        expect([sent[3]!.path, sent[3]!.to]).toEqual([to, aside]);
        expect([sent[4]!.path, sent[4]!.to]).toEqual([from, to]);
        expect(sent[5]!.path).toBe(aside);
      }
      expect((await dump(server, root)).files.map((f) => [f.path, f.sha256])).toEqual([[to, await sha256Hex(data)]]);
    }
  });

  it("whole files only: abortUpload of a session made before the option was on still removes its temp file", async () => {
    const root = await freshRoot("main", "wholeabort");
    const before = sftp("main", root);
    const s = await before.beginUpload("sub/kept.bin", { partSize: 10, totalSize: 20 });
    expect(tempFiles(await dump("main", root)).map((f) => f.path)).toEqual([tmpOf(root, s)]);
    await post("main", "__options", { pathPrefix: root, wholeFilesOnly: true });
    const after = sftp("main", root, { config: { wholeFiles: true } });
    // As the engine persists it between runs: strings and numbers.
    await after.abortUpload(JSON.parse(JSON.stringify(s)) as UploadSession);
    expect(tempFiles(await dump("main", root))).toEqual([]);
  });

  it("whole files only: with the server rekeying mid-write, a 3 MiB write lands whole and reads back", LONG, async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "wholerekey");
    await post("main", "__options", { pathPrefix: root, wholeFilesOnly: true, rekeyAfterBytes: MiB });
    const p = sftp("main", root, { target: t, config: { wholeFiles: true } });
    const data = testBytes(3 * MiB, 66);
    await put(p, "big.bin", data);
    expectSameBytes(await collect(await p.read("big.bin")), data);
    expect(fileAt(await dump("main", root), `${root}/big.bin`)?.sha256).toBe(await sha256Hex(data));
    // One write handle, so one re-exchange: counted by its completion (`rekey`), not by `rekey-start`.
    const entries = await waitFor(
      () => log("main", t.tag),
      (e) => ops(e).includes("rekey"),
      "the key re-exchange",
    );
    expect(ops(entries).filter((op) => op === "rekey")).toHaveLength(1);
  });

  it("without wholeFiles the requests are as recorded: one parted upload of two parts and one write, op by op with paths, offsets and lengths", async () => {
    const t = await listener("main");
    const root = await freshRoot("main", "wire");
    const p = sftp("main", root, { target: t });
    expect(p.capabilities.multipartUpload).toBe(true);
    const io = SFTP_IO_BYTES;
    const data = testBytes(70_000, 65);
    const partSize = 40_000;
    const s = await p.beginUpload("sub/joined.bin", { partSize, totalSize: data.length });
    const receipts = [await sendPart(p, s, data, partSize, 1), await sendPart(p, s, data, partSize, 2)];
    await p.finishUpload(s, receipts);
    await put(p, "sub/w.bin", data);

    const tmp = tmpOf(root, s);
    const joined = `${root}/sub/joined.bin`;
    const w = `${root}/sub/w.bin`;
    const fsync = "fsync@openssh.com";
    const req = (op: string, path: string, extra: { to?: string; offset?: number; length?: number } = {}) => [
      op,
      path,
      extra.to,
      extra.offset,
      extra.length,
    ];
    const sent = requests(await log("main", t.tag)).map((e) => [e.op, e.path, e.to, e.offset, e.length]);
    expect(sent).toEqual([
      // beginUpload: the folder, then the empty temp file (exclusive create)
      req("MKDIR", `${root}/sub`),
      req("OPEN", tmp),
      req("CLOSE", tmp),
      // part 1 at 0: 32 KiB + the rest
      req("OPEN", tmp),
      req("WRITE", tmp, { offset: 0, length: io }),
      req("WRITE", tmp, { offset: io, length: partSize - io }),
      req(fsync, tmp),
      req("CLOSE", tmp),
      // part 2 at partSize
      req("OPEN", tmp),
      req("WRITE", tmp, { offset: partSize, length: data.length - partSize }),
      req(fsync, tmp),
      req("CLOSE", tmp),
      // finishUpload
      req("STAT", tmp),
      req("posix-rename@openssh.com", tmp, { to: joined }),
      // write
      req("OPEN", w),
      req("WRITE", w, { offset: 0, length: io }),
      req("WRITE", w, { offset: io, length: io }),
      req("WRITE", w, { offset: 2 * io, length: data.length - 2 * io }),
      req(fsync, w),
      req("CLOSE", w),
    ]);
    expect(fileAt(await dump("main", root), joined)?.sha256).toBe(await sha256Hex(data));
  });

  it("no error message contains the host, the user, the root or a file name", () => {
    expect(thrown.length).toBeGreaterThan(20);
    const forbidden = ["127.0.0.1", "localhost", HOME, RUN, PASSWORD, "wrong-password", ...NAMES];
    for (const e of thrown) {
      for (const text of forbidden) expect(e.message).not.toContain(text);
      expect(e.message).not.toMatch(/\btest\b/);
      expect(e.message).toMatch(/^sftp |^source size changed/);
    }
  });
});
