import "./sftp-prelude.js"; // first: sets globalThis.__dirname before ssh2 is ever evaluated
/**
 * One SSH connection to an SFTP server (Plan 3B, Task 5): a `cloudflare:sockets` socket wrapped
 * in a Node Duplex, `ssh2`'s Client over it (loaded lazily, Deviation 7), the pinned algorithms,
 * the host-key check, the login and the `sftp` subsystem. Also `fetchHostKey` (the remote form's
 * "fetch the server's key" step) and the error mapping the adapter (sftp.ts) uses.
 *
 * Security rules this file keeps (Review Focus 1 and 5):
 * - The host key is checked during key exchange, before the `ssh-userauth` service is even
 *   requested: `hostVerifier` compares "SHA256:" + base64(SHA-256(raw key blob)) with the pin
 *   and refuses any other key, so nothing secret is sent to a server whose key is not the pinned
 *   one. ssh2 verifies the server's signature with that key right after; a server that shows
 *   the pinned key without holding it fails there, and that reads as HostKeyMismatch too (with
 *   no presented fingerprint).
 * - A mismatch, a refused login, no algorithm in common and a host that may not be dialled are
 *   made with `connectFatal()` (types.ts): the run ends after one connection instead of failing
 *   item after item; the adapter remembers it and never dials again. `openSftp` never retries.
 *   So is a connection the server closes, or leaves unanswered until the deadline, during the
 *   login (a retry would send the credentials again: lockouts, address blocks), and a demand to
 *   change the password (never answered).
 *   `connectionFailure` decides all of these from what the attempt saw.
 * - The host-key algorithms follow the pin (`hostKeyOrderFor`): the pinned key's type first, so
 *   a server that holds one key of each type shows the pinned one; a pin saved without a type
 *   (or with one that is not a host-key type) uses UNTYPED_PIN_HOST_KEY_ORDER, the order such
 *   pins were fetched under. `fetchHostKey` takes the same order when the form fetches beside a
 *   saved pin. The type orders the offer and nothing else: a wrong one can only make the server
 *   show a key that fails the pin (fail closed), and a mismatch is never retried with another order.
 * - The host and port rules (sftp-host.ts) run again before every dial.
 * - Exactly one login method is offered (an `authHandler`, no "none" probe, no agent, no
 *   keyboard-interactive): the password, or the private key. RSA keys sign with rsa-sha2-256 or
 *   -512 only; ssh2 would fall back to SHA-1 `ssh-rsa` for a server that announces no
 *   `server-sig-algs`, and that signature is refused here (NoCommonAlgorithm).
 * - User keys: ed25519, ECDSA P-256/P-384/P-521 and RSA of 2048 bits or more. DSA and shorter
 *   RSA keys are refused before any socket, as is any key workerd cannot sign with as ssh2 holds
 *   it (`userKey` signs a test string first). ECDSA logs in end to end in workerd (a test).
 * - Messages are "<op> failed: <code>", with a fixed reason in parentheses for some AuthFailed
 *   cases; never a host, path, user name, key or password, and no `cause` is attached (a socket
 *   or server message may name the host or a path).
 * - A dial still pending when the attempt gives up is aborted: the socket closes at once.
 */
import { connect } from "cloudflare:sockets";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { Duplex } from "node:stream";
import type {
  AnyAuthMethod,
  AuthHandlerMiddleware,
  Client,
  ConnectConfig,
  ParsedKey,
  ServerHostKeyAlgorithm,
  SFTPWrapper,
} from "ssh2";
import { isSftpHostKeyType, type SftpHostKeyType } from "../../shared/sftp-host-keys.js";
import type { LocalHttpVars, RetryOptions } from "./http.js";
import { normalizeSftpHost, sftpHostProblem, sftpPortProblem } from "./sftp-host.js";
import { connectFatal, Fatal, isConnectFatal, NotFound, ProviderError, Transient } from "./types.js";

/**
 * The only algorithms offered, each list in order of preference: ssh2 takes the first name of
 * the client's list that the server also offers. AES-CTR only: chacha20-poly1305 needs ssh2's
 * poly1305 WASM, which is stubbed out (vendor/ssh2-poly1305-stub.cjs), and AES-GCM is broken in
 * workerd (workerd#8123).
 *
 * Key exchange and host keys (plan 2026-12-15): the P-521 and P-384 curves first, then the DH
 * groups 14 and 16 (key exchange) or RSA (host keys), all before the 256-bit curves (P-256,
 * Ed25519), which stay last for servers that have nothing else. The order follows a reading of
 * the NSA advisory of 2026-12-02 that treats 256-bit curves as the weaker choice, not the usual
 * ranking by estimated strength (a 2048-bit group ahead of ECDH P-256). Group 14 is asked for
 * before group 16 because it costs less: on a deployed Worker (SFTP Gate B, 2026-12-18) a host-key
 * fetch (a fetch stops before the shared secret is computed) used about 10 ms of CPU with group
 * 14 and about 43 ms with group 16, about 1 s in all (the test pool's 1 s and 5 s of CPU,
 * 2026-12-15, do not hold there); ECDH takes milliseconds. No
 * curve25519: never tried in workerd (ssh2 needs a node:crypto shim there) and in the same
 * suspect class. No post-quantum key exchange: ssh2 1.17.0 has none. A test checks every name
 * against ssh2's supported lists inside workerd.
 *
 * `serverHostKey` is the order of a fetch made without a saved pin to compare with; a connection
 * offers `hostKeyOrderFor(pinned type)` instead (the same names, the pinned type's first).
 */
export const SFTP_ALGORITHMS = {
  cipher: ["aes128-ctr", "aes256-ctr"],
  hmac: ["hmac-sha2-256-etm@openssh.com", "hmac-sha2-512-etm@openssh.com", "hmac-sha2-256"],
  kex: ["ecdh-sha2-nistp521", "ecdh-sha2-nistp384", "diffie-hellman-group14-sha256", "diffie-hellman-group16-sha512", "ecdh-sha2-nistp256"],
  serverHostKey: ["ecdsa-sha2-nistp521", "ecdsa-sha2-nistp384", "rsa-sha2-512", "rsa-sha2-256", "ssh-ed25519", "ecdsa-sha2-nistp256"],
  compress: ["none"],
} as const;

/**
 * The host-key order for a pin saved without a type (Ruling 2): the order every such pin was
 * fetched under, so a server holding several keys shows the one that was pinned. Never change it:
 * the remotes saved before the type was stored depend on it.
 */
export const UNTYPED_PIN_HOST_KEY_ORDER = [
  "ssh-ed25519",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "rsa-sha2-512",
  "rsa-sha2-256",
] as const;

/** The host-key algorithms that show a key of each type (an RSA key: SHA-2 signatures only). */
const HOST_KEY_ALGORITHMS_OF: Readonly<Record<SftpHostKeyType, readonly ServerHostKeyAlgorithm[]>> = {
  "ssh-ed25519": ["ssh-ed25519"],
  "ecdsa-sha2-nistp256": ["ecdsa-sha2-nistp256"],
  "ecdsa-sha2-nistp384": ["ecdsa-sha2-nistp384"],
  "ecdsa-sha2-nistp521": ["ecdsa-sha2-nistp521"],
  "ssh-rsa": ["rsa-sha2-512", "rsa-sha2-256"],
};

/**
 * The host-key algorithms to offer for a pin of `pinnedType` (Rulings 1 and 2): that type's
 * algorithms first, then the rest of SFTP_ALGORITHMS.serverHostKey in its order (still offered,
 * so a server that dropped the pinned key reads as HostKeyMismatch with the key it showed, not as
 * NoCommonAlgorithm). Anything that is not one of the five host-key types (undefined, "",
 * "unknown", a stored value of another kind) gives UNTYPED_PIN_HOST_KEY_ORDER. A fresh array.
 */
export function hostKeyOrderFor(pinnedType: string | undefined): ServerHostKeyAlgorithm[] {
  if (!isSftpHostKeyType(pinnedType)) return [...UNTYPED_PIN_HOST_KEY_ORDER];
  const first = HOST_KEY_ALGORITHMS_OF[pinnedType];
  return [...first, ...SFTP_ALGORITHMS.serverHostKey.filter((name) => !first.includes(name))];
}

/** A host-key pin as `ssh-keygen -lf` prints it: "SHA256:" + 43 characters of unpadded base64. */
export const HOST_KEY_PATTERN = /^SHA256:[A-Za-z0-9+/]{43}$/;

export interface SftpLogin {
  host: string;
  port: number;
  username: string;
  auth: "password" | "key";
  password: string;
  privateKey: string;
  passphrase: string;
  hostKeySha256: string;
  /**
   * The pinned key's type, as the fetch reported it ("ssh-rsa", "ecdsa-sha2-nistp384", …): it
   * orders the host-key offer (`hostKeyOrderFor`) and nothing else. Absent for a pin saved without
   * it. Stored configs are not validated again on load, so any value must be safe here.
   */
  hostKeyType?: string;
}

/** What `fetchHostKey` saw: the fingerprint, the key type, and an RSA key's modulus size in bits (when readable). */
export interface FetchedHostKey {
  sha256: string;
  type: string;
  bits?: number;
}

export interface SftpDeps {
  /**
   * Opens the byte stream; default: cloudflare:sockets connect(), wrapped in a Duplex with backpressure.
   * `signal` aborts when the attempt gives up while the dial is still pending (the default dial
   * then closes its socket at once, so it never counts against the 6-connection limit).
   */
  dial?: (host: string, port: number, signal?: AbortSignal) => Promise<Duplex>;
  vars?: LocalHttpVars;
  retry?: RetryOptions;
  timeouts?: { connectMs: number; requestMs: number; idleMs: number }; // 20 000 / 60 000 / 120 000
  /** Test seam: the listing cap in bytes (default MAX_LISTING_BYTES). */
  maxListingBytes?: number;
  /** Test seam: the largest write of a remote set to whole files only (default SFTP_WHOLE_MAX_BYTES, shared/whole-file-limits.ts). */
  maxWholeBytes?: number;
}

/** The defaults of `SftpDeps.timeouts`: connect and handshake, one control request, a transfer with no acknowledged byte. */
export const SFTP_TIMEOUTS = { connectMs: 20_000, requestMs: 60_000, idleMs: 120_000 } as const;

export interface SftpSession {
  sftp: SFTPWrapper;
  extensions: { posixRename: boolean; fsync: boolean };
  /** Ends the connection (the socket is closed at once). Safe to call twice. */
  close(): void;
}

/**
 * The whole of `fetchHostKey`, dial included: it runs inside an API request, so a host that
 * never answers costs one short wait, not the connect timeout.
 */
export const HOST_KEY_FETCH_TIMEOUT_MS = 10_000;

type KeyProblem = "not a private key" | "passphrase is missing or wrong" | "key type is not supported";
type Ssh2 = typeof import("ssh2");

// ---------------------------------------------------------------------------------------------
// Public functions
// ---------------------------------------------------------------------------------------------

/** "SHA256:" + unpadded base64 of SHA-256 over the raw key blob: what `ssh-keygen -lf` prints. */
export function fingerprintOf(keyBlob: Uint8Array): string {
  return `SHA256:${createHash("sha256").update(keyBlob).digest("base64").replace(/=+$/, "")}`;
}

/**
 * The fingerprint the server presented, for an error from `openSftp` with code HostKeyMismatch
 * (testConnection shows it); null for any other error, and for a mismatch where the server showed
 * the pinned key but could not prove it holds it (its signature failed). Never in the message.
 */
export function presentedHostKey(err: unknown): string | null {
  if (!isConnectFatal(err) || err.code !== "HostKeyMismatch") return null;
  const presented = (err as { presentedSha256?: unknown }).presentedSha256;
  return typeof presented === "string" ? presented : null;
}

/** null when `key` (with `passphrase`) is a private key this build can log in with, else a fixed reason. */
export async function privateKeyProblem(key: string, passphrase: string): Promise<KeyProblem | null> {
  const result = userKey(await loadSsh2(), key, passphrase);
  return typeof result === "string" ? result : null;
}

/** Connects, checks the host key, logs in, opens the sftp subsystem. Throws the typed errors below. */
export async function openSftp(login: SftpLogin, deps: SftpDeps = {}): Promise<SftpSession> {
  const op = "sftp connect";
  if (sftpHostProblem(login.host, deps.vars) !== null || sftpPortProblem(login.port) !== null) {
    throw connectFatal("HostNotAllowed", `${op} failed: HostNotAllowed`);
  }
  const ssh2 = await loadSsh2();

  let key: ParsedKey | undefined;
  if (login.auth === "key") {
    const parsed = userKey(ssh2, login.privateKey, login.passphrase);
    // Before any socket: a key this build cannot use never reaches the server.
    if (typeof parsed === "string") throw connectFatal("AuthFailed", `${op} failed: AuthFailed (${parsed})`);
    key = parsed;
  }

  const connectMs = (deps.timeouts ?? SFTP_TIMEOUTS).connectMs;
  const host = normalizeSftpHost(login.host);
  return attemptConnection<SftpSession>(op, connectMs, dialOf(deps), host, login.port, (sock, attempt) => {
    const state = newConnectState();
    const fail = (err: unknown) => attempt.fail(connectionFailure(state, err, op));
    // The deadline reads like ssh2's own handshake timeout, so a login that never got an answer
    // is AuthFailed (connectionFailure), not a Timeout that a retry would answer with the credentials.
    attempt.timedOut = () => connectionFailure(state, Object.assign(new Error("deadline"), { level: "client-timeout" }), op);

    const client = new ssh2.Client();
    client.on("error", fail);
    client.on("close", () => fail(undefined));
    // USERAUTH_PASSWD_CHANGEREQ: never answered (no new password is ever sent); without this
    // listener ssh2 would wait for one until the deadline.
    client.on("change password", () => {
      state.passwordChangeRequested = true;
      fail(undefined);
    });
    client.on("ready", () => {
      state.ready = true;
      client.sftp((err, sftp) => {
        if (err) attempt.fail(sftpError(err, op));
        else attempt.resolve(sessionOf(client, sock, sftp));
      });
    });

    const config: ConnectConfig = {
      sock,
      username: login.username,
      algorithms: pinnedAlgorithms(hostKeyOrderFor(login.hostKeyType)),
      hostVerifier: (blob: Uint8Array): boolean => {
        const presented = fingerprintOf(blob);
        if (presented !== login.hostKeySha256) {
          state.mismatchPresented = presented;
          return false;
        }
        state.hostKeyAccepted = true;
        return true;
      },
      readyTimeout: connectMs,
      keepaliveInterval: 0,
      tryKeyboard: false,
      authHandler: loginAuthHandler(login, key, state),
    };
    try {
      client.connect(config);
    } catch (err) {
      fail(err);
    }
  });
}

/**
 * The server's host key, with no login attempted: connects, records the key in hostVerifier, refuses it.
 * One attempt, no retry, and the whole call ends within HOST_KEY_FETCH_TIMEOUT_MS (it runs inside an API request).
 * (`deps.timeouts.connectMs`, when lower, shortens it: a test seam.)
 * `order` is the host-key algorithms offered: SFTP_ALGORITHMS.serverHostKey for a new remote, or
 * `hostKeyOrderFor(saved type)` beside a saved pin (Ruling 5), so a server that still holds the
 * pinned key shows it. `bits` is set for an `ssh-rsa` key whose size could be read (reported,
 * never enforced: Ruling 8). It is read from a key the server has not proven it holds (the key
 * is refused before ssh2 checks the server's signature), so a hostile server can claim any size:
 * use it for a warning only, never to decide trust.
 */
export async function fetchHostKey(
  host: string,
  port: number,
  deps: SftpDeps = {},
  order: readonly ServerHostKeyAlgorithm[] = SFTP_ALGORITHMS.serverHostKey,
): Promise<FetchedHostKey> {
  const op = "sftp host key";
  if (sftpHostProblem(host, deps.vars) !== null || sftpPortProblem(port) !== null) {
    throw connectFatal("HostNotAllowed", `${op} failed: HostNotAllowed`);
  }
  const ssh2 = await loadSsh2();
  const limitMs = Math.min(HOST_KEY_FETCH_TIMEOUT_MS, deps.timeouts?.connectMs ?? HOST_KEY_FETCH_TIMEOUT_MS);
  return attemptConnection<FetchedHostKey>(op, limitMs, dialOf(deps), normalizeSftpHost(host), port, (sock, attempt) => {
    let seen: FetchedHostKey | undefined;
    const settle = (err: unknown) => {
      if (seen === undefined) {
        attempt.fail(connectionError(err, op));
        return;
      }
      attempt.resolve(seen);
      sock.destroy();
    };
    const client = new ssh2.Client();
    client.on("error", settle);
    client.on("close", () => settle(undefined));
    // Never reached (the key is refused); if it were, nothing has been sent but a user name.
    client.on("ready", () => {
      attempt.fail(new Fatal(`${op} failed: HandshakeFailed`, { code: "HandshakeFailed" }));
      sock.destroy();
    });
    const config: ConnectConfig = {
      sock,
      username: "storagerelay", // required by ssh2; never sent (the key exchange is refused first)
      algorithms: pinnedAlgorithms(order),
      hostVerifier: (blob: Uint8Array): boolean => {
        const type = keyTypeOf(blob);
        const bits = type === "ssh-rsa" ? rsaModulusBits(blob) : 0;
        seen = { sha256: fingerprintOf(blob), type, ...(bits > 0 ? { bits } : {}) };
        return false;
      },
      readyTimeout: limitMs,
      keepaliveInterval: 0,
      tryKeyboard: false,
      authHandler: (_methodsLeft, _partialSuccess, next) => (next as unknown as (m: false) => void)(false),
    };
    try {
      client.connect(config);
    } catch (err) {
      attempt.fail(connectionError(err, op));
    }
  });
}

/**
 * Maps an ssh2 / socket / SFTP-status error to a ProviderError; `op` is "sftp <operation>".
 * A ProviderError passes through unchanged. SFTP statuses: NO_SUCH_FILE → NotFound;
 * PERMISSION_DENIED → Fatal PermissionDenied; OP_UNSUPPORTED → Fatal Unsupported; NO_CONNECTION,
 * CONNECTION_LOST and "No response from server" (the channel closed with the request in flight)
 * → Transient ConnectionLost; FAILURE, BAD_MESSAGE and anything else → Fatal SftpFailure.
 * Errors that carry an ssh2 `level` are connection errors (see `connectionError`).
 *
 * Only for errors from SFTP requests and from ssh2: a DISCONNECT error from the Client also has a
 * numeric `code` and no `level`, and would read as an SFTP status here (openSftp maps the
 * Client's own errors itself).
 */
export function sftpError(err: unknown, op: string): ProviderError {
  if (err instanceof ProviderError) return err;
  if (err instanceof Error) {
    const { code, level } = err as { code?: unknown; level?: unknown };
    if (level === undefined && typeof code === "number") {
      switch (code) {
        case SFTP_STATUS.NO_SUCH_FILE:
          return new NotFound(`${op} failed: NoSuchFile`, { code: "NoSuchFile" });
        case SFTP_STATUS.PERMISSION_DENIED:
          return new Fatal(`${op} failed: PermissionDenied`, { code: "PermissionDenied" });
        case SFTP_STATUS.OP_UNSUPPORTED:
          return new Fatal(`${op} failed: Unsupported`, { code: "Unsupported" });
        case SFTP_STATUS.NO_CONNECTION:
        case SFTP_STATUS.CONNECTION_LOST:
          return transient(op, "ConnectionLost");
        default:
          return new Fatal(`${op} failed: SftpFailure`, { code: "SftpFailure" });
      }
    }
    if (err.message === "No response from server") return transient(op, "ConnectionLost");
    if (level !== undefined) return connectionError(err, op);
  }
  return new Fatal(`${op} failed: SftpFailure`, { code: "SftpFailure" });
}

// ---------------------------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------------------------

/** SFTPv3 status codes (draft-ietf-secsh-filexfer-02 §7). */
const SFTP_STATUS = {
  NO_SUCH_FILE: 2,
  PERMISSION_DENIED: 3,
  NO_CONNECTION: 6,
  CONNECTION_LOST: 7,
  OP_UNSUPPORTED: 8,
} as const;

/** SSH_DISCONNECT_NO_MORE_AUTH_METHODS_AVAILABLE (RFC 4253 §11.1). */
const DISCONNECT_NO_MORE_AUTH_METHODS = 14;

/** The user-key types this build logs in with (RSA also needs MIN_RSA_BITS). */
const USER_KEY_TYPES: ReadonlySet<string> = new Set([
  "ssh-ed25519",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "ssh-rsa",
]);
const MIN_RSA_BITS = 2048;

let ssh2Loading: Promise<Ssh2> | undefined;

/** ssh2, loaded on first use (Deviation 7). The prelude import at the top of this file ran first. */
function loadSsh2(): Promise<Ssh2> {
  ssh2Loading ??= import("ssh2").then(
    // ssh2 is CommonJS: bundled, its module.exports is the default export.
    (m) => ((m as unknown as { default?: Ssh2 }).default ?? m) as Ssh2,
    (err: unknown) => {
      ssh2Loading = undefined;
      throw err;
    },
  );
  return ssh2Loading;
}

function transient(op: string, code: "ConnectFailed" | "ConnectionLost" | "Timeout"): Transient {
  return new Transient(`${op} failed: ${code}`, { code });
}

/** `presented`: the fingerprint of a different key; null when the pinned key was shown without proof. */
function hostKeyMismatch(op: string, presented: string | null): ProviderError {
  const err = connectFatal("HostKeyMismatch", `${op} failed: HostKeyMismatch`);
  // Not a secret (a fingerprint), but kept out of the message: testConnection shows it.
  if (presented !== null) Object.defineProperty(err, "presentedSha256", { value: presented, enumerable: false });
  return err;
}

/** What one `openSftp` attempt has seen so far: it decides how a failure reads. */
interface ConnectState {
  /** The fingerprint the server presented when it was not the pinned one. */
  mismatchPresented: string | undefined;
  /** hostVerifier accepted the pinned key; ssh2 checks the server's signature with it right after. */
  hostKeyAccepted: boolean;
  /** The password or the key was handed to ssh2 to send (the login began). */
  credentialsOffered: boolean;
  /** USERAUTH_SUCCESS arrived ('ready'). */
  ready: boolean;
  /** ssh2 asked for an RSA signature with SHA-1 and the key refused it. */
  rsaSha1Refused: boolean;
  /** The server answered the password with USERAUTH_PASSWD_CHANGEREQ. */
  passwordChangeRequested: boolean;
}

function newConnectState(): ConnectState {
  return {
    mismatchPresented: undefined,
    hostKeyAccepted: false,
    credentialsOffered: false,
    ready: false,
    rsaSha1Refused: false,
    passwordChangeRequested: false,
  };
}

const CLOSED_DURING_LOGIN = "the server closed the connection during login: wrong credentials, or it blocked this address";
const NO_ANSWER_TO_LOGIN = "the server did not answer the login in time: wrong credentials, or it blocked this address";
const PASSWORD_CHANGE = "the server requires a password change";

/**
 * How an `openSftp` attempt failed, from what it saw (`state`) and the error ssh2 gave (or
 * undefined for a close). Everything that would be retried with the credentials again, or that
 * points at someone else answering for the server, is connect-fatal:
 * - a different host key → HostKeyMismatch, with the presented fingerprint;
 * - the pinned key accepted, then a handshake-level failure (its signature over the exchange did
 *   not verify: a server showing the pinned key without holding it) → HostKeyMismatch, without a
 *   presented fingerprint;
 * - an RSA key asked to sign with SHA-1 → NoCommonAlgorithm;
 * - a password change demanded → AuthFailed;
 * - the connection lost, or no answer before the deadline, after the credentials were offered and
 *   before the login succeeded → AuthFailed (a retry would send them again: lockouts, blocklists);
 *   a timeout before that stays Transient;
 * - the rest as `connectionError`.
 */
function connectionFailure(state: ConnectState, err: unknown, op: string): ProviderError {
  if (state.mismatchPresented !== undefined) return hostKeyMismatch(op, state.mismatchPresented);
  if (state.rsaSha1Refused) return connectFatal("NoCommonAlgorithm", `${op} failed: NoCommonAlgorithm`);
  if (state.passwordChangeRequested) return connectFatal("AuthFailed", `${op} failed: AuthFailed (${PASSWORD_CHANGE})`);
  const base = connectionError(err, op);
  if (base.code === "HandshakeFailed" && state.hostKeyAccepted) return hostKeyMismatch(op, null);
  if (state.credentialsOffered && !state.ready) {
    if (base.code === "ConnectionLost") return connectFatal("AuthFailed", `${op} failed: AuthFailed (${CLOSED_DURING_LOGIN})`);
    if (base.code === "Timeout") return connectFatal("AuthFailed", `${op} failed: AuthFailed (${NO_ANSWER_TO_LOGIN})`);
  }
  return base;
}

/**
 * The login: exactly one method (the password, or the key, never both), offered once; any later
 * call answers `false` (ssh2: "All configured authentication methods failed"). No "none" probe,
 * no agent, no keyboard-interactive. An RSA key goes out wrapped by `sha2OnlyRsa`.
 */
function loginAuthHandler(
  login: Pick<SftpLogin, "username" | "password">,
  key: ParsedKey | undefined,
  state: ConnectState,
): AuthHandlerMiddleware {
  const method: AnyAuthMethod =
    key === undefined
      ? { type: "password", username: login.username, password: login.password }
      : {
          type: "publickey",
          username: login.username,
          key: sha2OnlyRsa(key, () => {
            state.rsaSha1Refused = true;
          }),
        };
  let offered = false;
  return (_methodsLeft, _partialSuccess, next) => {
    if (offered) {
      (next as unknown as (m: AnyAuthMethod | false) => void)(false);
      return;
    }
    offered = true;
    state.credentialsOffered = true;
    next(method);
  };
}

/**
 * Internal pieces, exported for the unit tests only (test/worker/providers/sftp-conn.test.ts):
 * the paths the test server cannot produce (a forged host-key signature, a SHA-1 request, a
 * password-change demand) are checked through them. No other module uses this.
 */
export const __testing = { newConnectState, connectionFailure, loginAuthHandler, sha2OnlyRsa } as const;

/** An error the ssh2 Client emitted before the session was ready (or a throw from `connect`). */
function connectionError(err: unknown, op: string): ProviderError {
  if (err instanceof ProviderError) return err;
  if (!(err instanceof Error)) return transient(op, "ConnectionLost");
  const { code, level } = err as { code?: unknown; level?: unknown };
  const message = err.message;
  if (message.startsWith("Handshake failed: no matching") || message.startsWith("Unsupported algorithm")) {
    return connectFatal("NoCommonAlgorithm", `${op} failed: NoCommonAlgorithm`);
  }
  if (level === "client-authentication" || (level === undefined && code === DISCONNECT_NO_MORE_AUTH_METHODS)) {
    return connectFatal("AuthFailed", `${op} failed: AuthFailed`);
  }
  if (level === "client-timeout") return transient(op, "Timeout");
  // A malformed exchange or a host-key signature that does not verify: not something a retry fixes.
  if (level === "handshake") return new Fatal(`${op} failed: HandshakeFailed`, { code: "HandshakeFailed" });
  // "client-socket", "protocol" ("Connection lost before handshake"), a DISCONNECT, anything else.
  return transient(op, "ConnectionLost");
}

interface Attempt<T> {
  resolve(value: T): void;
  /** Settles with `err` and destroys the socket. No effect once settled. */
  fail(err: ProviderError): void;
  /** What the deadline fails with, when `start` decides it (default Transient Timeout). */
  timedOut?: () => ProviderError;
}

/**
 * Dials once and hands the socket to `start`, all within `ms` (dial included): past it the
 * attempt fails Transient Timeout, the dial's signal aborts (a pending default dial closes its
 * socket at once) and the socket is destroyed, also one that arrives late.
 */
function attemptConnection<T>(
  op: string,
  ms: number,
  dial: (host: string, port: number, signal: AbortSignal) => Promise<Duplex>,
  host: string,
  port: number,
  start: (sock: Duplex, attempt: Attempt<T>) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abandon = new AbortController();
    let settled = false;
    let sock: Duplex | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attempt: Attempt<T> = {
      resolve(value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      fail(err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        abandon.abort(); // a dial still pending closes its socket now
        sock?.destroy();
        reject(err);
      },
    };
    timer = setTimeout(() => attempt.fail(attempt.timedOut?.() ?? transient(op, "Timeout")), ms);
    let dialing: Promise<Duplex>;
    try {
      dialing = dial(host, port, abandon.signal);
    } catch {
      attempt.fail(transient(op, "ConnectFailed"));
      return;
    }
    dialing.then(
      (s) => {
        sock = s;
        if (settled) {
          s.destroy();
          return;
        }
        s.on("error", () => undefined); // ssh2 listens too; this keeps a late error from being unhandled
        try {
          start(s, attempt);
        } catch (err) {
          attempt.fail(connectionError(err, op));
        }
      },
      () => attempt.fail(transient(op, "ConnectFailed")),
    );
  });
}

function sessionOf(client: Client, sock: Duplex, sftp: SFTPWrapper): SftpSession {
  // An SFTP protocol error after this point fails the requests in flight (their callbacks get
  // "No response from server"); without a listener the 'error' event itself would throw.
  sftp.on("error", () => undefined);
  // What the server's VERSION packet advertised (ssh2 keeps it here; the client refuses the
  // extended requests unless the value is "1").
  const ext = (sftp as unknown as { _extensions?: Record<string, string> })._extensions ?? {};
  let closed = false;
  return {
    sftp,
    extensions: {
      posixRename: ext["posix-rename@openssh.com"] === "1",
      fsync: ext["fsync@openssh.com"] === "1",
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        client.end();
      } catch {
        // Already ended: the socket is destroyed below anyway.
      }
      sock.destroy();
    },
  };
}

/**
 * The algorithms of one connection, `serverHostKey` in the given order. Fresh copies: ssh2 builds
 * its own offer from these arrays (it concatenates its markers, `ext-info-c` and
 * `kex-strict-c-v00@openssh.com`, into a new key-exchange list); the copies keep the constants
 * from being shared with it.
 */
function pinnedAlgorithms(serverHostKey: readonly ServerHostKeyAlgorithm[]): NonNullable<ConnectConfig["algorithms"]> {
  return {
    cipher: [...SFTP_ALGORITHMS.cipher],
    hmac: [...SFTP_ALGORITHMS.hmac],
    kex: [...SFTP_ALGORITHMS.kex],
    serverHostKey: [...serverHostKey],
    compress: [...SFTP_ALGORITHMS.compress],
  };
}

/**
 * A key whose RSA signatures are SHA-2 only. ssh2 asks for SHA-1 (`ssh-rsa`) when the server
 * announced no `server-sig-algs`; that request gets an Error (ssh2's own convention for a failed
 * signature), `refused` is told, and the login fails without anything signed.
 */
function sha2OnlyRsa(key: ParsedKey, refused: () => void): ParsedKey {
  if (key.type !== "ssh-rsa") return key;
  const guarded = Object.create(key) as ParsedKey; // ssh2 recognises a parsed key through its prototype chain
  guarded.sign = (data, algo) => {
    if (algo === "sha256" || algo === "sha512") return key.sign(data, algo);
    refused();
    return new Error("RSA signatures with SHA-1 are not used") as unknown as Buffer;
  };
  return guarded;
}

/** The parsed private key, or why it cannot be used. */
function userKey(ssh2: Ssh2, text: string, passphrase: string): ParsedKey | KeyProblem {
  let parsed: ParsedKey | ParsedKey[] | Error;
  try {
    parsed = ssh2.utils.parseKey(text, passphrase === "" ? undefined : passphrase) as ParsedKey | ParsedKey[] | Error;
  } catch {
    return "not a private key";
  }
  if (parsed instanceof Error) {
    // ssh2: "…encrypted…key detected, but no passphrase given", "…integrity check failed -- bad
    // passphrase?", "Malformed … key. Bad passphrase?"; a PEM key with DEK-Info that fails to
    // decrypt throws from node:crypto instead.
    const passphraseIssue = /passphrase/i.test(parsed.message) || /Proc-Type:\s*4,ENCRYPTED/i.test(text);
    return passphraseIssue ? "passphrase is missing or wrong" : "not a private key";
  }
  const key = Array.isArray(parsed) ? parsed[0] : parsed;
  if (key === undefined || !key.isPrivateKey()) return "not a private key";
  if (!USER_KEY_TYPES.has(key.type)) return "key type is not supported"; // DSA
  if (key.type === "ssh-rsa" && rsaModulusBits(key.getPublicSSH()) < MIN_RSA_BITS) return "key type is not supported";
  // The proof that workerd's node:crypto can sign with this key as ssh2 holds it.
  const probe: unknown = key.sign(Buffer.from("storagerelay user key check"), key.type === "ssh-rsa" ? "sha256" : undefined);
  if (probe instanceof Error || !(probe instanceof Uint8Array) || probe.length === 0) return "key type is not supported";
  return key;
}

/** SSH wire strings: uint32 length, then the bytes. */
function sshStrings(blob: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  let p = 0;
  while (p + 4 <= blob.length) {
    const len = ((blob[p]! << 24) | (blob[p + 1]! << 16) | (blob[p + 2]! << 8) | blob[p + 3]!) >>> 0;
    p += 4;
    if (p + len > blob.length) break;
    out.push(blob.subarray(p, p + len));
    p += len;
  }
  return out;
}

/** Bit length of n in an "ssh-rsa" public blob (string type, mpint e, mpint n); 0 when unreadable. */
function rsaModulusBits(blob: Uint8Array): number {
  const n = sshStrings(blob)[2];
  if (n === undefined) return 0;
  let i = 0;
  while (i < n.length && n[i] === 0) i++;
  if (i === n.length) return 0;
  return (n.length - i - 1) * 8 + (32 - Math.clz32(n[i]!));
}

/** The key type named at the start of a host key blob ("ssh-ed25519", "ecdsa-sha2-nistp256", "ssh-rsa"). */
function keyTypeOf(blob: Uint8Array): string {
  const first = sshStrings(blob)[0];
  const name = first === undefined ? "" : new TextDecoder().decode(first);
  return /^[a-z0-9@.-]{1,64}$/.test(name) ? name : "unknown";
}

/** `deps.dial`, or the default one. */
function dialOf(deps: SftpDeps): (host: string, port: number, signal: AbortSignal) => Promise<Duplex> {
  const dial = deps.dial;
  return dial === undefined ? socketDial : (host, port, signal) => dial(host, port, signal);
}

/**
 * The `hostname` the default `dial` hands to cloudflare:sockets `connect()` for a stored host
 * (`normalizeSftpHost`, already through the host rules: never brackets, never a port). An IPv6
 * literal (the only stored form with a `:`) goes in square brackets: `connect()` refuses it bare
 * ("cannot connect to the specified address") and opens it bracketed. Names and IPv4 literals go
 * unchanged.
 */
export function socketHostname(host: string): string {
  return host.includes(":") ? `[${host}]` : host;
}

/**
 * The default `dial`: a TCP socket from cloudflare:sockets, open, as a Node Duplex. When `signal`
 * aborts first (the attempt gave up), the socket is closed at once, opened or not.
 */
async function socketDial(host: string, port: number, signal?: AbortSignal): Promise<Duplex> {
  const socket = connect({ hostname: socketHostname(host), port });
  const closeSocket = () => {
    socket.close().catch(() => undefined);
  };
  if (signal?.aborted) {
    closeSocket();
    throw new Error("dial abandoned");
  }
  signal?.addEventListener("abort", closeSocket, { once: true });
  try {
    await socket.opened;
  } catch (err) {
    closeSocket();
    throw err;
  } finally {
    signal?.removeEventListener("abort", closeSocket);
  }
  if (signal?.aborted) {
    closeSocket();
    throw new Error("dial abandoned");
  }
  return socketDuplex(socket);
}

/**
 * The spike's adapter from a cloudflare:sockets Socket (WHATWG streams) to the Node Duplex ssh2
 * takes as `sock`. Reads are pulled only while the Duplex wants data (backpressure); a write's
 * callback runs once the socket's writer accepted the chunk; `destroy` cancels the reader and
 * closes the socket. Not half-open: when the server closes, the Duplex ends and closes, so ssh2
 * sees 'close' and fails the requests in flight.
 */
function socketDuplex(socket: ReturnType<typeof connect>): Duplex {
  const writer = socket.writable.getWriter();
  const reader = socket.readable.getReader();
  const asError = (e: unknown): Error => (e instanceof Error ? e : new Error("socket error"));
  let pumping = false;

  const duplex = new Duplex({
    allowHalfOpen: false,
    read() {
      if (pumping) return;
      pumping = true;
      void pump();
    },
    write(chunk: Buffer, _encoding, done) {
      writer.write(chunk).then(
        () => done(),
        (e: unknown) => done(asError(e)),
      );
    },
    final(done) {
      writer.close().then(
        () => done(),
        (e: unknown) => done(asError(e)),
      );
    },
    destroy(err, done) {
      reader.cancel().catch(() => undefined);
      socket.close().catch(() => undefined);
      done(err);
    },
  });

  async function pump(): Promise<void> {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          duplex.push(null);
          return;
        }
        const bytes = value as Uint8Array;
        if (!duplex.push(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))) {
          pumping = false;
          return;
        }
      }
    } catch (err) {
      duplex.destroy(asError(err));
    }
  }

  return duplex;
}
