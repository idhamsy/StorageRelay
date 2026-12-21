import { stat } from "node:fs/promises";
import { deriveSubkeys, encryptFile, prepareFile } from "@storagerelay/crypto";
import type { CliIo } from "../main.js";
import { openInput, tagFs, writeOutputAtomic } from "../io.js";

export interface EncryptOptions {
  input: string; // path or "-" for stdin
  output: string; // path or "-" for stdout
  chunkSize: number;
  /** Plaintext size; required for stdin, where it cannot be measured up front. */
  size?: number | undefined;
}

const NOT_A_FILE =
  "input is not a regular file, so its size is not known up front: " +
  'send it on stdin with its size, like "storagerelay encrypt --size <bytes> - <out>"';

/**
 * Encrypts `input` into an ECS1 file at `output`. A file's plaintext size comes
 * from `stat`; if the file then yields more or fewer bytes (it changed while being
 * read), or stdin does not deliver exactly `size` bytes, the encrypt stream fails
 * with FormatError and no output is left behind. An input path that is not a regular
 * file (a folder, FIFO, device or socket) is refused before anything is opened, read
 * or written: its `stat` size is not its content's (and opening a FIFO can block).
 */
export async function encrypt(
  masterRaw: Uint8Array,
  opts: EncryptOptions,
  io: Pick<CliIo, "stdin" | "stdoutBinary">,
): Promise<void> {
  let plaintextSize = opts.size;
  if (opts.input !== "-") {
    const info = await tagFs("input", stat(opts.input));
    if (info.isDirectory()) throw new Error("input is a folder: encrypt takes one file");
    if (!info.isFile()) throw new Error(NOT_A_FILE);
    plaintextSize = info.size;
  }
  if (plaintextSize === undefined) throw new Error("plaintext size is unknown");
  const plan = await prepareFile(await deriveSubkeys(masterRaw), {
    plaintextSize,
    chunkSize: opts.chunkSize,
  });
  try {
    const body = openInput(opts.input, io.stdin).pipeThrough(encryptFile(plan));
    await writeOutputAtomic(opts.output, body, { stdout: io.stdoutBinary });
  } finally {
    plan.fileKeyRaw.fill(0);
  }
}
