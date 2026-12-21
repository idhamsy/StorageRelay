import { decryptPath, deriveSubkeys, encryptPath } from "@storagerelay/crypto";

export type NameMode = "encrypt" | "decrypt";

export interface NameOptions {
  /**
   * Encrypt only: the name limit, in bytes, of the storage the path is stored on (an integer of at
   * least 143). A stored name longer than it is given in its split form, as nested segments
   * (FORMAT.md 6.6), as the app writes it there; without it every stored name is whole.
   */
  maxNameLength?: number | undefined;
}

/**
 * Encrypts or decrypts every "/"-separated name of `path` (empty segments, as from a leading
 * "/", are kept). Decrypting reads a long name in either form: whole, or nested segments that
 * together are one name. An invalid plaintext segment or a stored name that fails to decrypt
 * (pieces without their last piece included) throws FormatError or IntegrityError.
 */
export async function transformName(
  masterRaw: Uint8Array,
  mode: NameMode,
  path: string,
  opts: NameOptions = {},
): Promise<string> {
  const subkeys = await deriveSubkeys(masterRaw);
  return mode === "encrypt"
    ? encryptPath(subkeys, path, { splitOver: opts.maxNameLength })
    : decryptPath(subkeys, path);
}
