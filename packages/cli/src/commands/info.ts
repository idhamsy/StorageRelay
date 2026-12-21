import { HEADER_LENGTH, ciphertextSize, fingerprintOf, readHeader } from "@storagerelay/crypto";
import { readPrefix } from "../io.js";

/**
 * Describes an ECS1 file from its 96-byte header alone (no key needed).
 * Throws FormatError if the file is shorter than a header or malformed.
 */
export async function info(path: string): Promise<string[]> {
  const header = readHeader(await readPrefix(path, HEADER_LENGTH));
  return [
    `version: ${header.version}`,
    `key id: ${fingerprintOf(header.keyId)}`,
    `chunk size: ${header.chunkSize}`,
    `plaintext size: ${header.plaintextSize}`,
    `ciphertext size (expected): ${ciphertextSize(header.plaintextSize, header.chunkSize)}`,
  ];
}
