/**
 * Dropbox's content hash, as the fake Dropbox server (./fake-dropbox.ts) reports it in
 * `content_hash`. Written from Dropbox's "Content hash" page
 * (https://docs.dropboxapi.com/dropbox-api/docs/technical-reference/content-hash, read
 * 2026-11-27), not from the adapter:
 *
 * 1. "Split the file into blocks of 4 MB (4,194,304 or 4 * 1024 * 1024 bytes). The last block
 *    (if any) may be smaller than 4 MB."
 * 2. "Compute the hash of each block using SHA-256."
 * 3. "Concatenate the hash of all blocks in the binary format to form a single binary string."
 * 4. "Compute the hash of the concatenated string using SHA-256. Output the resulting hash in
 *    hexadecimal format."
 *
 * "Note there is no block for an empty file of zero length. In this case an empty string would be
 * formed in step 3 above", so the empty file hashes to SHA-256 of nothing.
 *
 * Checked in test/worker/fake-dropbox.test.ts against the page's worked example (three block
 * digests and the final hash) and against a value Dropbox itself answered at Gate 0 (a file of
 * the one byte "x"). Web-standard APIs only: runs in Node and in workerd.
 */
import { concat, hex } from "./common.js";

/** The block size of the content hash: 4 MiB. */
export const DROPBOX_HASH_BLOCK = 4 * 1024 * 1024;

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

/** Steps 1 and 2: the SHA-256 digest of each 4 MiB block (none for an empty file). */
export async function dropboxBlockDigests(bytes: Uint8Array): Promise<Uint8Array[]> {
  const out: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; at += DROPBOX_HASH_BLOCK) {
    out.push(await sha256(bytes.subarray(at, Math.min(bytes.length, at + DROPBOX_HASH_BLOCK))));
  }
  return out;
}

/** Steps 3 and 4: the content hash from the block digests, as 64 lower-case hex characters. */
export async function combineBlockDigests(digests: Uint8Array[]): Promise<string> {
  return hex(await sha256(concat(digests)));
}

/** The content hash of `bytes`, as Dropbox reports it in `content_hash`. */
export async function dropboxContentHash(bytes: Uint8Array): Promise<string> {
  return combineBlockDigests(await dropboxBlockDigests(bytes));
}
