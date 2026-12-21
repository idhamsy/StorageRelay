/**
 * The largest request body the app sends (plan 2026-11-22, R11), shared by the Worker, whose
 * engine and adapters keep every upload request under it, and the web UI, which tells the user
 * what part size an S3-type destination really gets. One source, so the two cannot drift.
 * Plain data: no imports, no runtime APIs.
 *
 * Cloudflare limits each request body a Durable Object (so a Workflow) sends with fetch() to
 * 100 MiB and answers a larger one with HTTP 413; streaming does not get around it. A part, or a
 * whole file, of at most 96 MiB stays under it in every transform: encrypted, a 96 MiB file is
 * 96 + 96 × (1 MiB + 16) = 100,664,928 bytes (FORMAT.md §3, §4), 4,192,672 bytes under the limit.
 */

/** Cloudflare's limit on one request body a Durable Object (so a Workflow) sends with fetch(): 100 MiB. */
export const CLOUDFLARE_REQUEST_BODY_LIMIT = 104_857_600;
/** The largest part, in MiB, sent in one request (R11). */
export const MAX_REQUEST_PART_MIB = 96;
/** The largest request body the app sends: an encrypted file of 96 MiB (96-byte header, 96 chunks of 1 MiB + 16). */
export const MAX_REQUEST_BODY = 96 + MAX_REQUEST_PART_MIB * (1_048_576 + 16); // 100,664,928
