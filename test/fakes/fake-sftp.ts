/**
 * The test SFTP server for the SFTP adapter tests (Plan 3B, Task 3). Node only: `node:net`,
 * `node:crypto` and `ssh2`'s own `Server`; no native binary, no external process. It is started
 * once by vitest.worker.config.ts at config load (in the vitest main process, like the fake
 * Access key pair), by test/node/fake-sftp.test.ts for its own tests, and by hand through
 * test/fakes/run-fake-sftp.mjs for the preview check. Only erasable TypeScript is used here (no
 * enums, parameter properties or namespaces) and only `node:` modules and `ssh2` are imported,
 * so `node --experimental-strip-types` can load this file as it is.
 *
 * Three servers, each with its own in-memory tree, each listening on 127.0.0.1 only, on a port
 * the OS picks (listeners and sockets are unref'd):
 * - `main`: ed25519 host key; identifies as `SSH-2.0-OpenSSH_9.6`, so ssh2's client takes its
 *   OpenSSH branches (lib/protocol/SFTP.js: 256 KiB reads and writes) as against a real server.
 *   The SFTP subsystem is OUR OWN small SFTPv3 implementation over the session's `subsystem`
 *   channel, because ssh2's server mode sends a fixed VERSION packet with no extension
 *   (lib/protocol/SFTP.js, SERVER_VERSION_BUFFER) and the adapter needs
 *   `posix-rename@openssh.com` and `fsync@openssh.com` advertised. No `sftp` listener is
 *   registered on its sessions, so ssh2 emits `subsystem` and `accept()` returns the raw channel
 *   (lib/server.js, CHANNEL_REQUEST "subsystem").
 * - `plain`: ECDSA P-256 host key, ssh2's own ident; served by ssh2's own server-side SFTP (the
 *   session's `sftp` event and its request events). No extension; RENAME onto an existing name
 *   fails (SFTPv3).
 * - `gcm`: ed25519 host key; offers only the cipher `aes128-gcm@openssh.com`, so it has no
 *   cipher in common with the adapter. Served like `plain`.
 * The two SFTP front ends share one request core (tree, faults, options, log), so both give the
 * same answers to the same requests; only the wire layer differs.
 *
 * Listeners: each server listens on one shared port (`servers.<name>.port`) and, on request, on
 * extra per-test ports (`POST /__listener`) over the same tree. A connection made on such a port
 * carries the listener's `tag` in the log, and `__log`, `__stats` and faults can be limited to a
 * tag: what one test file does to connections cannot reach another file's.
 *
 * Accounts: user `test` with the password FAKE_SFTP_PASSWORD; user `key` with the public halves
 * of `keys.ed25519`, `keys.ecdsa` (P-256), `keys.ecdsa384`, `keys.ecdsa521`, `keys.rsa` and
 * `keys.ed25519Encrypted` (all generated per run with ssh2.utils.generateKeyPairSync; never in
 * the repo). Anything else is rejected. The
 * home folder is `/home/<user>`; relative paths and REALPATH "." resolve against it; every
 * path is normalised and cannot leave `/`. A user may change only paths inside its home
 * (anything else is PERMISSION_DENIED); it may read anywhere.
 *
 * Requests (answers follow OpenSSH's sftp-server where SFTPv3 leaves a choice):
 * INIT/VERSION, OPEN (READ, WRITE, APPEND, CREAT, TRUNC, EXCL), CLOSE, READ, WRITE (READ or WRITE
 * on a handle not opened for it: FAILURE, as EBADF is), FSTAT, STAT, LSTAT, SETSTAT (size
 * truncates or extends a file, FAILURE on anything else; mtime is applied; permissions and owner
 * are accepted and ignored), OPENDIR, READDIR (pages of 100 names, as OpenSSH sends; "." and ".."
 * first, then the folder's own order, which here is creation order: deliberately not sorted, as
 * no server promises an order), MKDIR, RMDIR, REMOVE, RENAME (never replaces; a RENAME onto
 * itself is FAILURE, as OpenSSH's link()-based rename gives), REALPATH, READLINK, and EXTENDED
 * `posix-rename@openssh.com` (replaces; onto itself: OK) / `fsync@openssh.com` on `main` only.
 * FSETSTAT, SYMLINK and other extensions answer OP_UNSUPPORTED. REMOVE of a folder and RMDIR of a
 * non-empty folder fail. Links are followed by OPEN, STAT, OPENDIR and in the middle of a path;
 * LSTAT, READLINK, REMOVE and RENAME act on the link itself; READDIR shows LSTAT attributes.
 *
 * Path prefixes (`pathPrefix`, `prefix`) match by whole segments: "/a/t1" matches "/a/t1" and
 * everything under it, never "/a/t10"; "/a/t1/" matches only what is under "/a/t1".
 *
 * Control API, JSON, at `http://sftp.fake.test/<server>/<endpoint>` (routed by
 * vitest.worker.config.ts; `control(request)` here). The fake is a singleton shared by every
 * worker test file, so everything is scoped by a path prefix or a listener tag:
 * - `POST /__listener { tag?, kex?, hostKeys? }` → `{ port, tag, hostKeys? }`: a new port on
 *   127.0.0.1 over the same tree; `tag` (1–64 of A–Z a–z 0–9 . _ -; generated when absent) must
 *   be unused. `kex`: a non-empty array of at most 20 distinct key exchange names; the
 *   listener's server offers exactly those (the server's config with `algorithms.kex` replaced). `hostKeys`: a
 *   non-empty array of distinct kinds of "ed25519" | "ecdsa256" | "ecdsa384" | "ecdsa521" |
 *   "rsa" (2048 bits) | "rsa1024", at most one of them RSA (ssh2 keeps one key per type); the
 *   listener serves exactly those keys, in that order, and the answer lists them as
 *   `hostKeys: [{ type, sha256 }]`. Each kind's key is generated on first use and kept for the
 *   server, so two listeners of a server asking for a kind serve the same key. A bad value, or a
 *   name or key ssh2 refuses, answers 400 with a fixed message. Without either option the
 *   listener is built exactly as the shared port is.
 *   `POST /__unlisten { tag }` closes it and its connections.
 * - `POST /__reset { pathPrefix?, tag? }` removes every node, fault, option and noMode mark
 *   matching `pathPrefix` (the base folders /, /home, /home/test, /home/key stay), and every
 *   fault whose tag is `tag`. One of the two is required; a reset of everything needs
 *   `{ all: true }`.
 * - `GET /__dump?prefix=` → `{ files: [{ path, size, sha256, mtime }], dirs: [path],
 *   links: [{ path, target }], special: [path] }`, sorted by path. mtime is whole seconds.
 * - `POST /__seed { files: [{ path, base64 } | { path, size, seed }, mtime?], dirs: [path],
 *   links: [{ path, target }], special: [path], noMode: [path] }`: absolute paths; missing
 *   parent folders are created; an existing node at a path is replaced. `size` + `seed` fills
 *   the file with `seededBytes(size, seed)`. `noMode` makes READDIR list that name with
 *   attributes that carry no permission/type bits, as some servers do.
 * - `POST /__fault { pathPrefix, op, status, times?, afterBytes?, tag? }`: the next `times`
 *   (default 1) requests `op` (an SFTP request name such as "WRITE", an extension name, or "*")
 *   on a path matching `pathPrefix`, over a connection of listener `tag` when one is given, get
 *   `status` instead of being served: a status code number (or its name, e.g. "FAILURE"),
 *   `"drop"` (the TCP connection is destroyed) or `"stall"` (no answer, ever; the connection
 *   stays up). With `afterBytes`, READ/WRITE requests are served until their lengths add up to
 *   `afterBytes`; the first one that would go past it is the faulted one. The count is not reset
 *   when the fault fires, so with `times > 1` every later matching READ/WRITE is faulted at once.
 *   `op: "connect"` needs a `tag` (pathPrefix is ignored) and acts on the next TCP connection to
 *   that listener: `"stall"` accepts it and never speaks SSH, `"drop"` (or a number) closes it.
 *   `op: "auth"` (Task 5) also needs a `tag` and acts on the next login request (password or
 *   public key) over that listener: `"drop"` (or a number) closes the connection instead of
 *   answering, as a server that blocks an address after failed logins does; `"stall"` never
 *   answers. The log gets `auth:<method>:dropped` / `auth:<method>:stalled`.
 * - `POST /__options { pathPrefix, shortReads?, reverseWriteAcks?, wholeFilesOnly?,
 *   rekeyAfterBytes? }`: under `pathPrefix`, READ answers with about half the bytes asked (at
 *   least 1). `reverseWriteAcks: { batch: n }` (n >= 2) holds the OK answers of WRITE requests
 *   until n are held, then sends them last first; a held answer is sent anyway after 5 s (a
 *   backstop, not a timing rule). `false` switches it off.
 *   `wholeFilesOnly: true` is a server that takes a file only in one go, from its first byte to
 *   its last: an OPEN for writing without CREAT of a file that exists (a reopen) answers
 *   OP_UNSUPPORTED, so does any OPEN with APPEND, and so does a WRITE whose offset is not the
 *   number of bytes its handle has taken so far (counted as the WRITEs arrive, not as they are
 *   acknowledged, so pipelined WRITEs in offset order pass in any ack order; a refused WRITE
 *   takes nothing). Everything else is served as without it: exclusive create, create +
 *   truncate, fsync, close, rename, remove, and a read-only OPEN of a file that exists (the
 *   mode refuses reopening for writing, never reading). `false` switches it off.
 *   `rekeyAfterBytes: n` (an integer n >= 1): once a write handle has taken n bytes, the server
 *   starts one key re-exchange on that connection (ssh2's `Connection.rekey()`; one per handle)
 *   and goes on serving; the log gets `rekey-start` (with the handle's path) and, when the
 *   exchange completes, `rekey`. `false` switches it off. Every option works on all three
 *   servers (ssh2's server SFTP lets the caller choose when to answer); a later entry for a
 *   path overrides an earlier one, option by option.
 * - `GET /__log?prefix=&since=&conn=&tag=` → `[{ seq, conn, tag?, op, path?, to?, offset?,
 *   length?, user?, detail? }]` with seq > since; `prefix` filters the entries that carry a path
 *   (connection events carry none and pass it); `conn` is a comma-separated list of connection
 *   ids; `tag` keeps only connections of that listener. Connection events: `connect`,
 *   `handshake` (detail: kex, serverHostKey, cipher, mac; logged again after each key
 *   re-exchange), `kex-failed` (closed before the key exchange completed, e.g. a refused host key
 *   or no common algorithm), `auth:<method>:<ok|fail>` (with `user`), `rekey` (a key re-exchange
 *   after the first completed, whichever side started it), `close`. Never a password or a key.
 *   The newest 200 000 entries are kept.
 * - `GET /__stats?tag=` → `{ openConnections, openHandles, peakHandles, implementation: "own" |
 *   "ssh2", address, port }`, counted over the connections of listener `tag` when given (and its
 *   port), else over all of the server's connections (and the shared port). `openHandles` is the
 *   number open now; `peakHandles` the most one open connection has had open at once (per SFTP
 *   session, added up when a connection has more than one), so a test can prove that reads overlapped.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { type AddressInfo, connect as netConnect, createServer, type Server as NetServer, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { clearTimeout, setTimeout } from "node:timers";
import ssh2 from "ssh2";
import type {
  Algorithms,
  Attributes,
  AuthContext,
  ClientInfo,
  Connection,
  FileEntry,
  KexAlgorithm,
  ParsedKey,
  ServerChannel,
  ServerConfig,
  SFTPWrapper,
} from "ssh2";

const { Server: SshServer, utils } = ssh2;

export type FakeSftpServerName = "main" | "plain" | "gcm";
export const FAKE_SFTP_SERVER_NAMES: readonly FakeSftpServerName[] = ["main", "plain", "gcm"];
export interface FakeSftpEndpoint {
  port: number;
  /** "SHA256:" + unpadded base64 of SHA-256 over the host key blob, as `ssh-keygen -lf` prints. */
  hostKeySha256: string;
  hostKeyType: string;
}
export interface FakeSftpKeys {
  /** OpenSSH private keys the fake accepts for user "key"; generated per run, never in the repo. */
  ed25519: string;
  /** ECDSA P-256. */
  ecdsa: string;
  ecdsa384: string;
  ecdsa521: string;
  rsa: string;
  ed25519Encrypted: { key: string; passphrase: string };
  /** A key the fake does not accept. */
  unknown: string;
}
export interface FakeSftp {
  servers: Record<FakeSftpServerName, FakeSftpEndpoint>;
  keys: FakeSftpKeys;
  /** The control API, routed from http://sftp.fake.test by vitest.worker.config.ts. */
  control(request: Request): Promise<Response>;
  /** Pipes a byte stream to `server`'s listening socket (a node:net connection to its own 127.0.0.1 port). */
  attach(server: FakeSftpServerName, stream: Duplex): void;
  close(): Promise<void>;
}

/** The host-key kinds a listener can serve (`POST /__listener { hostKeys }`); "rsa" is 2048 bits. */
export const FAKE_SFTP_HOST_KEY_KINDS = ["ed25519", "ecdsa256", "ecdsa384", "ecdsa521", "rsa", "rsa1024"] as const;
export type FakeSftpHostKeyKind = (typeof FAKE_SFTP_HOST_KEY_KINDS)[number];

/** The password account (a fixed test value, never a real credential). */
export const FAKE_SFTP_PASSWORD_USER = "test";
export const FAKE_SFTP_PASSWORD = "test-password";
/** The public-key account. */
export const FAKE_SFTP_KEY_USER = "key";
/** What `main` sends as its software version (`SSH-2.0-OpenSSH_9.6`). */
export const FAKE_SFTP_MAIN_IDENT = "OpenSSH_9.6";

const HOST = "127.0.0.1";
const BASE_DIRS = ["/", "/home", "/home/test", "/home/key"];
const READDIR_PAGE = 100;
const MAX_LOG = 200_000;
const MAX_PACKET = 1024 * 1024;
const REVERSE_ACK_BACKSTOP_MS = 5_000;
const TAG_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

const STATUS = {
  OK: 0,
  EOF: 1,
  NO_SUCH_FILE: 2,
  PERMISSION_DENIED: 3,
  FAILURE: 4,
  BAD_MESSAGE: 5,
  OP_UNSUPPORTED: 8,
} as const;
const STATUS_MESSAGE: Record<number, string> = {
  0: "Success",
  1: "End of file",
  2: "No such file",
  3: "Permission denied",
  4: "Failure",
  5: "Bad message",
  6: "No connection",
  7: "Connection lost",
  8: "Operation unsupported",
};
const OPEN_READ = 0x01;
const OPEN_WRITE = 0x02;
const OPEN_APPEND = 0x04;
const OPEN_CREAT = 0x08;
const OPEN_TRUNC = 0x10;
const OPEN_EXCL = 0x20;
const ATTR_SIZE = 0x01;
const ATTR_UIDGID = 0x02;
const ATTR_PERMISSIONS = 0x04;
const ATTR_ACMODTIME = 0x08;
const ATTR_EXTENDED = 0x80000000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;
const S_IFSOCK = 0o140000;
const EXT_POSIX_RENAME = "posix-rename@openssh.com";
const EXT_FSYNC = "fsync@openssh.com";

// ---------------------------------------------------------------------------------------------
// Tree, faults, options, log
// ---------------------------------------------------------------------------------------------

interface FileNode {
  kind: "file";
  data: Buffer;
  size: number;
  mtime: number;
}
type FsNode =
  | { kind: "dir"; mtime: number }
  | FileNode
  | { kind: "link"; target: string; mtime: number }
  | { kind: "special"; mtime: number };

interface OutAttrs {
  size?: number;
  uid?: number;
  gid?: number;
  mode?: number;
  atime?: number;
  mtime?: number;
}
interface NameOut {
  filename: string;
  longname: string;
  attrs: OutAttrs;
}
type Reply =
  | { kind: "status"; code: number; message: string }
  | { kind: "handle"; handle: Buffer }
  | { kind: "data"; data: Buffer }
  | { kind: "name"; names: NameOut[] }
  | { kind: "attrs"; attrs: OutAttrs };

type SftpRequest =
  | { op: "OPEN"; path: string; flags: number }
  | { op: "CLOSE" | "FSTAT" | "READDIR" | "FSETSTAT"; handle: Buffer }
  | { op: "READ"; handle: Buffer; offset: number; length: number }
  | { op: "WRITE"; handle: Buffer; offset: number; data: Buffer }
  | { op: "STAT" | "LSTAT" | "OPENDIR" | "REMOVE" | "RMDIR" | "REALPATH" | "READLINK" | "MKDIR"; path: string }
  | { op: "SETSTAT"; path: string; size: number | undefined; mtime: number | undefined }
  | { op: "RENAME" | "SYMLINK"; path: string; to: string }
  | { op: "EXTENDED"; name: string; data: Buffer }
  | { op: "UNKNOWN"; type: number };

type FaultAction = number | "drop" | "stall";
interface Fault {
  pathPrefix: string;
  op: string;
  action: FaultAction;
  times: number;
  afterBytes: number | undefined;
  tag: string | undefined;
  seen: number;
}
interface OptionEntry {
  pathPrefix: string;
  shortReads: boolean | undefined;
  /** 0: off; n >= 2: hold n WRITE acknowledgements, then send them last first. */
  reverseBatch: number | undefined;
  wholeFilesOnly: boolean | undefined;
  /** 0: off; n >= 1: one key re-exchange once a write handle has taken n bytes. */
  rekeyAfterBytes: number | undefined;
}
export interface FakeSftpLogEntry {
  seq: number;
  conn: number;
  tag?: string;
  op: string;
  path?: string;
  to?: string;
  offset?: number;
  length?: number;
  user?: string;
  detail?: Record<string, string>;
}

interface ConnState {
  id: number;
  tag: string | undefined;
  socket: Socket;
  injected: boolean;
  handshake: boolean;
  user: string | undefined;
  cores: Set<SftpCore>;
  /** ssh2's connection object, once ssh2 has taken the socket (what `rekey()` is called on). */
  ssh: Connection | undefined;
}

interface Listener {
  tag: string | undefined;
  tcp: NetServer;
  port: number;
}

interface ServerState {
  name: FakeSftpServerName;
  implementation: "own" | "ssh2";
  extensions: boolean;
  sshConfig: ServerConfig;
  accepted: AcceptedKey[];
  nodes: Map<string, FsNode>;
  noMode: Set<string>;
  faults: Fault[];
  options: OptionEntry[];
  log: FakeSftpLogEntry[];
  seq: number;
  nextConn: number;
  nextTag: number;
  conns: Set<ConnState>;
  shared: Listener;
  tagged: Map<string, Listener>;
  endpoint: FakeSftpEndpoint;
  /** The host keys of `POST /__listener { hostKeys }`, made on first use, one per kind. */
  listenerHostKeys: Map<FakeSftpHostKeyKind, { pem: string; parsed: ParsedKey }>;
}

const nowSec = () => Math.floor(Date.now() / 1000);

function baseTree(): Map<string, FsNode> {
  const t = nowSec();
  return new Map(BASE_DIRS.map((p): [string, FsNode] => [p, { kind: "dir", mtime: t }]));
}

/** Absolute, normalised; "." and ".." resolved; never above "/". `base` anchors a relative path. */
function normalise(raw: string, base: string): string {
  const abs = raw.startsWith("/") ? raw : `${base}/${raw}`;
  const parts: string[] = [];
  for (const seg of abs.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return `/${parts.join("/")}`;
}

function parentOf(p: string): string {
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}

/**
 * Prefix match by whole segments: "/a/t1" matches "/a/t1" and "/a/t1/…", never "/a/t10";
 * "/a/t1/" matches only what is under "/a/t1"; "/" matches everything.
 */
function isUnder(p: string, prefix: string): boolean {
  if (prefix.endsWith("/")) return p.startsWith(prefix);
  return p === prefix || p.startsWith(`${prefix}/`);
}
const inside = (p: string, dir: string) => (dir === "/" ? p !== "/" : p.startsWith(`${dir}/`));
const withoutSlash = (p: string) => (p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p);

/**
 * Follows links in the middle of `path` (and at its end when `followLast`); null on a loop.
 * The result is a normalised path whose node may or may not exist.
 */
function resolve(nodes: Map<string, FsNode>, path: string, followLast: boolean): string | null {
  let parts = path.split("/").filter((s) => s !== "");
  let hops = 0;
  let i = 0;
  while (i < parts.length) {
    const cur = `/${parts.slice(0, i + 1).join("/")}`;
    const node = nodes.get(cur);
    const last = i === parts.length - 1;
    if (node?.kind === "link" && (!last || followLast)) {
      if (++hops > 16) return null;
      const target = normalise(node.target, `/${parts.slice(0, i).join("/")}`);
      parts = [...target.split("/").filter((s) => s !== ""), ...parts.slice(i + 1)];
      i = 0;
      continue;
    }
    i++;
  }
  return `/${parts.join("/")}`;
}

function hasChildren(nodes: Map<string, FsNode>, dir: string): boolean {
  for (const p of nodes.keys()) if (inside(p, dir)) return true;
  return false;
}

function attrsOf(node: FsNode, noMode = false): OutAttrs {
  let mode = 0;
  let size = 0;
  switch (node.kind) {
    case "dir":
      mode = S_IFDIR | 0o755;
      size = 4096;
      break;
    case "file":
      mode = S_IFREG | 0o644;
      size = node.size;
      break;
    case "link":
      mode = S_IFLNK | 0o777;
      size = Buffer.byteLength(node.target);
      break;
    case "special":
      mode = S_IFSOCK | 0o755;
      size = 0;
      break;
  }
  const attrs: OutAttrs = { size, uid: 1000, gid: 1000, atime: node.mtime, mtime: node.mtime };
  if (!noMode) attrs.mode = mode;
  return attrs;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** An `ls -l` style line, as OpenSSH sends in READDIR (clients should not parse it). */
function longname(name: string, a: OutAttrs, owner: string): string {
  let perms = "?---------";
  if (a.mode !== undefined) {
    const type = a.mode & 0o170000;
    const t = type === S_IFDIR ? "d" : type === S_IFLNK ? "l" : type === S_IFSOCK ? "s" : "-";
    const rwx = (bits: number) => `${bits & 4 ? "r" : "-"}${bits & 2 ? "w" : "-"}${bits & 1 ? "x" : "-"}`;
    perms = `${t}${rwx((a.mode >> 6) & 7)}${rwx((a.mode >> 3) & 7)}${rwx(a.mode & 7)}`;
  }
  const d = new Date((a.mtime ?? 0) * 1000);
  const when = `${MONTHS[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2)} ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
  return `${perms}    1 ${owner.padEnd(8)} ${owner.padEnd(8)} ${String(a.size ?? 0).padStart(12)} ${when} ${name}`;
}

/** Grows the backing buffer geometrically so `end` bytes fit. */
function ensureCapacity(node: FileNode, end: number): void {
  if (end <= node.data.length) return;
  const grown = Buffer.alloc(Math.max(end, node.data.length * 2, 64 * 1024));
  node.data.copy(grown, 0, 0, node.size);
  node.data = grown;
}

/** Write `chunk` at `offset` (write-at-offset; a gap reads as zeros). */
function writeAt(node: FileNode, offset: number, chunk: Buffer): void {
  const end = offset + chunk.length;
  ensureCapacity(node, end);
  if (offset > node.size) node.data.fill(0, node.size, offset);
  chunk.copy(node.data, offset);
  if (end > node.size) node.size = end;
  node.mtime = nowSec();
}

/** truncate(2): shorter drops the tail, longer adds zeros. */
function resize(node: FileNode, size: number): void {
  ensureCapacity(node, size);
  if (size > node.size) node.data.fill(0, node.size, size);
  node.size = size;
  node.mtime = nowSec();
}

/**
 * Deterministic pseudo-random bytes (xorshift32) for `POST /__seed { size, seed }`. Pure, so
 * a test can produce the same bytes to compare with what it read.
 */
export function seededBytes(size: number, seed: number): Buffer {
  const out = Buffer.alloc(size);
  let x = seed >>> 0 || 0x9e3779b9;
  for (let i = 0; i < size; i += 4) {
    x = (x ^ (x << 13)) >>> 0;
    x = (x ^ (x >>> 17)) >>> 0;
    x = (x ^ (x << 5)) >>> 0;
    for (let b = 0; b < 4 && i + b < size; b++) out[i + b] = (x >>> (8 * b)) & 0xff;
  }
  return out;
}

function addLog(srv: ServerState, conn: ConnState, entry: Omit<FakeSftpLogEntry, "seq" | "conn" | "tag">): void {
  srv.log.push({ seq: ++srv.seq, conn: conn.id, ...(conn.tag !== undefined ? { tag: conn.tag } : {}), ...entry });
  if (srv.log.length > MAX_LOG) srv.log.splice(0, srv.log.length - MAX_LOG);
}

/** The first live fault for this request on `conn`, consumed by one; null when none applies. */
function takeFault(srv: ServerState, conn: ConnState, op: string, path: string | undefined, length: number): Fault | null {
  for (const f of srv.faults) {
    if (f.times <= 0) continue;
    if (f.tag !== undefined && f.tag !== conn.tag) continue;
    if (op === "connect" || op === "auth") {
      if (f.op !== op) continue;
    } else {
      if (f.op === "connect" || f.op === "auth") continue;
      if (f.op !== "*" && f.op.toUpperCase() !== op.toUpperCase()) continue;
      if (path === undefined || !isUnder(path, f.pathPrefix)) continue;
    }
    if (f.afterBytes !== undefined) {
      if (f.seen + length <= f.afterBytes) {
        f.seen += length;
        continue;
      }
    }
    f.times--;
    srv.faults = srv.faults.filter((x) => x.times > 0);
    return f;
  }
  return null;
}

interface PathOptions {
  shortReads: boolean;
  reverseBatch: number;
  wholeFilesOnly: boolean;
  rekeyAfterBytes: number;
}

function optionsFor(srv: ServerState, path: string | undefined): PathOptions {
  const out: PathOptions = { shortReads: false, reverseBatch: 0, wholeFilesOnly: false, rekeyAfterBytes: 0 };
  if (path === undefined) return out;
  for (const o of srv.options) {
    if (!isUnder(path, o.pathPrefix)) continue;
    if (o.shortReads !== undefined) out.shortReads = o.shortReads;
    if (o.reverseBatch !== undefined) out.reverseBatch = o.reverseBatch;
    if (o.wholeFilesOnly !== undefined) out.wholeFilesOnly = o.wholeFilesOnly;
    if (o.rekeyAfterBytes !== undefined) out.rekeyAfterBytes = o.rekeyAfterBytes;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The request core, shared by both SFTP front ends
// ---------------------------------------------------------------------------------------------

type HandleState =
  | {
      kind: "file";
      path: string;
      node: FileNode;
      read: boolean;
      write: boolean;
      append: boolean;
      /** Bytes this handle's WRITEs have put in so far (what `wholeFilesOnly` checks offsets against). */
      taken: number;
      /** Whether `rekeyAfterBytes` has started this handle's key re-exchange. */
      rekeyed: boolean;
    }
  | { kind: "dir"; path: string; entries: NameOut[]; pos: number };

interface SftpCore {
  request(id: number, req: SftpRequest, send: (reply: Reply) => void): void;
  handleCount(): number;
  /** The most handles this core has had open at once since it was made. */
  handlePeak(): number;
  close(): void;
}

const status = (code: number): Reply => ({ kind: "status", code, message: STATUS_MESSAGE[code] ?? "" });

function bytesReader(buf: Buffer, start: number) {
  let p = start;
  const need = (n: number) => {
    if (p + n > buf.length) throw new Error("short packet");
  };
  const u32 = () => {
    need(4);
    const v = buf.readUInt32BE(p);
    p += 4;
    return v;
  };
  const u64 = () => {
    need(8);
    const v = buf.readUInt32BE(p) * 2 ** 32 + buf.readUInt32BE(p + 4);
    p += 8;
    return v;
  };
  const bytes = () => {
    const n = u32();
    need(n);
    const v = buf.subarray(p, p + n);
    p += n;
    return v;
  };
  const str = () => bytes().toString("utf8");
  const rest = () => {
    const v = buf.subarray(p);
    p = buf.length;
    return v;
  };
  /** SFTPv3 ATTRS; size and mtime are kept (what SETSTAT applies). */
  const attrs = (): { size: number | undefined; mtime: number | undefined } => {
    const flags = u32();
    let size: number | undefined;
    let mtime: number | undefined;
    if (flags & ATTR_SIZE) size = u64();
    if (flags & ATTR_UIDGID) {
      u32();
      u32();
    }
    if (flags & ATTR_PERMISSIONS) u32();
    if (flags & ATTR_ACMODTIME) {
      u32();
      mtime = u32();
    }
    if (flags & ATTR_EXTENDED) {
      const count = u32();
      for (let i = 0; i < count; i++) {
        bytes();
        bytes();
      }
    }
    return { size, mtime };
  };
  return { u32, u64, bytes, str, rest, attrs };
}

function createCore(srv: ServerState, conn: ConnState, user: string): SftpCore {
  const home = `/home/${user}`;
  const handles = new Map<number, HandleState>();
  let handlePeak = 0;
  let nextHandle = 1;
  let closed = false;
  let held: Array<{ send: (reply: Reply) => void; reply: Reply }> = [];
  let backstop: ReturnType<typeof setTimeout> | undefined;

  const abs = (p: string) => normalise(p, home);
  const canWrite = (p: string) => inside(p, home);
  const handleKey = (h: Buffer) => (h.length === 4 ? h.readUInt32BE(0) : -1);
  const handleOf = (h: Buffer) => handles.get(handleKey(h));
  const newHandle = (state: HandleState): Reply => {
    const id = nextHandle++;
    handles.set(id, state);
    if (handles.size > handlePeak) handlePeak = handles.size;
    const handle = Buffer.alloc(4);
    handle.writeUInt32BE(id, 0);
    return { kind: "handle", handle };
  };

  /** Sends the held WRITE acknowledgements, last first. */
  const flushHeld = () => {
    if (backstop !== undefined) clearTimeout(backstop);
    backstop = undefined;
    const batch = held.reverse();
    held = [];
    for (const { send, reply } of batch) send(reply);
  };

  /** What the log and the fault matching see: op name, absolute path(s), offset, length. */
  function describe(req: SftpRequest): { op: string; path?: string; to?: string; offset?: number; length?: number } {
    switch (req.op) {
      case "OPEN":
      case "STAT":
      case "LSTAT":
      case "OPENDIR":
      case "REMOVE":
      case "RMDIR":
      case "REALPATH":
      case "READLINK":
      case "MKDIR":
      case "SETSTAT":
        return { op: req.op, path: abs(req.path) };
      case "RENAME":
      case "SYMLINK":
        return { op: req.op, path: abs(req.path), to: abs(req.to) };
      case "CLOSE":
      case "FSTAT":
      case "READDIR":
      case "FSETSTAT": {
        const h = handleOf(req.handle);
        return h ? { op: req.op, path: h.path } : { op: req.op };
      }
      case "READ":
      case "WRITE": {
        const h = handleOf(req.handle);
        const length = req.op === "READ" ? req.length : req.data.length;
        return h ? { op: req.op, path: h.path, offset: req.offset, length } : { op: req.op, offset: req.offset, length };
      }
      case "EXTENDED": {
        try {
          const r = bytesReader(req.data, 0);
          if (req.name === EXT_POSIX_RENAME) return { op: req.name, path: abs(r.str()), to: abs(r.str()) };
          if (req.name === EXT_FSYNC) {
            const h = handleOf(r.bytes());
            return h ? { op: req.name, path: h.path } : { op: req.name };
          }
        } catch {
          // malformed: logged without a path, answered BAD_MESSAGE by execute
        }
        return { op: req.name };
      }
      case "UNKNOWN":
        return { op: `type-${req.type}` };
    }
  }

  function rename(fromRaw: string, toRaw: string, overwrite: boolean): Reply {
    const from = resolve(srv.nodes, abs(fromRaw), false);
    const to = resolve(srv.nodes, abs(toRaw), false);
    if (from === null || to === null) return status(STATUS.NO_SUCH_FILE);
    const src = srv.nodes.get(from);
    if (!src) return status(STATUS.NO_SUCH_FILE);
    if (!canWrite(from) || !canWrite(to)) return status(STATUS.PERMISSION_DENIED);
    if (srv.nodes.get(parentOf(to))?.kind !== "dir") return status(STATUS.NO_SUCH_FILE);
    // Onto itself: rename(2) (posix-rename) succeeds; OpenSSH's RENAME is link()+unlink(), and
    // link() onto an existing name fails.
    if (from === to) return overwrite ? status(STATUS.OK) : status(STATUS.FAILURE);
    if (src.kind === "dir" && inside(to, from)) return status(STATUS.FAILURE);
    const dst = srv.nodes.get(to);
    if (dst) {
      if (!overwrite) return status(STATUS.FAILURE); // SFTPv3: RENAME never replaces
      if (dst.kind === "dir" && (src.kind !== "dir" || hasChildren(srv.nodes, to))) return status(STATUS.FAILURE);
      if (dst.kind !== "dir" && src.kind === "dir") return status(STATUS.FAILURE);
      srv.nodes.delete(to);
      srv.noMode.delete(to);
    }
    const moves: Array<[string, FsNode]> = [];
    for (const [p, node] of srv.nodes) if (p === from || inside(p, from)) moves.push([p, node]);
    for (const [p] of moves) srv.nodes.delete(p);
    for (const [p, node] of moves) {
      const q = to + p.slice(from.length);
      srv.nodes.set(q, node);
      if (srv.noMode.delete(p)) srv.noMode.add(q);
    }
    return status(STATUS.OK);
  }

  function execute(req: SftpRequest): Reply {
    switch (req.op) {
      case "OPEN": {
        const p = resolve(srv.nodes, abs(req.path), true);
        if (p === null) return status(STATUS.NO_SUCH_FILE);
        const read = (req.flags & OPEN_READ) !== 0;
        const append = (req.flags & OPEN_APPEND) !== 0;
        const write = (req.flags & OPEN_WRITE) !== 0 || append;
        if (!read && !write) return status(STATUS.FAILURE);
        if ((write || req.flags & OPEN_CREAT) && !canWrite(p)) return status(STATUS.PERMISSION_DENIED);
        // Whole files only: no append, and no reopening a file that exists for writing.
        if (write && optionsFor(srv, p).wholeFilesOnly) {
          if (append) return status(STATUS.OP_UNSUPPORTED);
          if (!(req.flags & OPEN_CREAT) && srv.nodes.get(p)?.kind === "file") return status(STATUS.OP_UNSUPPORTED);
        }
        let node = srv.nodes.get(p);
        if (node) {
          if (req.flags & OPEN_CREAT && req.flags & OPEN_EXCL) return status(STATUS.FAILURE);
          if (node.kind !== "file") return status(STATUS.FAILURE);
          if (write && req.flags & OPEN_TRUNC) resize(node, 0);
        } else {
          if (!(req.flags & OPEN_CREAT)) return status(STATUS.NO_SUCH_FILE);
          if (srv.nodes.get(parentOf(p))?.kind !== "dir") return status(STATUS.NO_SUCH_FILE);
          node = { kind: "file", data: Buffer.alloc(0), size: 0, mtime: nowSec() };
          srv.nodes.set(p, node);
        }
        return newHandle({ kind: "file", path: p, node, read, write, append, taken: 0, rekeyed: false });
      }
      case "CLOSE":
        return handles.delete(handleKey(req.handle)) ? status(STATUS.OK) : status(STATUS.FAILURE);
      case "READ": {
        const h = handleOf(req.handle);
        // A handle not opened for reading: read(2) gives EBADF, which OpenSSH answers FAILURE.
        if (h?.kind !== "file" || !h.read) return status(STATUS.FAILURE);
        if (req.offset >= h.node.size) return status(STATUS.EOF);
        let n = Math.min(req.length, h.node.size - req.offset);
        if (n > 1 && optionsFor(srv, h.path).shortReads) n = Math.ceil(n / 2);
        return { kind: "data", data: Buffer.from(h.node.data.subarray(req.offset, req.offset + n)) };
      }
      case "WRITE": {
        const h = handleOf(req.handle);
        if (h?.kind !== "file" || !h.write) return status(STATUS.FAILURE);
        const opts = optionsFor(srv, h.path);
        // Whole files only: each WRITE must start where the handle's bytes so far end.
        if (opts.wholeFilesOnly && req.offset !== h.taken) return status(STATUS.OP_UNSUPPORTED);
        writeAt(h.node, h.append ? h.node.size : req.offset, req.data);
        h.taken += req.data.length;
        if (opts.rekeyAfterBytes > 0 && !h.rekeyed && h.taken >= opts.rekeyAfterBytes) {
          // ssh2 queues what the server sends (this WRITE's answer too) until the exchange ends.
          h.rekeyed = true;
          addLog(srv, conn, { op: "rekey-start", path: h.path });
          conn.ssh?.rekey();
        }
        return status(STATUS.OK);
      }
      case "FSTAT": {
        const h = handleOf(req.handle);
        if (!h) return status(STATUS.FAILURE);
        const node = h.kind === "file" ? h.node : srv.nodes.get(h.path);
        return node ? { kind: "attrs", attrs: attrsOf(node) } : status(STATUS.FAILURE);
      }
      case "STAT":
      case "LSTAT": {
        const p = resolve(srv.nodes, abs(req.path), req.op === "STAT");
        const node = p === null ? undefined : srv.nodes.get(p);
        return node ? { kind: "attrs", attrs: attrsOf(node) } : status(STATUS.NO_SUCH_FILE);
      }
      case "SETSTAT": {
        const p = resolve(srv.nodes, abs(req.path), true);
        const node = p === null ? undefined : srv.nodes.get(p);
        if (p === null || !node) return status(STATUS.NO_SUCH_FILE);
        if (!canWrite(p)) return status(STATUS.PERMISSION_DENIED);
        if (req.size !== undefined) {
          if (node.kind !== "file") return status(STATUS.FAILURE); // truncate(2) on a folder: EISDIR
          resize(node, req.size);
        }
        if (req.mtime !== undefined) node.mtime = req.mtime;
        return status(STATUS.OK);
      }
      case "OPENDIR": {
        const p = resolve(srv.nodes, abs(req.path), true);
        const node = p === null ? undefined : srv.nodes.get(p);
        if (p === null || !node) return status(STATUS.NO_SUCH_FILE);
        if (node.kind !== "dir") return status(STATUS.FAILURE);
        const entries: NameOut[] = [];
        const add = (name: string, n: FsNode, noMode: boolean) => {
          const a = attrsOf(n, noMode);
          entries.push({ filename: name, longname: longname(name, a, user), attrs: a });
        };
        add(".", node, false);
        add("..", srv.nodes.get(parentOf(p)) ?? node, false);
        // The folder's own order: creation order (Map order), not sorted.
        for (const [c, child] of srv.nodes) {
          if (!inside(c, p) || c.slice(p === "/" ? 1 : p.length + 1).includes("/")) continue;
          add(c.slice(c.lastIndexOf("/") + 1), child, srv.noMode.has(c));
        }
        return newHandle({ kind: "dir", path: p, entries, pos: 0 });
      }
      case "READDIR": {
        const h = handleOf(req.handle);
        if (h?.kind !== "dir") return status(STATUS.FAILURE);
        if (h.pos >= h.entries.length) return status(STATUS.EOF);
        const names = h.entries.slice(h.pos, h.pos + READDIR_PAGE);
        h.pos += names.length;
        return { kind: "name", names };
      }
      case "MKDIR": {
        const p = resolve(srv.nodes, abs(req.path), false);
        if (p === null) return status(STATUS.NO_SUCH_FILE);
        if (!canWrite(p)) return status(STATUS.PERMISSION_DENIED);
        if (srv.nodes.has(p)) return status(STATUS.FAILURE);
        if (srv.nodes.get(parentOf(p))?.kind !== "dir") return status(STATUS.NO_SUCH_FILE);
        srv.nodes.set(p, { kind: "dir", mtime: nowSec() });
        return status(STATUS.OK);
      }
      case "RMDIR": {
        const p = resolve(srv.nodes, abs(req.path), false);
        const node = p === null ? undefined : srv.nodes.get(p);
        if (p === null || !node) return status(STATUS.NO_SUCH_FILE);
        if (!canWrite(p)) return status(STATUS.PERMISSION_DENIED);
        if (node.kind !== "dir" || hasChildren(srv.nodes, p)) return status(STATUS.FAILURE);
        srv.nodes.delete(p);
        srv.noMode.delete(p);
        return status(STATUS.OK);
      }
      case "REMOVE": {
        const p = resolve(srv.nodes, abs(req.path), false);
        const node = p === null ? undefined : srv.nodes.get(p);
        if (p === null || !node) return status(STATUS.NO_SUCH_FILE);
        if (!canWrite(p)) return status(STATUS.PERMISSION_DENIED);
        if (node.kind === "dir") return status(STATUS.FAILURE);
        srv.nodes.delete(p);
        srv.noMode.delete(p);
        return status(STATUS.OK);
      }
      case "RENAME":
        return rename(req.path, req.to, false);
      case "REALPATH": {
        const p = abs(req.path);
        const r = resolve(srv.nodes, p, true) ?? p;
        return { kind: "name", names: [{ filename: r, longname: r, attrs: {} }] };
      }
      case "READLINK": {
        const p = resolve(srv.nodes, abs(req.path), false);
        const node = p === null ? undefined : srv.nodes.get(p);
        if (!node) return status(STATUS.NO_SUCH_FILE);
        if (node.kind !== "link") return status(STATUS.FAILURE);
        return { kind: "name", names: [{ filename: node.target, longname: node.target, attrs: {} }] };
      }
      case "EXTENDED": {
        if (!srv.extensions) return status(STATUS.OP_UNSUPPORTED);
        try {
          const r = bytesReader(req.data, 0);
          if (req.name === EXT_POSIX_RENAME) {
            const from = r.str();
            return rename(from, r.str(), true);
          }
          if (req.name === EXT_FSYNC) return handleOf(r.bytes())?.kind === "file" ? status(STATUS.OK) : status(STATUS.FAILURE);
        } catch {
          return status(STATUS.BAD_MESSAGE);
        }
        return status(STATUS.OP_UNSUPPORTED);
      }
      case "FSETSTAT":
      case "SYMLINK":
      case "UNKNOWN":
        return status(STATUS.OP_UNSUPPORTED);
    }
  }

  const core: SftpCore = {
    request(_id, req, send) {
      if (closed) return;
      const d = describe(req);
      addLog(srv, conn, d);
      const fault = takeFault(srv, conn, d.op, d.path, d.op === "READ" || d.op === "WRITE" ? (d.length ?? 0) : 0);
      if (fault) {
        if (fault.action === "drop") {
          conn.socket.destroy();
          return;
        }
        if (fault.action === "stall") return;
        send(status(fault.action));
        return;
      }
      const reply = execute(req);
      const batch = req.op === "WRITE" ? optionsFor(srv, d.path).reverseBatch : 0;
      if (batch >= 2 && reply.kind === "status" && reply.code === STATUS.OK) {
        held.push({ send, reply });
        if (held.length >= batch) flushHeld();
        else if (backstop === undefined) {
          backstop = setTimeout(flushHeld, REVERSE_ACK_BACKSTOP_MS);
          backstop.unref();
        }
        return;
      }
      send(reply);
    },
    handleCount: () => handles.size,
    handlePeak: () => handlePeak,
    close() {
      if (closed) return;
      closed = true;
      if (backstop !== undefined) clearTimeout(backstop);
      held = [];
      handles.clear();
      conn.cores.delete(core);
    },
  };
  return core;
}

// ---------------------------------------------------------------------------------------------
// Front end 1: ssh2's own server-side SFTP (plain, gcm)
// ---------------------------------------------------------------------------------------------

function sendSsh2(sftp: SFTPWrapper, id: number, reply: Reply): void {
  try {
    switch (reply.kind) {
      case "status":
        sftp.status(id, reply.code, reply.message);
        break;
      case "handle":
        sftp.handle(id, reply.handle);
        break;
      case "data":
        sftp.data(id, reply.data);
        break;
      // ssh2 encodes only the attribute fields that are present (attrsToBytes), so a name
      // without `mode` goes out without permission bits.
      case "name":
        sftp.name(id, reply.names as unknown as FileEntry[]);
        break;
      case "attrs":
        sftp.attrs(id, reply.attrs as unknown as Attributes);
        break;
    }
  } catch {
    // the channel is gone; nothing to answer
  }
}

function serveSsh2Sftp(sftp: SFTPWrapper, core: SftpCore): void {
  const on = (id: number, req: SftpRequest) => core.request(id, req, (reply) => sendSsh2(sftp, id, reply));
  const num = (v: unknown) => (typeof v === "number" ? v : undefined);
  sftp
    .on("OPEN", (id: number, path: string, flags: number) => on(id, { op: "OPEN", path, flags }))
    .on("CLOSE", (id: number, handle: Buffer) => on(id, { op: "CLOSE", handle }))
    .on("READ", (id: number, handle: Buffer, offset: number, length: number) => on(id, { op: "READ", handle, offset, length }))
    .on("WRITE", (id: number, handle: Buffer, offset: number, data: Buffer) => on(id, { op: "WRITE", handle, offset, data }))
    .on("FSTAT", (id: number, handle: Buffer) => on(id, { op: "FSTAT", handle }))
    .on("FSETSTAT", (id: number, handle: Buffer) => on(id, { op: "FSETSTAT", handle }))
    .on("STAT", (id: number, path: string) => on(id, { op: "STAT", path }))
    .on("LSTAT", (id: number, path: string) => on(id, { op: "LSTAT", path }))
    // ssh2's readAttrs leaves a field undefined when its flag is absent.
    .on("SETSTAT", (id: number, path: string, attrs: Attributes) =>
      on(id, { op: "SETSTAT", path, size: num(attrs.size), mtime: num(attrs.mtime) }),
    )
    .on("OPENDIR", (id: number, path: string) => on(id, { op: "OPENDIR", path }))
    .on("READDIR", (id: number, handle: Buffer) => on(id, { op: "READDIR", handle }))
    .on("MKDIR", (id: number, path: string) => on(id, { op: "MKDIR", path }))
    .on("RMDIR", (id: number, path: string) => on(id, { op: "RMDIR", path }))
    .on("REMOVE", (id: number, path: string) => on(id, { op: "REMOVE", path }))
    .on("RENAME", (id: number, path: string, to: string) => on(id, { op: "RENAME", path, to }))
    .on("REALPATH", (id: number, path: string) => on(id, { op: "REALPATH", path }))
    .on("READLINK", (id: number, path: string) => on(id, { op: "READLINK", path }))
    .on("SYMLINK", (id: number, path: string, to: string) => on(id, { op: "SYMLINK", path, to }))
    .on("EXTENDED", (id: number, name: string, data: Buffer | undefined) =>
      on(id, { op: "EXTENDED", name, data: data ?? Buffer.alloc(0) }),
    )
    .on("close", () => core.close())
    .on("end", () => core.close());
}

// ---------------------------------------------------------------------------------------------
// Front end 2: our own SFTPv3 over the raw subsystem channel (main)
// ---------------------------------------------------------------------------------------------

const FXP_INIT = 1;
const FXP_VERSION = 2;
const FXP = {
  OPEN: 3,
  CLOSE: 4,
  READ: 5,
  WRITE: 6,
  LSTAT: 7,
  FSTAT: 8,
  SETSTAT: 9,
  FSETSTAT: 10,
  OPENDIR: 11,
  READDIR: 12,
  REMOVE: 13,
  MKDIR: 14,
  RMDIR: 15,
  REALPATH: 16,
  STAT: 17,
  RENAME: 18,
  READLINK: 19,
  SYMLINK: 20,
  EXTENDED: 200,
} as const;
const FXP_STATUS = 101;
const FXP_HANDLE = 102;
const FXP_DATA = 103;
const FXP_NAME = 104;
const FXP_ATTRS = 105;

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}
function u64(n: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeUInt32BE(Math.floor(n / 2 ** 32) >>> 0, 0);
  b.writeUInt32BE(n >>> 0, 4);
  return b;
}
function sshString(v: Buffer | string): Buffer {
  const b = typeof v === "string" ? Buffer.from(v, "utf8") : v;
  return Buffer.concat([u32(b.length), b]);
}
function encodeAttrs(a: OutAttrs): Buffer {
  let flags = 0;
  const parts: Buffer[] = [];
  if (a.size !== undefined) {
    flags |= ATTR_SIZE;
    parts.push(u64(a.size));
  }
  if (a.uid !== undefined && a.gid !== undefined) {
    flags |= ATTR_UIDGID;
    parts.push(u32(a.uid), u32(a.gid));
  }
  if (a.mode !== undefined) {
    flags |= ATTR_PERMISSIONS;
    parts.push(u32(a.mode));
  }
  if (a.atime !== undefined && a.mtime !== undefined) {
    flags |= ATTR_ACMODTIME;
    parts.push(u32(a.atime), u32(a.mtime));
  }
  return Buffer.concat([u32(flags), ...parts]);
}
function packet(type: number, parts: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from([type]), ...parts]);
  return Buffer.concat([u32(body.length), body]);
}
function encodeReply(id: number, reply: Reply): Buffer {
  switch (reply.kind) {
    case "status":
      return packet(FXP_STATUS, [u32(id), u32(reply.code), sshString(reply.message), sshString("")]);
    case "handle":
      return packet(FXP_HANDLE, [u32(id), sshString(reply.handle)]);
    case "data":
      return packet(FXP_DATA, [u32(id), sshString(reply.data)]);
    case "name":
      return packet(FXP_NAME, [
        u32(id),
        u32(reply.names.length),
        ...reply.names.flatMap((n) => [sshString(n.filename), sshString(n.longname), encodeAttrs(n.attrs)]),
      ]);
    case "attrs":
      return packet(FXP_ATTRS, [u32(id), encodeAttrs(reply.attrs)]);
  }
}

/** The VERSION packet `main` answers INIT with: version 3 and the two extensions, data "1". */
const OWN_VERSION_PACKET = packet(FXP_VERSION, [
  u32(3),
  sshString(EXT_POSIX_RENAME),
  sshString("1"),
  sshString(EXT_FSYNC),
  sshString("1"),
]);

function parseRequest(type: number, r: ReturnType<typeof bytesReader>): SftpRequest {
  switch (type) {
    case FXP.OPEN: {
      const path = r.str();
      const flags = r.u32();
      r.attrs();
      return { op: "OPEN", path, flags };
    }
    case FXP.CLOSE:
      return { op: "CLOSE", handle: r.bytes() };
    case FXP.READ: {
      const handle = r.bytes();
      const offset = r.u64();
      return { op: "READ", handle, offset, length: r.u32() };
    }
    case FXP.WRITE: {
      const handle = r.bytes();
      const offset = r.u64();
      return { op: "WRITE", handle, offset, data: r.bytes() };
    }
    case FXP.LSTAT:
      return { op: "LSTAT", path: r.str() };
    case FXP.FSTAT:
      return { op: "FSTAT", handle: r.bytes() };
    case FXP.SETSTAT: {
      const path = r.str();
      const { size, mtime } = r.attrs();
      return { op: "SETSTAT", path, size, mtime };
    }
    case FXP.FSETSTAT:
      return { op: "FSETSTAT", handle: r.bytes() };
    case FXP.OPENDIR:
      return { op: "OPENDIR", path: r.str() };
    case FXP.READDIR:
      return { op: "READDIR", handle: r.bytes() };
    case FXP.REMOVE:
      return { op: "REMOVE", path: r.str() };
    case FXP.MKDIR: {
      const path = r.str();
      r.attrs();
      return { op: "MKDIR", path };
    }
    case FXP.RMDIR:
      return { op: "RMDIR", path: r.str() };
    case FXP.REALPATH:
      return { op: "REALPATH", path: r.str() };
    case FXP.STAT:
      return { op: "STAT", path: r.str() };
    case FXP.RENAME: {
      const path = r.str();
      return { op: "RENAME", path, to: r.str() };
    }
    case FXP.READLINK:
      return { op: "READLINK", path: r.str() };
    case FXP.SYMLINK: {
      const path = r.str();
      return { op: "SYMLINK", path, to: r.str() };
    }
    case FXP.EXTENDED: {
      const name = r.str();
      return { op: "EXTENDED", name, data: r.rest() };
    }
    default:
      return { op: "UNKNOWN", type };
  }
}

function serveOwnSftp(channel: ServerChannel, core: SftpCore): void {
  let pending: Buffer = Buffer.alloc(0);
  let ready = false;
  const send = (b: Buffer) => {
    if (!channel.destroyed && channel.writable) channel.write(b);
  };
  const fail = () => {
    core.close();
    channel.destroy();
  };
  const onPacket = (pkt: Buffer) => {
    const type = pkt[0] ?? 0;
    if (!ready) {
      if (type !== FXP_INIT) return fail();
      ready = true;
      send(OWN_VERSION_PACKET);
      return;
    }
    if (type === FXP_INIT) return fail();
    const r = bytesReader(pkt, 1);
    let id: number;
    try {
      id = r.u32();
    } catch {
      return fail();
    }
    let req: SftpRequest;
    try {
      req = parseRequest(type, r);
    } catch {
      send(encodeReply(id, status(STATUS.BAD_MESSAGE)));
      return;
    }
    core.request(id, req, (reply) => send(encodeReply(id, reply)));
  };
  channel.on("data", (chunk: Buffer) => {
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    while (pending.length >= 4) {
      const len = pending.readUInt32BE(0);
      if (len === 0 || len > MAX_PACKET) return fail();
      if (pending.length < 4 + len) break;
      const pkt = pending.subarray(4, 4 + len);
      pending = pending.subarray(4 + len);
      onPacket(pkt);
    }
  });
  channel.on("error", () => undefined);
  channel.on("close", () => core.close());
  channel.on("end", () => core.close());
}

// ---------------------------------------------------------------------------------------------
// SSH: listeners, sockets, login, sessions
// ---------------------------------------------------------------------------------------------

interface AcceptedKey {
  blob: Buffer;
  parsed: ParsedKey;
}

function parsePrivate(pem: string, passphrase?: string): ParsedKey {
  const k = utils.parseKey(pem, passphrase);
  if (k instanceof Error) throw k;
  return Array.isArray(k) ? (k[0] as ParsedKey) : k;
}

function sameBytes(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

function fingerprint(key: ParsedKey): string {
  return `SHA256:${createHash("sha256").update(key.getPublicSSH()).digest("base64").replace(/=+$/, "")}`;
}

function authenticate(srv: ServerState, conn: ConnState, ctx: AuthContext): void {
  const fault = takeFault(srv, conn, "auth", undefined, 0);
  if (fault) {
    const stall = fault.action === "stall";
    addLog(srv, conn, { op: `auth:${ctx.method}:${stall ? "stalled" : "dropped"}`, user: ctx.username });
    if (!stall) conn.socket.destroy();
    return;
  }
  let ok = false;
  if (ctx.method === "password") {
    ok =
      ctx.username === FAKE_SFTP_PASSWORD_USER &&
      sameBytes(Buffer.from(ctx.password, "utf8"), Buffer.from(FAKE_SFTP_PASSWORD, "utf8"));
  } else if (ctx.method === "publickey") {
    const blob = ctx.key.data;
    const key = ctx.username === FAKE_SFTP_KEY_USER ? srv.accepted.find((k) => sameBytes(k.blob, blob)) : undefined;
    if (key && ctx.signature === undefined) {
      ctx.accept(); // "would this key do?": PK_OK; the signed request that follows is the login
      return;
    }
    ok =
      key !== undefined &&
      ctx.signature !== undefined &&
      ctx.blob !== undefined &&
      key.parsed.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true;
  }
  addLog(srv, conn, { op: `auth:${ctx.method}:${ok ? "ok" : "fail"}`, user: ctx.username });
  if (ok) {
    conn.user = ctx.username;
    ctx.accept();
  } else {
    ctx.reject(["password", "publickey"]);
  }
}

function onSshConnection(srv: ServerState, conn: ConnState, client: Connection): void {
  conn.ssh = client;
  client.on("error", () => undefined);
  client.on("rekey", () => addLog(srv, conn, { op: "rekey" }));
  client.on("handshake", (n) => {
    conn.handshake = true;
    addLog(srv, conn, {
      op: "handshake",
      detail: { kex: n.kex, serverHostKey: n.serverHostKey, cipher: n.cs.cipher, mac: n.cs.mac },
    });
  });
  client.on("authentication", (ctx) => authenticate(srv, conn, ctx));
  client.on("ready", () => {
    client.on("session", (accept) => {
      const session = accept();
      const user = conn.user ?? FAKE_SFTP_PASSWORD_USER;
      const core = () => {
        const c = createCore(srv, conn, user);
        conn.cores.add(c);
        return c;
      };
      if (srv.implementation === "own") {
        // No `sftp` listener: ssh2 then emits `subsystem` and accept() returns the raw channel.
        session.on("subsystem", (acceptSub, reject, sub) => {
          if (sub.name !== "sftp") return reject();
          serveOwnSftp(acceptSub(), core());
        });
      } else {
        session.on("sftp", (acceptSftp) => serveSsh2Sftp(acceptSftp(), core()));
      }
    });
  });
}

/**
 * A port on 127.0.0.1 for `srv`, tagged or the shared one. Each listener has its own ssh2
 * `Server`, so the remote port that matches ssh2's `connection` event to our socket record is
 * unique within it.
 */
async function openListener(
  srv: ServerState,
  tag: string | undefined,
  ssh: InstanceType<typeof SshServer> = new SshServer(srv.sshConfig),
): Promise<Listener> {
  const byPort = new Map<number, ConnState>();
  ssh.on("connection", (client, info: ClientInfo) => {
    const conn = byPort.get(info.port);
    if (!conn) {
      client.on("error", () => undefined);
      client.end();
      return;
    }
    onSshConnection(srv, conn, client);
  });
  const tcp = createServer((socket: Socket) => {
    socket.unref();
    socket.on("error", () => undefined);
    const conn: ConnState = {
      id: ++srv.nextConn,
      tag,
      socket,
      injected: false,
      handshake: false,
      user: undefined,
      cores: new Set(),
      ssh: undefined,
    };
    const port = socket.remotePort;
    srv.conns.add(conn);
    addLog(srv, conn, { op: "connect" });
    socket.once("close", () => {
      if (conn.injected && !conn.handshake) addLog(srv, conn, { op: "kex-failed" });
      addLog(srv, conn, { op: "close" });
      for (const c of [...conn.cores]) c.close();
      srv.conns.delete(conn);
      if (port !== undefined && byPort.get(port) === conn) byPort.delete(port);
    });
    const fault = takeFault(srv, conn, "connect", undefined, 0);
    if (fault?.action === "stall") {
      // Read and discard: a socket nobody reads never sees the client's FIN, so it would never
      // close (and never log `close`) after the client gives up.
      socket.resume();
      return;
    }
    if (fault || port === undefined) {
      socket.destroy();
      return;
    }
    conn.injected = true;
    byPort.set(port, conn);
    ssh.injectSocket(socket);
  });
  await new Promise<void>((resolveListen, reject) => {
    tcp.once("error", reject);
    tcp.listen(0, HOST, () => resolveListen());
  });
  tcp.unref();
  return { tag, tcp, port: (tcp.address() as AddressInfo).port };
}

function closeListener(srv: ServerState, listener: Listener): Promise<void> {
  for (const c of srv.conns) if (c.tag === listener.tag) c.socket.destroy();
  return new Promise((done) => listener.tcp.close(() => done()));
}

// ---------------------------------------------------------------------------------------------
// Control API
// ---------------------------------------------------------------------------------------------

function bad(message: string, code = 400): Response {
  return Response.json({ error: message }, { status: code });
}

const isAbsPath = (v: unknown): v is string => typeof v === "string" && v.startsWith("/");
const isTag = (v: unknown): v is string => typeof v === "string" && TAG_PATTERN.test(v);

function mkdirs(srv: ServerState, dir: string): boolean {
  if (dir === "/") return true;
  const node = srv.nodes.get(dir);
  if (node) return node.kind === "dir";
  if (!mkdirs(srv, parentOf(dir))) return false;
  srv.nodes.set(dir, { kind: "dir", mtime: nowSec() });
  return true;
}

async function listen(srv: ServerState, body: Record<string, unknown>): Promise<Response> {
  let tag: string;
  if (body.tag === undefined) {
    do tag = `${srv.name}-${++srv.nextTag}`;
    while (srv.tagged.has(tag));
  } else if (isTag(body.tag)) {
    tag = body.tag;
  } else {
    return bad("tag must be 1-64 characters of A-Z a-z 0-9 . _ -");
  }
  if (srv.tagged.has(tag)) return bad(`tag ${tag} is in use`);
  const custom = listenerServer(srv, body);
  if (typeof custom === "string") return bad(custom);
  const listener = await openListener(srv, tag, custom?.ssh);
  srv.tagged.set(tag, listener);
  return Response.json({ port: listener.port, tag, ...(custom?.hostKeys !== undefined ? { hostKeys: custom.hostKeys } : {}) });
}

const LISTENER_KEX_RULE = "kex must be a non-empty array of at most 20 distinct key exchange names";
const LISTENER_HOST_KEYS_RULE =
  'hostKeys must be a non-empty array of distinct kinds of "ed25519", "ecdsa256", "ecdsa384", "ecdsa521", "rsa", "rsa1024", at most one of them RSA';
const LISTENER_REFUSED = "ssh2 refused the listener's kex or hostKeys";

const isHostKeyKind = (v: unknown): v is FakeSftpHostKeyKind =>
  typeof v === "string" && (FAKE_SFTP_HOST_KEY_KINDS as readonly string[]).includes(v);
const isDistinct = (list: readonly unknown[]) => new Set(list).size === list.length;

/**
 * The ssh2 server of a listener opened with `kex` and/or `hostKeys` (POST /__listener), with the
 * `hostKeys` answer; undefined when neither option was sent (the listener is built as the shared
 * port is); a fixed message when an option is bad or ssh2 refuses it. Built before any port opens.
 */
function listenerServer(
  srv: ServerState,
  body: Record<string, unknown>,
): { ssh: InstanceType<typeof SshServer>; hostKeys: Array<{ type: string; sha256: string }> | undefined } | string | undefined {
  const { kex, hostKeys } = body;
  if (kex === undefined && hostKeys === undefined) return undefined;
  let sshConfig: ServerConfig = srv.sshConfig;
  if (kex !== undefined) {
    if (!Array.isArray(kex) || kex.length === 0 || kex.length > 20 || !kex.every((k) => typeof k === "string" && k !== "") || !isDistinct(kex)) {
      return LISTENER_KEX_RULE;
    }
    sshConfig = { ...sshConfig, algorithms: { ...(sshConfig.algorithms ?? {}), kex: [...kex] as KexAlgorithm[] } };
    try {
      // Checked with the server's own keys first, so a refused name costs no host-key generation.
      new SshServer(sshConfig);
    } catch {
      return LISTENER_REFUSED;
    }
  }
  let answer: Array<{ type: string; sha256: string }> | undefined;
  if (hostKeys !== undefined) {
    if (
      !Array.isArray(hostKeys) ||
      hostKeys.length === 0 ||
      !hostKeys.every(isHostKeyKind) ||
      !isDistinct(hostKeys) ||
      hostKeys.filter((k) => k === "rsa" || k === "rsa1024").length > 1
    ) {
      return LISTENER_HOST_KEYS_RULE;
    }
    const made = hostKeys.map((kind) => listenerHostKey(srv, kind));
    sshConfig = { ...sshConfig, hostKeys: made.map((k) => k.pem) };
    answer = made.map((k) => ({ type: k.parsed.type, sha256: fingerprint(k.parsed) }));
  }
  try {
    return { ssh: new SshServer(sshConfig), hostKeys: answer };
  } catch {
    return LISTENER_REFUSED; // an unsupported name ("Unsupported algorithm: …") or a key it cannot use
  }
}

/** `srv`'s host key of `kind` for listeners, generated on first use and then kept. */
function listenerHostKey(srv: ServerState, kind: FakeSftpHostKeyKind): { pem: string; parsed: ParsedKey } {
  let key = srv.listenerHostKeys.get(kind);
  if (key === undefined) {
    key = generateHostKey(kind);
    srv.listenerHostKeys.set(kind, key);
  }
  return key;
}

async function unlisten(srv: ServerState, body: Record<string, unknown>): Promise<Response> {
  const listener = isTag(body.tag) ? srv.tagged.get(body.tag) : undefined;
  if (!listener || listener.tag === undefined) return bad("no listener with that tag", 404);
  srv.tagged.delete(listener.tag);
  await closeListener(srv, listener);
  return Response.json({ ok: true });
}

function reset(srv: ServerState, body: Record<string, unknown>): Response {
  if (body.all === true) {
    srv.nodes = baseTree();
    srv.noMode.clear();
    srv.faults = [];
    srv.options = [];
    return Response.json({ ok: true });
  }
  const { pathPrefix: prefix, tag } = body;
  if (tag !== undefined && !isTag(tag)) return bad("tag must be 1-64 characters of A-Z a-z 0-9 . _ -");
  if (prefix !== undefined && (!isAbsPath(prefix) || prefix === "/")) {
    return bad("pathPrefix must be an absolute path other than /");
  }
  if (prefix === undefined && tag === undefined) {
    return bad("unscoped /__reset refused on a shared fake: send { pathPrefix } and/or { tag }, or { all: true }");
  }
  if (isTag(tag)) srv.faults = srv.faults.filter((f) => f.tag !== tag);
  if (isAbsPath(prefix)) {
    const matches = (p: string) => isUnder(p, prefix) || withoutSlash(p) === withoutSlash(prefix);
    for (const p of [...srv.nodes.keys()]) if (isUnder(p, prefix) && !BASE_DIRS.includes(p)) srv.nodes.delete(p);
    for (const p of [...srv.noMode]) if (isUnder(p, prefix)) srv.noMode.delete(p);
    srv.faults = srv.faults.filter((f) => f.op === "connect" || f.op === "auth" || !matches(f.pathPrefix));
    srv.options = srv.options.filter((o) => !matches(o.pathPrefix));
  }
  return Response.json({ ok: true });
}

function dump(srv: ServerState, prefix: string): Response {
  const files: Array<{ path: string; size: number; sha256: string; mtime: number }> = [];
  const dirs: string[] = [];
  const links: Array<{ path: string; target: string }> = [];
  const special: string[] = [];
  for (const p of [...srv.nodes.keys()].sort()) {
    if (!isUnder(p, prefix)) continue;
    const node = srv.nodes.get(p)!;
    if (node.kind === "file") {
      const sha256 = createHash("sha256").update(node.data.subarray(0, node.size)).digest("hex");
      files.push({ path: p, size: node.size, sha256, mtime: node.mtime });
    } else if (node.kind === "dir") dirs.push(p);
    else if (node.kind === "link") links.push({ path: p, target: node.target });
    else special.push(p);
  }
  return Response.json({ files, dirs, links, special });
}

function seed(srv: ServerState, body: Record<string, unknown>): Response {
  const list = (key: string): unknown[] => {
    const v = body[key];
    return Array.isArray(v) ? v : [];
  };
  const place = (raw: string, node: FsNode): string | null => {
    const p = normalise(raw, "/");
    if (p === "/" || !mkdirs(srv, parentOf(p))) return null;
    srv.nodes.set(p, node);
    return p;
  };
  for (const f of list("files")) {
    const o = (f ?? {}) as Record<string, unknown>;
    if (!isAbsPath(o.path)) return bad("files[].path must be an absolute path");
    let data: Buffer;
    if (typeof o.base64 === "string") data = Buffer.from(o.base64, "base64");
    else if (typeof o.size === "number" && Number.isInteger(o.size) && o.size >= 0 && typeof o.seed === "number") {
      data = seededBytes(o.size, o.seed);
    } else return bad("files[] needs base64, or size and seed");
    const mtime = typeof o.mtime === "number" ? Math.floor(o.mtime) : nowSec();
    if (place(o.path, { kind: "file", data, size: data.length, mtime }) === null) return bad(`cannot place ${o.path}`);
  }
  for (const d of list("dirs")) {
    if (!isAbsPath(d) || !mkdirs(srv, normalise(d, "/"))) return bad("dirs[] must be absolute folder paths");
  }
  for (const l of list("links")) {
    const o = (l ?? {}) as Record<string, unknown>;
    if (!isAbsPath(o.path) || typeof o.target !== "string") return bad("links[] needs path and target");
    if (place(o.path, { kind: "link", target: o.target, mtime: nowSec() }) === null) return bad(`cannot place ${o.path}`);
  }
  for (const s of list("special")) {
    if (!isAbsPath(s)) return bad("special[] must be absolute paths");
    if (place(s, { kind: "special", mtime: nowSec() }) === null) return bad(`cannot place ${s}`);
  }
  for (const n of list("noMode")) {
    if (!isAbsPath(n)) return bad("noMode[] must be absolute paths");
    srv.noMode.add(normalise(n, "/"));
  }
  return Response.json({ ok: true });
}

const STATUS_BY_NAME: Record<string, number> = { ...STATUS };

function addFault(srv: ServerState, body: Record<string, unknown>): Response {
  const { pathPrefix, op, times, afterBytes, tag } = body;
  let action: FaultAction;
  const s = body.status;
  if (s === "drop" || s === "stall") action = s;
  else if (typeof s === "number" && Number.isInteger(s) && s >= 0 && s <= 8) action = s;
  else if (typeof s === "string" && STATUS_BY_NAME[s] !== undefined) action = STATUS_BY_NAME[s]!;
  else return bad('status must be a status code (0-8 or its name), "drop" or "stall"');
  if (typeof op !== "string" || op === "") return bad("op is required");
  if (tag !== undefined && !isTag(tag)) return bad("tag must be 1-64 characters of A-Z a-z 0-9 . _ -");
  if ((op === "connect" || op === "auth") && tag === undefined) {
    return bad(`a "${op}" fault needs the tag of a listener (POST /__listener): the shared port serves every test file`);
  }
  if (op !== "connect" && op !== "auth" && !isAbsPath(pathPrefix)) return bad("pathPrefix must be an absolute path");
  if (times !== undefined && (typeof times !== "number" || !Number.isInteger(times) || times < 1)) return bad("times must be a positive integer");
  if (afterBytes !== undefined && (typeof afterBytes !== "number" || afterBytes < 0)) return bad("afterBytes must be a number >= 0");
  srv.faults.push({
    pathPrefix: typeof pathPrefix === "string" ? pathPrefix : "",
    op,
    action,
    times: typeof times === "number" ? times : 1,
    afterBytes: typeof afterBytes === "number" ? afterBytes : undefined,
    tag: isTag(tag) ? tag : undefined,
    seen: 0,
  });
  return Response.json({ ok: true });
}

function addOptions(srv: ServerState, body: Record<string, unknown>): Response {
  const { pathPrefix, shortReads, reverseWriteAcks, wholeFilesOnly, rekeyAfterBytes } = body;
  if (!isAbsPath(pathPrefix)) return bad("pathPrefix must be an absolute path");
  if (shortReads !== undefined && typeof shortReads !== "boolean") return bad("shortReads must be a boolean");
  if (wholeFilesOnly !== undefined && typeof wholeFilesOnly !== "boolean") return bad("wholeFilesOnly must be a boolean");
  let rekeyBytes: number | undefined;
  if (rekeyAfterBytes === false) rekeyBytes = 0;
  else if (rekeyAfterBytes !== undefined) {
    if (typeof rekeyAfterBytes !== "number" || !Number.isInteger(rekeyAfterBytes) || rekeyAfterBytes < 1) {
      return bad("rekeyAfterBytes must be an integer n >= 1, or false");
    }
    rekeyBytes = rekeyAfterBytes;
  }
  let reverseBatch: number | undefined;
  if (reverseWriteAcks === false) reverseBatch = 0;
  else if (reverseWriteAcks !== undefined) {
    const batch = (reverseWriteAcks as { batch?: unknown } | null)?.batch;
    if (typeof reverseWriteAcks !== "object" || typeof batch !== "number" || !Number.isInteger(batch) || batch < 2) {
      return bad("reverseWriteAcks must be { batch: n } with an integer n >= 2, or false");
    }
    reverseBatch = batch;
  }
  srv.options.push({
    pathPrefix,
    shortReads: typeof shortReads === "boolean" ? shortReads : undefined,
    reverseBatch,
    wholeFilesOnly: typeof wholeFilesOnly === "boolean" ? wholeFilesOnly : undefined,
    rekeyAfterBytes: rekeyBytes,
  });
  return Response.json({ ok: true });
}

function readLog(srv: ServerState, q: URLSearchParams): Response {
  const prefix = q.get("prefix");
  const tag = q.get("tag");
  const since = Number(q.get("since") ?? "0") || 0;
  const connParam = q.get("conn");
  const conns = connParam ? new Set(connParam.split(",").map((s) => Number(s))) : null;
  const out = srv.log.filter((e) => {
    if (e.seq <= since) return false;
    if (conns && !conns.has(e.conn)) return false;
    if (tag && e.tag !== tag) return false;
    if (prefix && e.path !== undefined && !isUnder(e.path, prefix) && !(e.to !== undefined && isUnder(e.to, prefix))) return false;
    return true;
  });
  return Response.json(out);
}

function stats(srv: ServerState, q: URLSearchParams): Response {
  const tag = q.get("tag");
  const listener = tag ? srv.tagged.get(tag) : srv.shared;
  if (!listener) return bad("no listener with that tag", 404);
  let openConnections = 0;
  let openHandles = 0;
  let peakHandles = 0;
  for (const c of srv.conns) {
    if (tag && c.tag !== tag) continue;
    openConnections++;
    let peak = 0;
    for (const core of c.cores) {
      openHandles += core.handleCount();
      peak += core.handlePeak();
    }
    peakHandles = Math.max(peakHandles, peak);
  }
  return Response.json({
    openConnections,
    openHandles,
    peakHandles,
    implementation: srv.implementation,
    address: (listener.tcp.address() as AddressInfo).address,
    port: listener.port,
  });
}

async function control(servers: Record<FakeSftpServerName, ServerState>, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const m = /^\/(main|plain|gcm)\/(__\w+)$/.exec(url.pathname);
  if (!m) return bad(`no such control endpoint: ${url.pathname}`, 404);
  const srv = servers[m[1] as FakeSftpServerName];
  const endpoint = m[2];
  const method = request.method.toUpperCase();
  let body: Record<string, unknown> = {};
  if (method === "POST") {
    const text = await request.text();
    try {
      const parsed: unknown = text.trim() === "" ? {} : JSON.parse(text);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return bad("body must be a JSON object");
      body = parsed as Record<string, unknown>;
    } catch {
      return bad("body must be JSON");
    }
  }
  switch (`${method} ${endpoint}`) {
    case "POST __listener":
      return listen(srv, body);
    case "POST __unlisten":
      return unlisten(srv, body);
    case "POST __reset":
      return reset(srv, body);
    case "GET __dump":
      return dump(srv, url.searchParams.get("prefix") ?? "/");
    case "POST __seed":
      return seed(srv, body);
    case "POST __fault":
      return addFault(srv, body);
    case "POST __options":
      return addOptions(srv, body);
    case "GET __log":
      return readLog(srv, url.searchParams);
    case "GET __stats":
      return stats(srv, url.searchParams);
    default:
      return bad(`no such control endpoint: ${method} ${url.pathname}`, 404);
  }
}

// ---------------------------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------------------------

/** How many times a key that does not parse is generated again before the fake gives up. */
export const KEY_GENERATION_ATTEMPTS = 10;

/**
 * Generates a key and proves it can be read back, generating again (up to KEY_GENERATION_ATTEMPTS
 * times) when it cannot. Why: ssh2 1.17.0's `utils.generateKeyPairSync` sometimes writes a
 * private key that no parser accepts. The controller measured 7 bad keys in 3000 passphrase-
 * protected ed25519 generations (about 0.2%), and OpenSSH's `ssh-keygen` rejects the captured
 * bad keys too, so the generator is at fault, not ssh2's parser. The app itself never generates
 * keys; only this fake does, so every key it makes (user keys, the unknown key, host keys) goes
 * through here. `parse` throws on a bad key; the error names the kind, never the key.
 */
export function generateValid<T>(kind: string, generate: () => string, parse: (pem: string) => T): { pem: string; parsed: T } {
  let last: unknown;
  for (let attempt = 1; attempt <= KEY_GENERATION_ATTEMPTS; attempt++) {
    const pem = generate();
    try {
      return { pem, parsed: parse(pem) };
    } catch (err) {
      last = err;
    }
  }
  const why = last instanceof Error ? last.message : String(last);
  throw new Error(`fake SFTP: no usable ${kind} key after ${KEY_GENERATION_ATTEMPTS} attempts (last: ${why})`);
}

function generateKeys(): { keys: FakeSftpKeys; accepted: AcceptedKey[] } {
  const plainKey = (kind: string, generate: () => string) => generateValid(kind, generate, (pem) => parsePrivate(pem));
  const ed25519 = plainKey("ed25519 user", () => utils.generateKeyPairSync("ed25519").private);
  const ecdsa = plainKey("ECDSA user", () => utils.generateKeyPairSync("ecdsa", { bits: 256 }).private);
  const ecdsa384 = plainKey("ECDSA P-384 user", () => utils.generateKeyPairSync("ecdsa", { bits: 384 }).private);
  const ecdsa521 = plainKey("ECDSA P-521 user", () => utils.generateKeyPairSync("ecdsa", { bits: 521 }).private);
  const rsa = plainKey("RSA user", () => utils.generateKeyPairSync("rsa", { bits: 2048 }).private);
  const passphrase = randomBytes(12).toString("hex");
  // A few bcrypt rounds keep the test run fast; the key is still a real passphrase-protected key.
  const encrypted = generateValid(
    "passphrase-protected ed25519 user",
    () => utils.generateKeyPairSync("ed25519", { passphrase, cipher: "aes256-ctr", rounds: 4 }).private,
    (pem) => parsePrivate(pem, passphrase),
  );
  const unknown = plainKey("unknown ed25519", () => utils.generateKeyPairSync("ed25519").private);
  const accepted = [ed25519, ecdsa, ecdsa384, ecdsa521, rsa, encrypted].map(({ parsed }) => ({ blob: parsed.getPublicSSH(), parsed }));
  return {
    keys: {
      ed25519: ed25519.pem,
      ecdsa: ecdsa.pem,
      ecdsa384: ecdsa384.pem,
      ecdsa521: ecdsa521.pem,
      rsa: rsa.pem,
      ed25519Encrypted: { key: encrypted.pem, passphrase },
      unknown: unknown.pem,
    },
    accepted,
  };
}

/** A host key of `kind` that parses (see generateValid). */
function generateHostKey(kind: FakeSftpHostKeyKind): { pem: string; parsed: ParsedKey } {
  const generate = (): string => {
    switch (kind) {
      case "ed25519":
        return utils.generateKeyPairSync("ed25519").private;
      case "ecdsa256":
        return utils.generateKeyPairSync("ecdsa", { bits: 256 }).private;
      case "ecdsa384":
        return utils.generateKeyPairSync("ecdsa", { bits: 384 }).private;
      case "ecdsa521":
        return utils.generateKeyPairSync("ecdsa", { bits: 521 }).private;
      case "rsa":
        return utils.generateKeyPairSync("rsa", { bits: 2048 }).private;
      case "rsa1024":
        return utils.generateKeyPairSync("rsa", { bits: 1024 }).private;
    }
  };
  return generateValid(`${kind} host`, generate, (pem) => parsePrivate(pem));
}

/** The PEM of a new host key of `kind` (the servers' own keys). */
function hostKey(kind: FakeSftpHostKeyKind): string {
  return generateHostKey(kind).pem;
}

async function startServer(
  name: FakeSftpServerName,
  implementation: "own" | "ssh2",
  hostKeyPem: string,
  accepted: AcceptedKey[],
  extra: { algorithms?: Algorithms; ident?: string },
): Promise<ServerState> {
  const hostKey = parsePrivate(hostKeyPem);
  const sshConfig: ServerConfig = { hostKeys: [hostKeyPem], ...extra };
  const srv: ServerState = {
    name,
    implementation,
    extensions: implementation === "own",
    sshConfig,
    accepted,
    nodes: baseTree(),
    noMode: new Set(),
    faults: [],
    options: [],
    log: [],
    seq: 0,
    nextConn: 0,
    nextTag: 0,
    conns: new Set(),
    // replaced just below, before anything can connect
    shared: undefined as unknown as Listener,
    tagged: new Map(),
    endpoint: { port: 0, hostKeySha256: fingerprint(hostKey), hostKeyType: hostKey.type },
    listenerHostKeys: new Map(),
  };
  srv.shared = await openListener(srv, undefined);
  srv.endpoint.port = srv.shared.port;
  return srv;
}

/** Every server listens on 127.0.0.1 only, on a port the OS picks; sockets are unref'd. */
export async function startFakeSftp(): Promise<FakeSftp> {
  const { keys, accepted } = generateKeys();
  const main = await startServer("main", "own", hostKey("ed25519"), accepted, {
    ident: FAKE_SFTP_MAIN_IDENT,
  });
  const plain = await startServer("plain", "ssh2", hostKey("ecdsa256"), accepted, {});
  const gcm = await startServer("gcm", "ssh2", hostKey("ed25519"), accepted, {
    algorithms: { cipher: ["aes128-gcm@openssh.com"] },
  });
  const states: Record<FakeSftpServerName, ServerState> = { main, plain, gcm };
  return {
    servers: { main: main.endpoint, plain: plain.endpoint, gcm: gcm.endpoint },
    keys,
    control: (request) => control(states, request),
    attach(server, stream) {
      const sock = netConnect({ host: HOST, port: states[server].endpoint.port });
      sock.unref();
      sock.on("error", () => stream.destroy());
      stream.on("error", () => sock.destroy());
      sock.on("close", () => stream.destroy());
      stream.on("close", () => sock.destroy());
      stream.pipe(sock);
      sock.pipe(stream);
    },
    async close() {
      await Promise.all(
        Object.values(states).flatMap((srv) => {
          const listeners = [srv.shared, ...srv.tagged.values()];
          srv.tagged.clear();
          for (const c of srv.conns) c.socket.destroy();
          return listeners.map((l) => new Promise<void>((done) => l.tcp.close(() => done())));
        }),
      );
    },
  };
}
