import { link, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { FormatError, IntegrityError, KeyError } from "@storagerelay/crypto";

/**
 * Makes a hostile name safe to print to a terminal. C0/C1 control characters become `\xNN`;
 * bidi embeddings, overrides and isolates (U+202A-U+202E, U+2066-U+2069), zero-width and
 * directional marks (U+200B-U+200F) and U+FEFF become `\u{XXXX}`, so a stored or decrypted name
 * can neither drive the terminal nor visually reorder or hide parts of the line.
 */
export function printable(s: string): string {
  return s
    .replace(
      /[\u0000-\u001f\u007f-\u009f]/g,
      (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`,
    )
    .replace(
      /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g,
      (c) => `\\u{${c.charCodeAt(0).toString(16).toUpperCase()}}`,
    );
}

/** Which side of a command a file-system error came from. */
export type IoRole = "input" | "output";

/**
 * A Node system error (ENOENT, EACCES, EISDIR, ...) tagged with the side it came from. Its
 * message is fixed: Node's own message names the path, which may be a key typed in the wrong
 * place or a decrypted file name, so neither the path nor the original message is kept in it.
 */
export class FsError extends Error {
  readonly role: IoRole;
  readonly code: string;

  constructor(role: IoRole, code: string) {
    super(`${role === "input" ? "cannot read input" : "cannot write output"} (${code})`);
    this.name = "FsError";
    this.role = role;
    this.code = code;
  }
}

/**
 * The errno code of a Node system error (a string `code` like "ENOENT"), or undefined for
 * anything else, including the library's own error classes.
 */
export function systemErrorCode(err: unknown): string | undefined {
  if (err instanceof FormatError || err instanceof IntegrityError || err instanceof KeyError) {
    return undefined;
  }
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^E[A-Z]+$/.test(code) ? code : undefined;
}

/** Maps a system error to an FsError for `role`; anything else is returned unchanged. */
export function asFsError(role: IoRole, err: unknown): unknown {
  if (err instanceof FsError) return err;
  const code = systemErrorCode(err);
  return code === undefined ? err : new FsError(role, code);
}

/** Awaits `p`, turning a system error into an FsError for `role`. */
export async function tagFs<T>(role: IoRole, p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (err) {
    throw asFsError(role, err);
  }
}

/**
 * Standard input as a stream, or a thunk that creates it on first use (so that a
 * command which never reads "-" never touches a terminal's stdin).
 */
export type StdinSource = ReadableStream<Uint8Array> | (() => ReadableStream<Uint8Array>);

const READ_SIZE = 64 * 1024;

/**
 * A pull-based byte stream over a file: `source` is an open handle, or a function that opens
 * one on the first read. The handle is closed at end of file, on error and on cancel. System
 * errors become FsError("input").
 *
 * Used instead of Readable.toWeb(createReadStream()), whose adapter can deliver a late 'data'
 * event after the web stream was cancelled and throw "Controller is already closed" outside
 * any promise chain.
 */
export function fileReadable(
  source: FileHandle | (() => Promise<FileHandle>),
): ReadableStream<Uint8Array> {
  let handle = typeof source === "function" ? undefined : source;
  let finished = false;
  const release = async (): Promise<void> => {
    finished = true;
    const h = handle;
    handle = undefined;
    await h?.close().catch(() => {});
  };
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          if (handle === undefined && typeof source === "function") {
            const opened = await source();
            if (finished) {
              await opened.close().catch(() => {});
              return;
            }
            handle = opened;
          }
          if (handle === undefined) return;
          const buf = new Uint8Array(READ_SIZE);
          const { bytesRead } = await handle.read(buf, 0, READ_SIZE, null);
          if (finished) return;
          if (bytesRead === 0) {
            await release();
            controller.close();
          } else {
            controller.enqueue(buf.subarray(0, bytesRead));
          }
        } catch (err) {
          const wasFinished = finished;
          await release();
          if (!wasFinished) throw asFsError("input", err);
        }
      },
      cancel: release,
    },
    { highWaterMark: 0 },
  );
}

/** Opens a file (or `stdin` for "-") as a web ReadableStream of bytes. */
export function openInput(path: string, stdin?: StdinSource): ReadableStream<Uint8Array> {
  if (path !== "-") return fileReadable(() => open(path, "r"));
  if (stdin === undefined) throw new Error("stdin is not available");
  return typeof stdin === "function" ? stdin() : stdin;
}

/** Drains `body` into `write`, returning the number of bytes written. */
async function drain(
  body: ReadableStream<Uint8Array>,
  write: (chunk: Uint8Array) => Promise<void>,
): Promise<number> {
  const reader = body.getReader();
  let written = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return written;
      await write(value);
      written += value.byteLength;
    }
  } catch (err) {
    await reader.cancel(err).catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }
}

/** Drains `body` into `sink`, awaiting `verified` before closing the sink. */
async function drainToSink(
  body: ReadableStream<Uint8Array>,
  sink: WritableStream<Uint8Array>,
  verified: Promise<unknown> | undefined,
): Promise<number> {
  const writer = sink.getWriter();
  try {
    const written = await drain(body, (chunk) => tagFs("output", writer.write(chunk)));
    await verified;
    await tagFs("output", writer.close());
    return written;
  } catch (err) {
    await writer.abort(err).catch(() => {});
    throw err;
  } finally {
    writer.releaseLock();
  }
}

async function writeAll(handle: FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
    offset += bytesWritten;
  }
}

/** Where a file write is when OutputOptions.check is awaited (see writeOutputAtomic). */
export type OutputStage = "open" | "publish" | "copy";

export interface OutputOptions {
  /** Where "-" writes; without it, writing to "-" fails. */
  stdout?: WritableStream<Uint8Array> | undefined;
  /**
   * Awaited with the temp file's path (as opened) right before the temp file is opened
   * ("open"), right before it is renamed or linked into place ("publish") and right before
   * the exclusive copy that replaces a failed link ("copy"); if it rejects, the write fails
   * like any other error (the temp file is removed). Not called for "-".
   */
  check?: ((stage: OutputStage, tmp: string) => Promise<void>) | undefined;
  /**
   * Awaited after every byte is written and before the output becomes visible
   * (rename, or closing the stdout sink); if it rejects, the write fails.
   */
  verified?: Promise<unknown> | undefined;
  /**
   * Fail with "output exists" instead of replacing a file already at the target
   * (see publishNoReplace).
   */
  noReplace?: boolean | undefined;
}

/** The target of a no-replace write already exists; nothing was written there. */
export class OutputExists extends Error {
  constructor() {
    super("output exists");
    this.name = "OutputExists";
  }
}

/**
 * Copies the finished temp file `tmp` to `path`, created exclusively (O_EXCL, mode 0600): a file
 * already there, even one created a moment ago, is never touched and throws OutputExists. If a
 * step after that exclusive open fails, the partial file, which this call created, is removed;
 * nothing else is ever removed. Not crash-atomic: the bytes appear under the final name while
 * they are copied, so a process killed mid-copy can leave a truncated file there, and a rerun
 * then fails it with "output exists" (delete it by hand). The link() path has no such window.
 */
async function copyExclusive(tmp: string, path: string): Promise<void> {
  let out: FileHandle;
  try {
    out = await open(path, "wx", 0o600);
  } catch (err) {
    if (systemErrorCode(err) === "EEXIST") throw new OutputExists();
    throw asFsError("output", err);
  }
  try {
    const src = await open(tmp, "r");
    try {
      const buf = new Uint8Array(READ_SIZE);
      for (;;) {
        const { bytesRead } = await src.read(buf, 0, READ_SIZE, null);
        if (bytesRead === 0) break;
        await writeAll(out, buf.subarray(0, bytesRead));
      }
    } finally {
      await src.close().catch(() => {});
    }
    await out.sync();
    await out.close();
  } catch (err) {
    await out.close().catch(() => {});
    await unlink(path).catch(() => {});
    throw asFsError("output", err);
  }
}

/**
 * Makes the finished temp file `tmp` appear at `path` without ever replacing anything there:
 * `tmp` is hard-linked to `path` (link() fails with EEXIST atomically when the name is taken),
 * then unlinked. Any other link() error (no hard links on this file system: EPERM, ENOTSUP,
 * EMLINK, ...; whatever the code) falls back to copyExclusive, which is exclusive too, so the
 * fallback can never replace a file either. `check` (OutputOptions.check) is awaited right
 * before the copy. Removing `tmp` once the target exists is best effort: the write has
 * succeeded by then. An existing target throws OutputExists.
 */
async function publishNoReplace(
  tmp: string,
  path: string,
  check: OutputOptions["check"],
): Promise<void> {
  try {
    await link(tmp, path);
  } catch (err) {
    if (systemErrorCode(err) === "EEXIST") throw new OutputExists();
    await check?.("copy", tmp);
    await copyExclusive(tmp, path);
  }
  await unlink(tmp).catch(() => {});
}

/**
 * Writes `body` to `path` atomically: the bytes go to `<dir>/.ecs-<random>.tmp`
 * (created with mode 0600) in the target's directory (a name of fixed length, so a target
 * name of up to 255 bytes still has a temp name the file system accepts), which is
 * renamed over the target only once fully written and `opts.verified` has resolved. With
 * `opts.noReplace` it is published by publishNoReplace instead of renamed: a file
 * already at the target (even one created a moment ago) is never replaced, and the
 * write fails with OutputExists. `opts.check` is awaited before the temp file is opened,
 * before it is published and before the exclusive copy (see OutputOptions.check). On any
 * error the temp file is removed and the error rethrown, so no partial target is ever left
 * and an existing target is untouched. `path` may be relative (`./<name>`): the temp file
 * then is too, in the same directory. "-" writes to `opts.stdout` (not atomic: bytes reach
 * the sink as they arrive). Returns the number of bytes written.
 */
export async function writeOutputAtomic(
  path: string,
  body: ReadableStream<Uint8Array>,
  opts: OutputOptions = {},
): Promise<number> {
  if (path === "-") {
    if (opts.stdout === undefined) {
      await body.cancel().catch(() => {});
      throw new Error("stdout is not available");
    }
    return drainToSink(body, opts.stdout, opts.verified);
  }

  const tmp = join(dirname(path), `.ecs-${randomBytes(8).toString("hex")}.tmp`);
  let handle: FileHandle | undefined;
  try {
    await opts.check?.("open", tmp);
    handle = await tagFs("output", open(tmp, "wx", 0o600));
    const fh = handle;
    const written = await drain(body, (chunk) => tagFs("output", writeAll(fh, chunk)));
    await tagFs("output", handle.sync());
    await tagFs("output", handle.close());
    handle = undefined;
    await opts.verified;
    await opts.check?.("publish", tmp);
    if (opts.noReplace === true) await publishNoReplace(tmp, path, opts.check);
    else await tagFs("output", rename(tmp, path));
    return written;
  } catch (err) {
    // Release the source (e.g. an input file descriptor) if it was never read.
    await body.cancel(err).catch(() => {});
    await handle?.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

/**
 * Reads at most the first `n` bytes of a file, without reading the rest. `flags` are the open
 * flags (e.g. O_RDONLY | O_NOFOLLOW to refuse a symlink). System errors become FsError("input").
 */
export async function readPrefix(
  path: string,
  n: number,
  flags: string | number = "r",
): Promise<Uint8Array> {
  const handle = await tagFs("input", open(path, flags));
  try {
    const buf = new Uint8Array(n);
    let filled = 0;
    while (filled < n) {
      const { bytesRead } = await tagFs("input", handle.read(buf, filled, n - filled, filled));
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return buf.subarray(0, filled);
  } finally {
    await handle.close();
  }
}
