import { parseArgs } from "node:util";
import {
  DEFAULT_CHUNK_SIZE,
  FormatError,
  IntegrityError,
  KeyError,
  LONG_NAME_SEGMENT,
  MAX_CHUNK_SIZE,
  MIN_CHUNK_SIZE,
  ciphertextSize,
} from "@storagerelay/crypto";
import { decrypt } from "./commands/decrypt.js";
import { encrypt } from "./commands/encrypt.js";
import { fingerprint } from "./commands/fingerprint.js";
import { info } from "./commands/info.js";
import { transformName } from "./commands/name.js";
import {
  RESTORE_NOTE,
  resolveEncryptedDir,
  resolveRestoreDirs,
  restore,
} from "./commands/restore.js";
import {
  listVersions,
  parseTime,
  parseVersionPath,
  restoreVersions,
} from "./commands/versions.js";
import { FsError, printable, systemErrorCode, type StdinSource } from "./io.js";
import { resolveMasterKey } from "./key.js";

export interface CliIo {
  /** Text output (help, fingerprints, info). */
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  env: NodeJS.ProcessEnv;
  /** Read only when a command's input is "-"; a thunk is called at most once, on first use. */
  stdin?: StdinSource;
  /** Binary sink for a command's output "-"; without it, writing to "-" fails. */
  stdoutBinary?: WritableStream<Uint8Array>;
}

export const EXIT_OK = 0;
export const EXIT_OTHER = 1;
export const EXIT_USAGE = 2;
export const EXIT_KEY = 3;
export const EXIT_INTEGRITY = 4;

export const USAGE = `usage: storagerelay <command> [options]

commands:
  fingerprint                         print the 16-hex fingerprint of the master key
  info <file>                         print an encrypted file's header (no key needed)
  encrypt [--chunk-size N] [--size N] <in|-> <out|->
                                      encrypt a file ("-" = stdin/stdout;
                                      --size N, the input size, is required for stdin)
                                      a pipe or device: send it on stdin with --size
  decrypt <in|-> <out|->              decrypt and verify a file ("-" = stdin/stdout)
  name encrypt [--max-name-length N] <path>
                                      encrypt a file path's names; with
                                      --max-name-length (the storage's name
                                      limit in bytes, 143 or more) a longer
                                      encrypted name is given as the nested
                                      folders it is stored as there
  name decrypt <path>                 decrypt a stored path's names, a long
                                      name stored as nested folders included
  restore [--plain-names] [--overwrite] <encrypted-dir> <output-dir>
                                      decrypt a downloaded backup tree
                                      (--overwrite replaces files already
                                      in output-dir; otherwise they fail;
                                      a top-level .ecs-versions folder of
                                      previous versions is skipped: use
                                      the versions commands for those)
  versions list [--plain-names] <encrypted-dir>
                                      list the previous versions in a
                                      downloaded backup's .ecs-versions
                                      folder: time, stored size, path
  versions restore [--plain-names] [--path <file-or-folder>]
                   [--at <UTC time>] <encrypted-dir> <output-dir>
                                      decrypt previous versions, each as
                                      <name>.<stamp>.<ext>; with --at (like
                                      2026-11-11T09:30:00Z), for each file
                                      the version live at that time, under
                                      its own name; --path limits it to one
                                      file or folder; an existing file in
                                      output-dir is never replaced

key options (precedence: --key, then --key-file, then ECS_MASTER_KEY):
  --key <base64>                      master key as base64 (visible in process listings)
  --key-file <path>                   file containing the base64 master key
  -h, --help                          show this help
`;

class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

function exitCodeFor(err: unknown): number {
  if (err instanceof UsageError) return EXIT_USAGE;
  if (err instanceof KeyError) return EXIT_KEY;
  if (err instanceof IntegrityError || err instanceof FormatError) return EXIT_INTEGRITY;
  return EXIT_OTHER;
}

/**
 * The text after "error: ". A Node system error that was not tagged with a role (FsError
 * messages are already fixed) is reduced to its code: its message names a path, which may be a
 * key typed in the wrong place.
 */
function errorMessage(err: unknown): string {
  const code = systemErrorCode(err);
  if (code !== undefined && !(err instanceof FsError)) return `file system error (${code})`;
  return err instanceof Error ? err.message : String(err);
}

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        key: { type: "string" },
        "key-file": { type: "string" },
        "chunk-size": { type: "string" },
        size: { type: "string" },
        "plain-names": { type: "boolean" },
        overwrite: { type: "boolean" },
        at: { type: "string" },
        path: { type: "string" },
        "max-name-length": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
      // Node's message quotes the whole argument, which may be a key typed in the wrong place:
      // echo only a plausible option name.
      const option = /^Unknown option '([^']*)'/.exec((err as Error).message)?.[1];
      throw new UsageError(
        option !== undefined && /^--?[a-z][a-z-]{0,31}$/.test(option)
          ? `unknown option: ${option}`
          : "unknown option",
      );
    }
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
}

function expectPositionals(command: string, args: string[], names: string[]): void {
  if (args.length !== names.length) {
    const want = names.map((n) => `<${n}>`).join(" ");
    throw new UsageError(`${command} expects ${want || "no arguments"}`);
  }
}

/** Parses a non-negative safe integer option value (decimal digits only). */
function parseCount(flag: string, value: string): number {
  const n = Number(value);
  if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(n)) {
    throw new UsageError(`--${flag} must be a non-negative integer`);
  }
  return n;
}

/** The value of `--max-name-length`: a name limit in bytes, at least a piece's 143 (FORMAT.md 6.6). */
function parseNameLimit(value: string): number {
  const n = Number(value);
  if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(n) || n < LONG_NAME_SEGMENT) {
    throw new UsageError(`--max-name-length must be a number of bytes, ${LONG_NAME_SEGMENT} or more`);
  }
  return n;
}

function parseEncryptOptions(
  input: string,
  values: { "chunk-size"?: string | undefined; size?: string | undefined },
): { chunkSize: number; size?: number } {
  let chunkSize = DEFAULT_CHUNK_SIZE;
  if (values["chunk-size"] !== undefined) {
    chunkSize = parseCount("chunk-size", values["chunk-size"]);
    if (chunkSize < MIN_CHUNK_SIZE || chunkSize > MAX_CHUNK_SIZE) {
      throw new UsageError(`--chunk-size must be between ${MIN_CHUNK_SIZE} and ${MAX_CHUNK_SIZE}`);
    }
  }
  if (input !== "-") {
    if (values.size !== undefined) {
      throw new UsageError("--size is only valid when reading from stdin");
    }
    return { chunkSize };
  }
  if (values.size === undefined) {
    throw new UsageError("--size is required when reading from stdin");
  }
  const size = parseCount("size", values.size);
  try {
    ciphertextSize(size, chunkSize);
  } catch (err) {
    if (err instanceof FormatError) throw new UsageError("--size is too large");
    throw err;
  }
  return { chunkSize, size };
}

/** Runs the CLI and returns the process exit code; never calls process.exit. */
export async function run(argv: string[], io: CliIo): Promise<number> {
  try {
    const { values, positionals } = parse(argv);
    const [command, ...args] = positionals;
    if (values.help) {
      io.stdout(USAGE);
      return EXIT_OK;
    }
    if (command === undefined) {
      io.stderr(USAGE);
      return EXIT_USAGE;
    }
    const keySource = () =>
      resolveMasterKey({
        ...(values.key !== undefined && { key: values.key }),
        ...(values["key-file"] !== undefined && { keyFile: values["key-file"] }),
        env: io.env,
      });

    if (command !== "encrypt") {
      for (const flag of ["chunk-size", "size"] as const) {
        if (values[flag] !== undefined) {
          throw new UsageError(`--${flag} is only valid with encrypt`);
        }
      }
    }

    const versionsRestore = command === "versions" && args[0] === "restore";
    if (values["plain-names"] !== undefined && command !== "restore" && command !== "versions") {
      throw new UsageError("--plain-names is only valid with restore and versions");
    }
    if (values.overwrite !== undefined && versionsRestore) {
      throw new UsageError(
        "--overwrite is not valid with versions restore: a version never replaces a file",
      );
    }
    if (values.overwrite !== undefined && command !== "restore") {
      throw new UsageError("--overwrite is only valid with restore");
    }
    for (const flag of ["at", "path"] as const) {
      if (values[flag] !== undefined && !versionsRestore) {
        throw new UsageError(`--${flag} is only valid with versions restore`);
      }
    }
    if (values["max-name-length"] !== undefined && !(command === "name" && args[0] === "encrypt")) {
      throw new UsageError("--max-name-length is only valid with name encrypt");
    }

    switch (command) {
      case "fingerprint": {
        expectPositionals(command, args, []);
        io.stdout(`${await fingerprint(await keySource())}\n`);
        return EXIT_OK;
      }
      case "info": {
        expectPositionals(command, args, ["file"]);
        io.stdout(`${(await info(args[0] as string)).join("\n")}\n`);
        return EXIT_OK;
      }
      case "encrypt": {
        expectPositionals(command, args, ["input", "output"]);
        const [input, output] = args as [string, string];
        const sizes = parseEncryptOptions(input, values);
        await encrypt(await keySource(), { input, output, ...sizes }, io);
        return EXIT_OK;
      }
      case "decrypt": {
        expectPositionals(command, args, ["input", "output"]);
        const [input, output] = args as [string, string];
        await decrypt(await keySource(), input, output, io);
        return EXIT_OK;
      }
      case "name": {
        expectPositionals(command, args, ["encrypt|decrypt", "path"]);
        const [mode, path] = args as [string, string];
        if (mode !== "encrypt" && mode !== "decrypt") {
          throw new UsageError("name expects encrypt or decrypt");
        }
        const limit = values["max-name-length"];
        const maxNameLength = limit === undefined ? undefined : parseNameLimit(limit);
        const transformed = await transformName(await keySource(), mode, path, { maxNameLength });
        // A decrypted name is attacker-influenced text: escape it like restore does.
        io.stdout(`${mode === "decrypt" ? printable(transformed) : transformed}\n`);
        return EXIT_OK;
      }
      case "restore": {
        expectPositionals(command, args, ["encrypted-dir", "output-dir"]);
        const [encryptedDir, outputDir] = args as [string, string];
        const dirs = await resolveRestoreDirs(encryptedDir, outputDir);
        if (dirs === null) {
          throw new UsageError(
            "encrypted-dir and output-dir must not be the same directory or inside one another",
          );
        }
        const plainNames = values["plain-names"] === true;
        const overwrite = values.overwrite === true;
        const result = await restore(await keySource(), dirs, { plainNames, overwrite }, io);
        // Nothing restored and some file named another key: a wrong key, even if other files
        // failed differently (e.g. one too short to hold a header fails on its name instead).
        if (result.ok === 0 && result.keyErrors > 0) return EXIT_KEY;
        // Restoring nothing is never success: an empty folder, or one holding only skipped files or
        // leftover temporary uploads, is not the backup the user meant.
        if (result.ok === 0 && (result.skipped > 0 || result.leftovers > 0 || result.files === 0)) {
          io.stderr("error: nothing restored\n");
          return EXIT_INTEGRITY;
        }
        if (result.failed > 0) return EXIT_INTEGRITY;
        // Success says only that the files in the folder were restored; a file the app never copied
        // is not in it (docs/recovery.md, "Files the app could not copy").
        io.stderr(RESTORE_NOTE);
        return EXIT_OK;
      }
      case "versions": {
        const [mode, ...rest] = args;
        const plainNames = values["plain-names"] === true;
        if (mode === "list") {
          expectPositionals("versions list", rest, ["encrypted-dir"]);
          const encryptedDir = await resolveEncryptedDir(rest[0] as string);
          const listed = await listVersions(await keySource(), encryptedDir, { plainNames }, io);
          if (listed.failed > 0) return EXIT_INTEGRITY;
          if (listed.versions === 0) {
            // Like restore: an empty answer usually means the wrong folder or the wrong mode.
            io.stderr("error: no previous versions found\n");
            return EXIT_INTEGRITY;
          }
          return EXIT_OK;
        }
        if (mode !== "restore") throw new UsageError("versions expects list or restore");
        expectPositionals("versions restore", rest, ["encrypted-dir", "output-dir"]);
        let path: string | undefined;
        if (values.path !== undefined) {
          const parsed = parseVersionPath(values.path);
          if (parsed === null) {
            throw new UsageError("--path must be a file or folder path like docs/report.docx");
          }
          path = parsed;
        }
        let at: number | undefined;
        if (values.at !== undefined) {
          const parsed = parseTime(values.at);
          if (parsed === null) {
            throw new UsageError(
              "--at must be a UTC time like 2026-11-11T09:30:00Z, " +
                "or a stamp like 20261111T093000123Z",
            );
          }
          at = parsed;
        }
        const [encryptedDir, outputDir] = rest as [string, string];
        const dirs = await resolveRestoreDirs(encryptedDir, outputDir);
        if (dirs === null) {
          throw new UsageError(
            "encrypted-dir and output-dir must not be the same directory or inside one another",
          );
        }
        const result = await restoreVersions(
          await keySource(),
          dirs,
          { plainNames, ...(path !== undefined && { path }), ...(at !== undefined && { at }) },
          io,
        );
        // As restore: a wrong key when nothing was restored and some version named another key.
        if (result.ok === 0 && result.keyErrors > 0) return EXIT_KEY;
        // Restoring nothing is never success (no versions, none under --path, none after --at).
        if (result.ok === 0 && result.failed === 0) {
          io.stderr("error: nothing restored\n");
          return EXIT_INTEGRITY;
        }
        return result.failed === 0 ? EXIT_OK : EXIT_INTEGRITY;
      }
      default:
        // Echo only plausible command names, never e.g. a key typed in the wrong place.
        throw new UsageError(
          /^[a-z-]{1,32}$/.test(command) ? `unknown command: ${command}` : "unknown command",
        );
    }
  } catch (err) {
    io.stderr(`error: ${errorMessage(err)}\n`);
    return exitCodeFor(err);
  }
}
