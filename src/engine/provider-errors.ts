/**
 * What an item ends with when the source or the destination answers with an error no retry fixes
 * (spec 2026-11-18 goal 2): a catalogue text of shared/item-messages.ts, never the provider's own
 * message. Only the error's class, its HTTP status and its code are looked at, and the code is the
 * one the adapter parsed from a structured field (an S3 `<Code>`, a sabre/WebDAV exception name, a
 * JSON `error.code` or `reason`, an SFTP status name): never the message, a URL, a host, a header
 * value, a key or a file name. The transfer (`classify`, transfer-whole.ts) and the plan
 * (`itemError`, plan.ts) both map through here. A code the app's adapters set themselves
 * (`path_too_long`, `concurrent_create`, `duplicate_name`, …) reaches here only from them: an
 * S3-compatible or WebDAV server's own code of that name is dropped (src/providers/http.ts
 * ADAPTER_CODES, audit B L2), so a server cannot pick another storage type's text.
 */
import {
  CONCURRENT_COPY,
  CONFLICT_AT_DESTINATION,
  DESTINATION_FULL,
  DESTINATION_GONE,
  DESTINATION_GONE_NO_STATUS,
  DESTINATION_TWINS,
  IN_THE_WAY,
  LOCKED_AT_STORAGE,
  NAME_CASE_CONFLICT,
  NAME_CHARACTER_REFUSED,
  NAME_REFUSED_BY_STORAGE,
  NOT_DOWNLOADABLE,
  PATH_TOO_LONG_TO_SEND,
  PCLOUD_WRITE_REFUSED,
  RESTRICTED_AT_SOURCE,
  SOURCE_ARCHIVED,
  SOURCE_PATH_TOO_LONG,
  TOO_LARGE_FOR_DESTINATION,
  TOO_LARGE_FOR_SERVER,
  accessDenied,
  authFailed,
  destinationGoneAt,
  notVisibleYet,
  partTooSlow,
  partsRefused,
  providerError,
  stillFailing,
  type MessageSide,
} from "../../shared/item-messages.js";
import type { RemoteType } from "../providers/registry.js";
import { AuthExpired, NotFound, type ProviderError } from "../providers/types.js";
import { DESTINATION_TOO_SLOW_CODE, SOURCE_TOO_SLOW_CODE } from "./streams.js";

/**
 * A code shown in a detail: a word of letters, digits, _ and - that starts with a letter. No "."
 * (no code the adapters set or a provider documents has one; a host or a file name has), no "/"
 * or ":". The texts' own guard, CODE in shared/item-messages.ts (`safeDetail`), accepts the same
 * words (and one that starts with a digit); keep the two in step.
 */
const CODE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

const statusOf = (status: unknown): number | null =>
  typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;

const codeOf = (code: unknown): string | null => (typeof code === "string" && CODE.test(code) ? code : null);

/**
 * "HTTP <status>", plus ", <code>" when there is a code of the safe form; without a status the
 * code alone; without either "no HTTP status". Always a string: a status that is not an HTTP
 * status (or not a number at all) counts as none, a code of another form (or not a string) is
 * dropped.
 */
export function errorDetail(status: number | null, code: string | null): string {
  const s = statusOf(status);
  const c = codeOf(code);
  if (s !== null) return c === null ? `HTTP ${s}` : `HTTP ${s}, ${c}`;
  return c ?? "no HTTP status";
}

/** Destination codes for a file and a folder under one name (a folder where a file goes, or the reverse). */
const IN_THE_WAY_CODES: ReadonlySet<string> = new Set(["not_a_file", "not_a_folder"]);
/** A full destination: OneDrive's 507 (`quota`), Graph, Drive and S3-compatible quota codes. */
const QUOTA_CODES: ReadonlySet<string> = new Set(["quota", "quotaLimitReached", "storageQuotaExceeded", "QuotaExceeded"]);
/** Drive's account-wide usage limits (a 403): they lift by themselves, so the next run tries again. */
const USAGE_LIMIT_CODES: ReadonlySet<string> = new Set(["dailyLimitExceeded", "quotaExceeded"]);
/**
 * Access refused on this item while the sign-in works (SFTP, Graph; Dropbox's write errors, which
 * come without a 403). Not `access_denied`: a token endpoint's 400 `access_denied`
 * (src/oauth/tokens.ts) keeps the generic text; only a pCloud destination's `access_denied` (its
 * 2003) is read, as PCLOUD_WRITE_REFUSED, in `mappedItemError`.
 */
const ACCESS_CODES: ReadonlySet<string> = new Set(["PermissionDenied", "accessDenied", "no_write_permission", "access_restricted"]);
/**
 * An SFTP server that refuses a parted upload (sftp.ts `partsRefusedError`): the code names the
 * refused request, and the text offers the remote's option "This server takes whole files only".
 */
const PARTS_REFUSED_CODES: ReadonlySet<string> = new Set(["PartsBeginUnsupported", "PartWriteUnsupported"]);
/**
 * A file locked at the storage (WebDAV 423 `Locked`, Nextcloud's `FileLocked`, Graph's
 * `resourceLocked`). Not Dropbox's `locked`: it is Fatal at once (no 423, no retries), so it reads
 * `providerError(side, "locked")` (a ruling of the Dropbox plan's Task 5 review).
 */
export const LOCK_CODES: ReadonlySet<string> = new Set(["Locked", "FileLocked", "resourceLocked"]);
/** A WebDAV 404 where nothing was just created (webdav.ts): the code names the request. */
const GONE_AT_CODES: ReadonlySet<string> = new Set(["PutNotFound", "MoveNotFound"]);
/** A WebDAV 404 for a folder or file the run had just created, after the retries (webdav.ts). */
export const NOT_VISIBLE_CODES: ReadonlySet<string> = new Set(["PutNotVisibleYet", "MoveNotVisibleYet"]);

/**
 * Codes that refuse the account's credentials, not one object (S3 and its compatibles, which answer
 * them with a 403 or a 400), and the OAuth token endpoint's codes (src/oauth/tokens.ts
 * `classifyTokenResponse`). An item that meets one reads `authFailed` ("reconnect the remote"),
 * and verify ends the run on one (`isRunLevel`, verify.ts).
 */
export const ACCOUNT_WIDE_403_CODES: ReadonlySet<string> = new Set([
  "InvalidAccessKeyId",
  "SignatureDoesNotMatch",
  "ExpiredToken",
  "InvalidToken",
  "RequestTimeTooSkewed",
  "AccountProblem",
  "InvalidClientTokenId",
  "invalid_grant",
  "invalid_client",
  "unauthorized_client",
]);

/**
 * Whether the file's name (the last segment of `path`) holds a character beyond the Basic
 * Multilingual Plane: 4 bytes in UTF-8, such as an emoji. An unpaired surrogate is not one.
 */
export function nameBeyondBmp(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  for (const ch of name) if ((ch.codePointAt(0) ?? 0) > 0xffff) return true;
  return false;
}

/**
 * The catalogue text for a non-retryable provider error `e` that `side` answered, or null when
 * the catalogue has no advice for it (the caller then shows `providerError`). `dstType`: the
 * destination remote's type; only a WebDAV destination's too-large error reads as a request limit
 * (TOO_LARGE_FOR_SERVER), any other type (or none given) gets TOO_LARGE_FOR_DESTINATION.
 * `dstPath`: the item's destination path, when the error came from writing it; a WebDAV 405 for
 * a name with a character beyond the BMP reads NAME_CHARACTER_REFUSED (Koofr, Gate B FINDING 10).
 * The name is only tested, never part of the text. A pCloud destination's `access_denied` (its
 * 2003) reads PCLOUD_WRITE_REFUSED: there write access is the pCloud app's, not the account's (the
 * pCloud plan's R14, Task 5); on the source side and on any other type the code is not read (the
 * generic text with it). The code `path_too_long` (a path the adapter refused to send, before any
 * request; only src/providers/pcloud.ts sets it, so no other type's text changes, and the browse
 * API's own `path_too_long` is an ApiError, not a provider error) reads PATH_TOO_LONG_TO_SEND or
 * SOURCE_PATH_TOO_LONG (the pCloud plan of 2026-11-29, 10.2).
 */
export function mappedItemError(e: ProviderError, side: MessageSide, dstType?: RemoteType, dstPath?: string): string | null {
  const status = statusOf(e.status);
  const code = typeof e.code === "string" ? e.code : null;
  const has = (set: ReadonlySet<string>) => code !== null && set.has(code);
  const dst = side === "destination";
  // Before the 403 split: Ceph RGW answers a full quota with a 403 QuotaExceeded (an AuthExpired).
  if (dst && has(QUOTA_CODES)) return DESTINATION_FULL;
  // A refused key or signature (an S3 403 InvalidAccessKeyId, SignatureDoesNotMatch, …): reconnect.
  if (has(ACCOUNT_WIDE_403_CODES)) return authFailed(side);
  if (e instanceof AuthExpired) return status === 403 ? accessDenied(side) : authFailed(side);
  if (code === "name_case_conflict") return NAME_CASE_CONFLICT;
  // A path the adapter could not send (pCloud, before any request; 10.2): before the status rows.
  if (code === "path_too_long") return dst ? PATH_TOO_LONG_TO_SEND : SOURCE_PATH_TOO_LONG;
  if (dst && has(IN_THE_WAY_CODES)) return IN_THE_WAY;
  if (dst && code === "duplicate_name") return DESTINATION_TWINS;
  // Google Drive's D20: another copy of the name won the race and does not hold exactly our bytes.
  if (dst && code === "concurrent_create") return CONCURRENT_COPY;
  if (!dst && code === "InvalidObjectState") return SOURCE_ARCHIVED;
  if (dst && (status === 413 || code === "EntityTooLarge")) {
    return dstType === "webdav" ? TOO_LARGE_FOR_SERVER : TOO_LARGE_FOR_DESTINATION;
  }
  if (dst && status === 507) return DESTINATION_FULL;
  if (dst && code !== null && PARTS_REFUSED_CODES.has(code)) return partsRefused(code);
  if (code !== null && USAGE_LIMIT_CODES.has(code)) return stillFailing(code);
  // Dropbox's codes (its endpoint errors carry no status unless they are a conflict, R17): each
  // read before a 409 could make them CONFLICT_AT_DESTINATION.
  if (dst && code === "name_refused") return NAME_REFUSED_BY_STORAGE;
  // Koofr answered a write of a name with an emoji with 405 (measured 2026-12-01 with one name; its
  // web app refused it too). Read the same way for any character beyond the BMP. Any other 405,
  // and a 405 elsewhere, keeps the generic text.
  if (dst && dstType === "webdav" && status === 405 && dstPath !== undefined && nameBeyondBmp(dstPath)) {
    return NAME_CHARACTER_REFUSED;
  }
  if (!dst && code === "path_restricted_content") return RESTRICTED_AT_SOURCE;
  if (!dst && code === "unsupported_file") return NOT_DOWNLOADABLE;
  // pCloud's 2003 on a write: the remedy is the pCloud app's write access or the folder, not an account's permission.
  if (dst && dstType === "pcloud" && code === "access_denied") return PCLOUD_WRITE_REFUSED;
  if (status === 403 || has(ACCESS_CODES)) return accessDenied(side);
  if (dst && status === 409) return CONFLICT_AT_DESTINATION;
  if (dst && e instanceof NotFound) {
    if (code !== null && GONE_AT_CODES.has(code)) return destinationGoneAt(code);
    // "(HTTP 404)" only when the error came with a status (Dropbox's, SFTP's and some of Drive's do not).
    return status === null ? DESTINATION_GONE_NO_STATUS : DESTINATION_GONE;
  }
  return null;
}

/**
 * The item error for a non-retryable provider error `e` that `side` answered: the catalogue's
 * advice (`mappedItemError`, `dstType` and `dstPath` as there), else `providerError` with the
 * status and code. Total: never throws.
 */
export function providerItemError(e: ProviderError, side: MessageSide, dstType?: RemoteType, dstPath?: string): string {
  return mappedItemError(e, side, dstType, dstPath) ?? providerError(side, errorDetail(e.status, e.code));
}

/**
 * The item error for a temporary error that outlasted the retries, from its persisted code (Task
 * 5). A part the watch stopped on the step's last try (plan 2026-11-29-pcloud-api, 10.7, R26)
 * reads the slow text of its side, never `stillFailing` with the code.
 */
export function persistedItemError(code: string): string {
  if (code === SOURCE_TOO_SLOW_CODE) return partTooSlow("source");
  if (code === DESTINATION_TOO_SLOW_CODE) return partTooSlow("destination");
  if (LOCK_CODES.has(code)) return LOCKED_AT_STORAGE;
  if (NOT_VISIBLE_CODES.has(code)) return notVisibleYet(code);
  return stillFailing(code);
}
