import { KeyError, importMasterKey } from "@storagerelay/crypto";
import { readPrefix } from "./io.js";

export interface KeySource {
  key?: string;
  keyFile?: string;
  env?: NodeJS.ProcessEnv;
}

const ENV_VAR = "ECS_MASTER_KEY";

/** A valid key file is ~45 bytes (44 base64 chars plus a newline). */
const KEY_FILE_READ_LIMIT = 256;

/**
 * Reads a key file. Any failure becomes a KeyError with a fixed message that
 * names only the errno code: never the path or the system message, because a
 * user who swaps flags (`--key-file "$KEY"`) would otherwise see their key.
 */
async function readKeyFile(path: string): Promise<string> {
  try {
    return new TextDecoder().decode(await readPrefix(path, KEY_FILE_READ_LIMIT));
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    const suffix = typeof code === "string" && /^E[A-Z]+$/.test(code) ? ` (${code})` : "";
    throw new KeyError(`could not read --key-file${suffix}`);
  }
}

/** Trims a source; a blank value counts as not given. */
function nonBlank(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Resolves the raw 32-byte master key. Precedence: `--key`, then `--key-file`,
 * then the ECS_MASTER_KEY environment variable. Surrounding whitespace (such as
 * a trailing newline) is trimmed from every source, and a blank `--key` or
 * ECS_MASTER_KEY falls through to the next source. Never echoes key material.
 */
export async function resolveMasterKey(src: KeySource): Promise<Uint8Array> {
  let encoded = nonBlank(src.key);
  if (encoded === undefined && src.keyFile !== undefined) {
    // An explicitly named key file is never skipped: if it is empty,
    // importMasterKey rejects it with its own KeyError.
    encoded = (await readKeyFile(src.keyFile)).trim();
  }
  encoded ??= nonBlank(src.env?.[ENV_VAR]);
  if (encoded === undefined) {
    throw new KeyError(`no master key given: use --key, --key-file or ${ENV_VAR}`);
  }
  return importMasterKey(encoded);
}
