import { createDecryptStream, deriveSubkeys, type Subkeys } from "@storagerelay/crypto";
import type { CliIo } from "../main.js";
import { openInput, writeOutputAtomic, type OutputOptions } from "../io.js";

export const UNVERIFIED_WARNING =
  "warning: output is not verified until the end; discard it if this command fails\n";

function isEpipe(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "EPIPE";
}

/**
 * Decrypts the ECS1 ciphertext `input` into `output` (path or "-") and returns the
 * plaintext size. A file output is written atomically (0600 temp file, removed on
 * failure) and moved into place only after every chunk has been written and the
 * decrypt stream's `done` has resolved; with `opts.noReplace` an existing file there is
 * never replaced (OutputExists, see writeOutputAtomic). "-" streams to `opts.stdout`
 * before verification; if the reader closes it (EPIPE) after the whole input was
 * verified, returns undefined instead of failing. `opts.check` is passed to
 * writeOutputAtomic (OutputOptions.check).
 */
export async function decryptTo(
  subkeys: Subkeys,
  input: ReadableStream<Uint8Array>,
  output: string,
  opts: {
    stdout?: WritableStream<Uint8Array> | undefined;
    noReplace?: boolean;
    check?: OutputOptions["check"];
  } = {},
): Promise<number | undefined> {
  const stream = createDecryptStream(subkeys);
  let verified = false;
  stream.done.then(
    () => (verified = true),
    () => {},
  );
  try {
    await writeOutputAtomic(output, input.pipeThrough(stream), {
      stdout: opts.stdout,
      verified: stream.done,
      noReplace: opts.noReplace === true,
      check: opts.check,
    });
  } catch (err) {
    if (output === "-" && verified && isEpipe(err)) return undefined;
    throw err;
  }
  return (await stream.done).bytesWritten;
}

/**
 * Decrypts the ECS1 file `input` (path or "-") into `output` (path or "-") and
 * reports the plaintext size on stderr. Stdout output necessarily streams before
 * verification, so a warning is printed first and any integrity failure still
 * fails the command. If the reader closes stdout (EPIPE) after the whole file was
 * verified, the command ends quietly.
 */
export async function decrypt(
  masterRaw: Uint8Array,
  input: string,
  output: string,
  io: Pick<CliIo, "stdin" | "stdoutBinary" | "stderr">,
): Promise<void> {
  const subkeys = await deriveSubkeys(masterRaw);
  if (output === "-") io.stderr(UNVERIFIED_WARNING);
  const bytesWritten = await decryptTo(subkeys, openInput(input, io.stdin), output, {
    stdout: io.stdoutBinary,
  });
  if (bytesWritten !== undefined) io.stderr(`decrypted ${bytesWritten} bytes\n`);
}
