/**
 * The SSH host-key types an SFTP remote's pin may be saved with (plan 2026-12-15, M3), shared by
 * the Worker, which asks a server for the pinned type first, and the web UI, which sends a type
 * only when it is one of these. One source, so the two cannot drift. Plain data: no imports, no
 * runtime APIs.
 */

/** The key types the app's host-key algorithms can show (`ssh-rsa` covers rsa-sha2-512 and -256). */
export const SFTP_HOST_KEY_TYPES = [
  "ssh-ed25519",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "ssh-rsa",
] as const;

export type SftpHostKeyType = (typeof SFTP_HOST_KEY_TYPES)[number];

/** True only for one of SFTP_HOST_KEY_TYPES, compared as a whole string (never an object lookup). */
export function isSftpHostKeyType(value: unknown): value is SftpHostKeyType {
  return typeof value === "string" && (SFTP_HOST_KEY_TYPES as readonly string[]).includes(value);
}
