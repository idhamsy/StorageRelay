// The mapping of a provider error to the item message (fixes after the R2 run, Task 4): every
// non-retryable error the source or the destination answers with becomes a catalogue text of
// shared/item-messages.ts, built from the error's class, status and code only.
import { describe, expect, it } from "vitest";
import {
  CONFLICT_AT_DESTINATION,
  DESTINATION_FULL,
  DESTINATION_GONE,
  DESTINATION_GONE_NO_STATUS,
  DESTINATION_TWINS,
  DOCUMENTED_MESSAGES,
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
} from "../../../shared/item-messages.js";
import { DESTINATION_TOO_SLOW_CODE, SOURCE_TOO_SLOW_CODE } from "../../../src/engine/streams.js";
import {
  ACCOUNT_WIDE_403_CODES,
  LOCK_CODES,
  NOT_VISIBLE_CODES,
  errorDetail,
  mappedItemError,
  nameBeyondBmp,
  persistedItemError,
  providerItemError,
} from "../../../src/engine/provider-errors.js";
import type { RemoteType } from "../../../src/providers/registry.js";
import { AuthExpired, Fatal, NotFound, type ProviderError } from "../../../src/providers/types.js";

/** The text with its DETAIL or CODE put back as the catalogue writes it (DOCUMENTED_MESSAGES). */
const template = (text: string) =>
  text
    .replace(/(no advice for) \([^)]*\)/, "$1 (DETAIL)")
    .replace(/(every try met a temporary error) \([^)]*\)/, "$1 (CODE)")
    .replace(/(does not accept a file uploaded in parts) \([^)]*\)/, "$1 (CODE)")
    .replace(/(the upload this file was going to) \(HTTP 404, [^)]*\)/, "$1 (HTTP 404, CODE)");

const ROWS: [ProviderError, MessageSide, string][] = [
  [new Fatal("webdav PUT failed: HTTP 413", { status: 413 }), "destination", TOO_LARGE_FOR_DESTINATION],
  [new Fatal("s3 PutObject failed: HTTP 400 (EntityTooLarge)", { status: 400, code: "EntityTooLarge" }), "destination", TOO_LARGE_FOR_DESTINATION],
  [new Fatal("destination is full", { status: 507 }), "destination", DESTINATION_FULL],
  [new Fatal("x", { status: 507, code: "quota" }), "destination", DESTINATION_FULL],
  [new Fatal("x", { status: 403, code: "storageQuotaExceeded" }), "destination", DESTINATION_FULL],
  [new Fatal("x", { status: 403, code: "quotaLimitReached" }), "destination", DESTINATION_FULL],
  [new Fatal("x", { status: 403, code: "QuotaExceeded" }), "destination", DESTINATION_FULL],
  [new Fatal("x", { status: 403, code: "quotaExceeded" }), "source", stillFailing("quotaExceeded")],
  [new Fatal("x", { status: 403, code: "dailyLimitExceeded" }), "destination", stillFailing("dailyLimitExceeded")],
  [new AuthExpired("x", { status: 403 }), "source", accessDenied("source")],
  [new AuthExpired("x", { status: 401 }), "destination", authFailed("destination")],
  [new AuthExpired("x"), "source", authFailed("source")],
  // A refused key or signature reads "reconnect", whatever the class and status (final review, A2).
  [new AuthExpired("x", { status: 403, code: "InvalidAccessKeyId" }), "destination", authFailed("destination")],
  [new AuthExpired("x", { status: 403, code: "SignatureDoesNotMatch" }), "source", authFailed("source")],
  [new Fatal("x", { status: 400, code: "ExpiredToken" }), "destination", authFailed("destination")],
  // A destination quota code is tested before the 403 split: Ceph RGW answers QuotaExceeded with a 403.
  [new AuthExpired("x", { status: 403, code: "QuotaExceeded" }), "destination", DESTINATION_FULL],
  [new AuthExpired("x", { status: 403, code: "QuotaExceeded" }), "source", accessDenied("source")],
  [new Fatal("x", { status: 403, code: "accessDenied" }), "destination", accessDenied("destination")],
  [new Fatal("x", { code: "PermissionDenied" }), "source", accessDenied("source")],
  [new Fatal("x", { status: 403 }), "destination", accessDenied("destination")],
  [new Fatal("x", { status: 409 }), "destination", CONFLICT_AT_DESTINATION],
  [new Fatal("x", { status: 409, code: "not_a_folder" }), "destination", IN_THE_WAY],
  [new Fatal("x", { code: "not_a_file" }), "destination", IN_THE_WAY],
  [new Fatal("x", { code: "duplicate_name" }), "destination", DESTINATION_TWINS],
  [new Fatal("x", { code: "name_case_conflict" }), "destination", NAME_CASE_CONFLICT],
  [new Fatal("x", { status: 403, code: "InvalidObjectState" }), "source", SOURCE_ARCHIVED],
  [new NotFound("x", { status: 404 }), "destination", DESTINATION_GONE],
  // A WebDAV 404 the adapter named (2026-11-22): the text says which request met it.
  [new NotFound("x", { status: 404, code: "PutNotFound" }), "destination", destinationGoneAt("PutNotFound")],
  [new NotFound("x", { status: 404, code: "MoveNotFound" }), "destination", destinationGoneAt("MoveNotFound")],
  [new NotFound("x", { status: 404, code: "NotFound" }), "destination", DESTINATION_GONE],
  [new Fatal("x", { status: 400, code: "InvalidRequest" }), "source", providerError("source", "HTTP 400, InvalidRequest")],
  [new Fatal("sftp write failed: SftpFailure", { code: "SftpFailure" }), "destination", providerError("destination", "SftpFailure")],
  // An SFTP server that writes whole files only (2026-11-21): the code names the refused request.
  [new Fatal("x", { code: "PartsBeginUnsupported" }), "destination", partsRefused("PartsBeginUnsupported")],
  [new Fatal("x", { code: "PartWriteUnsupported" }), "destination", partsRefused("PartWriteUnsupported")],
  [new Fatal("x", { code: "PartWriteUnsupported" }), "source", providerError("source", "PartWriteUnsupported")],
  [new Fatal("sftp write failed: Unsupported", { code: "Unsupported" }), "destination", providerError("destination", "Unsupported")],
  [new Fatal("webdav GET returned a different range than requested"), "source", providerError("source", "no HTTP status")],
  // Dropbox (Dropbox plan Task 5): its endpoint errors carry no status unless a tag is `conflict` (R17).
  [new Fatal("x", { code: "name_refused" }), "destination", NAME_REFUSED_BY_STORAGE],
  [new Fatal("x", { code: "path_restricted_content" }), "source", RESTRICTED_AT_SOURCE],
  [new Fatal("x", { code: "unsupported_file" }), "source", NOT_DOWNLOADABLE],
  [new Fatal("x", { code: "no_write_permission" }), "destination", accessDenied("destination")],
  [new Fatal("x", { code: "access_restricted" }), "source", accessDenied("source")],
  [new Fatal("x", { code: "access_restricted" }), "destination", accessDenied("destination")],
  [new Fatal("x", { code: "team_folder" }), "destination", providerError("destination", "team_folder")],
  [new Fatal("x", { code: "path_team_folder" }), "destination", providerError("destination", "path_team_folder")],
  [new Fatal("x", { code: "quota" }), "destination", DESTINATION_FULL],
  [new Fatal("x", { status: 409, code: "path_conflict_file" }), "destination", CONFLICT_AT_DESTINATION],
  [new Fatal("x", { code: "name_case_conflict" }), "destination", NAME_CASE_CONFLICT],
  [new NotFound("x", { code: "path_not_found" }), "destination", DESTINATION_GONE_NO_STATUS],
  [new NotFound("dropbox upload session expired", { code: "lookup_failed_not_found" }), "destination", DESTINATION_GONE_NO_STATUS],
  [new NotFound("x"), "destination", DESTINATION_GONE_NO_STATUS],
  // A destination-only or source-only Dropbox code on the other side gets the generic text.
  [new Fatal("x", { code: "path_restricted_content" }), "destination", providerError("destination", "path_restricted_content")],
  [new Fatal("x", { code: "unsupported_file" }), "destination", providerError("destination", "unsupported_file")],
  [new Fatal("x", { code: "name_refused" }), "source", providerError("source", "name_refused")],
  // Dropbox's `locked` is Fatal at once: no lock text (it says HTTP 423 and "kept answering").
  [new Fatal("x", { code: "locked" }), "destination", providerError("destination", "locked")],
  // pCloud (the plan of 2026-11-29, 10.2): a path the adapter refused to send, before any request.
  // No dstType guard: `grep -rn path_too_long src/providers` names pcloud.ts only, so no other
  // type's text changes; the browse API's own path_too_long is an ApiError, not a provider error.
  [new Fatal("pcloud stat: the path is too long for pCloud", { code: "path_too_long" }), "destination", PATH_TOO_LONG_TO_SEND],
  [new Fatal("pcloud read: the path is too long for pCloud", { code: "path_too_long" }), "source", SOURCE_PATH_TOO_LONG],
];

describe("providerItemError", () => {
  it.each(ROWS)("%s on %s", (e, side, text) => expect(providerItemError(e, side)).toBe(text));

  it("a destination's concurrent_create (Google Drive: two copies of one name at the same moment) reads its own text; on the source side the generic one", () => {
    const e = new Fatal("gdrive: another writer created this file at the same time", { code: "concurrent_create" });
    const text =
      "not copied: another copy of this file reached Google Drive at the same moment, so the app kept the first one and removed this one. The next run copies the file again.";
    expect(mappedItemError(e, "destination", "gdrive")).toBe(text);
    expect(providerItemError(e, "destination")).toBe(text);
    expect(DOCUMENTED_MESSAGES).toContain(text);
    expect(providerItemError(e, "source")).toBe(providerError("source", "concurrent_create"));
  });

  it("the too-large text names WebDAV's request limit only for a WebDAV destination", () => {
    const e413 = new Fatal("webdav PUT failed: HTTP 413", { status: 413 });
    const entity = new Fatal("s3 PutObject failed: HTTP 400 (EntityTooLarge)", { status: 400, code: "EntityTooLarge" });
    expect(providerItemError(e413, "destination", "webdav")).toBe(TOO_LARGE_FOR_SERVER);
    expect(providerItemError(entity, "destination", "webdav")).toBe(TOO_LARGE_FOR_SERVER);
    for (const t of ["s3", "onedrive", "gdrive", "sftp"] as RemoteType[]) {
      expect(providerItemError(e413, "destination", t), t).toBe(TOO_LARGE_FOR_DESTINATION);
      expect(providerItemError(entity, "destination", t), t).toBe(TOO_LARGE_FOR_DESTINATION);
    }
    expect(providerItemError(e413, "destination")).toBe(TOO_LARGE_FOR_DESTINATION);
  });

  it("a 413, a 507, a 409, a NotFound or a destination-only code on the source side gets the generic text, not a destination text", () => {
    const cases: [ProviderError, string][] = [
      [new Fatal("x", { status: 413 }), "HTTP 413"],
      [new Fatal("x", { status: 400, code: "EntityTooLarge" }), "HTTP 400, EntityTooLarge"],
      [new Fatal("x", { status: 507 }), "HTTP 507"],
      [new Fatal("x", { status: 507, code: "quota" }), "HTTP 507, quota"],
      [new Fatal("x", { status: 409 }), "HTTP 409"],
      [new Fatal("x", { code: "not_a_file" }), "not_a_file"],
      [new Fatal("x", { code: "duplicate_name" }), "duplicate_name"],
      [new NotFound("x", { status: 404 }), "HTTP 404"],
    ];
    for (const [e, detail] of cases) {
      for (const dstType of ["webdav", "s3", undefined] as const) {
        expect(providerItemError(e, "source", dstType), `${detail} (${dstType})`).toBe(providerError("source", detail));
      }
    }
    // And InvalidObjectState (an archived source object) is a source text only.
    expect(providerItemError(new Fatal("x", { status: 403, code: "InvalidObjectState" }), "destination")).toBe(
      accessDenied("destination"),
    );
  });

  it("never leaks: a message, code or cause holding a URL, a path or a secret is not in the text", () => {
    const e = new Fatal("PUT https://user:pw@host.example/dir/secret.txt failed", {
      status: 400,
      code: "https://user:pw@host.example/x",
      cause: new Error("/dir/secret.txt"),
    });
    const text = providerItemError(e, "destination");
    expect(text).toBe(providerError("destination", "HTTP 400"));
    for (const s of ["host.example", "pw", "secret.txt", "://"]) expect(text).not.toContain(s);
  });

  it("never leaks: a code that is a host name, a file name or a token-like word with a dot is dropped", () => {
    const message = "refused files.host.example/tax/secret-return.pdf token=tok_abc123";
    for (const code of ["files.host.example", "secret-return.pdf", "tok_abc123.sig", "a/b", "x:y", "user@host", "", " Locked"]) {
      const text = providerItemError(new Fatal(message, { status: 400, code }), "source");
      expect(text, code).toBe(providerError("source", "HTTP 400"));
      for (const s of ["host.example", "secret-return", "tok_abc123", "/", "@"]) expect(text, code).not.toContain(s);
    }
  });

  it("every result is a documented text or a rendering of one", () => {
    const results = ROWS.map(([e, side]) => providerItemError(e, side));
    results.push(providerItemError(new Fatal("x", { status: 413 }), "destination", "webdav"));
    for (const text of results) expect(DOCUMENTED_MESSAGES, text).toContain(template(text));
  });

  it("is total: odd values at run time never throw and never show 'undefined', 'null' or 'NaN'", () => {
    const odd: ProviderError[] = [
      Object.assign(new Fatal("x"), { status: Number.NaN }),
      Object.assign(new Fatal("x"), { status: "413" as unknown as number, code: 42 as unknown as string }),
      Object.assign(new Fatal("x"), { status: undefined as unknown as number, code: undefined as unknown as string }),
      Object.assign(new Fatal("x"), { status: 99 }),
      Object.assign(new Fatal("x"), { status: 600, code: "Ok" }),
      Object.assign(new Fatal("x"), { status: 400.5 }),
    ];
    for (const e of odd) {
      for (const side of ["source", "destination"] as const) {
        const text = providerItemError(e, side);
        expect(typeof text).toBe("string");
        for (const s of ["undefined", "null", "NaN"]) expect(text).not.toContain(s);
        expect(DOCUMENTED_MESSAGES).toContain(template(text));
      }
    }
    expect(providerItemError(Object.assign(new Fatal("x"), { status: 600, code: "Ok" }), "source")).toBe(providerError("source", "Ok"));
  });

  it("(10.2) a Fatal path_too_long without a status maps on either side, whatever the destination type, and is never providerError(…); both texts are documented", () => {
    const e = new Fatal("pcloud write: the path is too long for pCloud", { code: "path_too_long" });
    for (const dstType of [undefined, "pcloud", "webdav", "s3"] as (RemoteType | undefined)[]) {
      expect(mappedItemError(e, "destination", dstType), String(dstType)).toBe(PATH_TOO_LONG_TO_SEND);
      expect(mappedItemError(e, "source", dstType), String(dstType)).toBe(SOURCE_PATH_TOO_LONG);
    }
    expect(providerItemError(e, "destination", "pcloud")).not.toContain("no advice for");
    expect(providerItemError(e, "source", "pcloud")).not.toContain("no advice for");
    expect(DOCUMENTED_MESSAGES).toContain(PATH_TOO_LONG_TO_SEND);
    expect(DOCUMENTED_MESSAGES).toContain(SOURCE_PATH_TOO_LONG);
  });

  it("mappedItemError is null exactly where the catalogue has no advice", () => {
    expect(mappedItemError(new Fatal("x", { status: 400, code: "InvalidRequest" }), "source")).toBeNull();
    expect(mappedItemError(new Fatal("x", { status: 413 }), "destination")).toBe(TOO_LARGE_FOR_DESTINATION);
    // A WebDAV request code on a source-side NotFound is no destination text.
    for (const code of ["PutNotFound", "MoveNotFound"]) {
      expect(mappedItemError(new NotFound("x", { status: 404, code }), "source"), code).toBeNull();
    }
  });

  it("a named WebDAV 404 says which request met it; any other destination NotFound keeps DESTINATION_GONE", () => {
    for (const code of ["PutNotFound", "MoveNotFound"]) {
      const text = providerItemError(new NotFound("x", { status: 404, code }), "destination", "webdav");
      expect(text, code).toBe(destinationGoneAt(code));
      expect(text, code).toContain(`(HTTP 404, ${code})`);
      expect(text, code).not.toBe(DESTINATION_GONE);
    }
    expect(providerItemError(new NotFound("x", { status: 404 }), "destination", "webdav")).toBe(DESTINATION_GONE);
    expect(providerItemError(new NotFound("x", { status: 404, code: "NoSuchFile" }), "destination", "sftp")).toBe(DESTINATION_GONE);
  });

  it("(Dropbox plan Task 5) a destination NotFound without a status never says HTTP 404; with one it does", () => {
    for (const code of [null, "NoSuchFile", "path_not_found", "lookup_failed_not_found"]) {
      const e = code === null ? new NotFound("x") : new NotFound("x", { code });
      const text = providerItemError(e, "destination", "dropbox");
      expect(text, String(code)).toBe(DESTINATION_GONE_NO_STATUS);
      expect(text, String(code)).not.toContain("HTTP 404");
    }
    expect(DESTINATION_GONE).toContain("(HTTP 404)");
  });

  it("(Dropbox plan Task 5) no Dropbox endpoint error without a conflict tag reads CONFLICT_AT_DESTINATION; one with a conflict tag does", () => {
    for (const code of ["no_write_permission", "team_folder", "name_refused", "path_not_folder", "too_many_files", "locked"]) {
      expect(providerItemError(new Fatal("x", { code }), "destination", "dropbox"), code).not.toBe(CONFLICT_AT_DESTINATION);
    }
    for (const code of ["path_conflict_file", "to_conflict_folder", "path_write_conflict_file"]) {
      expect(providerItemError(new Fatal("x", { status: 409, code }), "destination", "dropbox"), code).toBe(CONFLICT_AT_DESTINATION);
    }
    // A name refusal wins over the 409 even if one came with a status.
    expect(providerItemError(new Fatal("x", { status: 409, code: "name_refused" }), "destination", "dropbox")).toBe(NAME_REFUSED_BY_STORAGE);
  });
});

describe("errorDetail", () => {
  it("is 'HTTP <status>', plus ', <code>'; the code alone without a status; 'no HTTP status' without either", () => {
    expect(errorDetail(400, "InvalidRequest")).toBe("HTTP 400, InvalidRequest");
    expect(errorDetail(503, null)).toBe("HTTP 503");
    expect(errorDetail(null, "ECONNRESET")).toBe("ECONNRESET");
    expect(errorDetail(null, "UND_ERR_SOCKET")).toBe("UND_ERR_SOCKET");
    expect(errorDetail(null, null)).toBe("no HTTP status");
  });

  it("drops a code of another form and a status that is not an HTTP status; always a string", () => {
    expect(errorDetail(400, "https://host.example/x")).toBe("HTTP 400");
    expect(errorDetail(400, "host.example")).toBe("HTTP 400");
    expect(errorDetail(400, "1abc")).toBe("HTTP 400"); // a code starts with a letter
    expect(errorDetail(400, "x".repeat(65))).toBe("HTTP 400");
    expect(errorDetail(400, `A${"x".repeat(63)}`)).toBe(`HTTP 400, A${"x".repeat(63)}`);
    expect(errorDetail(Number.NaN, null)).toBe("no HTTP status");
    expect(errorDetail(undefined as unknown as number, undefined as unknown as string)).toBe("no HTTP status");
    expect(errorDetail("400" as unknown as number, 7 as unknown as string)).toBe("no HTTP status");
    expect(errorDetail(42, "Busy")).toBe("Busy");
  });
});

describe("persistedItemError", () => {
  it("a lock code reads LOCKED_AT_STORAGE; any other code stillFailing(code)", () => {
    expect([...LOCK_CODES].sort()).toEqual(["FileLocked", "Locked", "resourceLocked"]);
    for (const code of LOCK_CODES) expect(persistedItemError(code), code).toBe(LOCKED_AT_STORAGE);
    expect(persistedItemError("HTTP 503")).toBe(stillFailing("HTTP 503"));
    expect(persistedItemError("ECONNRESET")).toBe(stillFailing("ECONNRESET"));
    expect(persistedItemError("https://host.example/x")).toBe(stillFailing("no HTTP status"));
  });

  it("a WebDAV 404 for a folder or file the run had just created reads notVisibleYet(code), naming the code and HTTP 404", () => {
    expect([...NOT_VISIBLE_CODES].sort()).toEqual(["MoveNotVisibleYet", "PutNotVisibleYet"]);
    for (const code of ["PutNotVisibleYet", "MoveNotVisibleYet"]) {
      const text = persistedItemError(code);
      expect(text, code).toBe(notVisibleYet(code));
      expect(text, code).toContain(code);
      expect(text, code).toContain("HTTP 404");
      expect(text, code).toContain(`(HTTP 404, ${code})`);
    }
    // A plain NotFound code (and the named-404 codes, which are not temporary) still reads stillFailing.
    expect(persistedItemError("NotFound")).toBe(stillFailing("NotFound"));
    expect(persistedItemError("PutNotFound")).toBe(stillFailing("PutNotFound"));
  });

  it("(10.7, R26) a part the watch stopped on a step's last try reads the slow text of its side, never stillFailing with the code", () => {
    expect(SOURCE_TOO_SLOW_CODE).toBe("SourceTooSlow");
    expect(DESTINATION_TOO_SLOW_CODE).toBe("DestinationTooSlow");
    expect(persistedItemError("SourceTooSlow")).toBe(partTooSlow("source"));
    expect(persistedItemError("DestinationTooSlow")).toBe(partTooSlow("destination"));
    for (const code of ["SourceTooSlow", "DestinationTooSlow"]) {
      expect(persistedItemError(code), code).not.toBe(stillFailing(code));
      expect(persistedItemError(code), code).not.toContain(code);
      expect(DOCUMENTED_MESSAGES).toContain(persistedItemError(code));
    }
    // Only these two codes.
    expect(persistedItemError("StepTooSlow")).toBe(stillFailing("StepTooSlow"));
    expect(persistedItemError("sourcetooslow")).toBe(stillFailing("sourcetooslow"));
  });
});

describe("credential codes (final review, A2)", () => {
  it("every code that refuses the account's credentials reads the reconnect text on either side, whatever the class or status", () => {
    expect(ACCOUNT_WIDE_403_CODES.has("InvalidAccessKeyId")).toBe(true);
    expect(ACCOUNT_WIDE_403_CODES.has("SignatureDoesNotMatch")).toBe(true);
    for (const code of ACCOUNT_WIDE_403_CODES) {
      for (const side of ["source", "destination"] as const) {
        for (const e of [new AuthExpired("x", { status: 403, code }), new AuthExpired("x", { status: 401, code }), new Fatal("x", { status: 400, code })]) {
          expect(providerItemError(e, side), `${e.name} ${e.status} ${code} on ${side}`).toBe(authFailed(side));
        }
      }
    }
  });
});

describe("the texts' own guard on a detail or code (final review, A6)", () => {
  // stillFailing and providerError pass what they are given through `safeDetail`
  // (shared/item-messages.ts): anything but a status and/or one code word becomes "no HTTP status".
  const shown = (detail: string) => {
    const a = stillFailing(detail);
    const b = providerError("source", detail);
    expect(a.includes(`(${detail})`), detail).toBe(b.includes(`(${detail})`));
    return a.includes(`(${detail})`);
  };

  it("a code of 64 characters is shown; one of 65 is not", () => {
    const c64 = `A${"b".repeat(63)}`;
    expect(c64).toHaveLength(64);
    expect(shown(c64)).toBe(true);
    expect(shown(`HTTP 400, ${c64}`)).toBe(true);
    expect(shown(`${c64}b`)).toBe(false);
    expect(shown(`HTTP 400, ${c64}b`)).toBe(false);
    expect(stillFailing(`${c64}b`)).toBe(stillFailing("no HTTP status"));
  });

  it("a status outside 100-599 is not one: HTTP 600 and HTTP 99 are not shown", () => {
    expect(shown("HTTP 599")).toBe(true);
    expect(shown("HTTP 100")).toBe(true);
    for (const d of ["HTTP 600", "HTTP 99", "HTTP 600, Busy", "HTTP 99, Busy", "HTTP 1000"]) {
      expect(shown(d), d).toBe(false);
      expect(providerError("destination", d), d).toBe(providerError("destination", "no HTTP status"));
    }
  });

  it("a trailing newline, a Windows path, an email address, a URL or a dotted name is not shown", () => {
    for (const d of ["Busy\n", "HTTP 503\n", "\nBusy", "C:\\Users\\alice\\tax.pdf", "alice@host.example", "https://host.example/x", "secret.pdf", "a b"]) {
      expect(shown(d), JSON.stringify(d)).toBe(false);
      expect(stillFailing(d), JSON.stringify(d)).toBe(stillFailing("no HTTP status"));
      for (const leak of ["alice", "host.example", "tax.pdf", "secret.pdf", "\n"]) expect(stillFailing(d)).not.toContain(leak);
    }
  });
});

// Gate B of the Dropbox plan, FINDING 10 (measured 2026-12-01 with one name): Koofr refused a file
// name with an emoji, in its own web app too; over WebDAV the write answered HTTP 405, which read
// "an error the app has no advice for (HTTP 405)". The app reads that 405 the same way for any
// character beyond the Basic Multilingual Plane (4 bytes in UTF-8).
describe("a WebDAV write refused with 405 for a name with a character beyond the BMP (FINDING 10)", () => {
  const EMOJI = String.fromCodePoint(0x1f600);
  const e405 = () => new Fatal("webdav MOVE failed: HTTP 405", { status: 405 });

  it("NAME_CHARACTER_REFUSED, verbatim, and documented", () => {
    expect(NAME_CHARACTER_REFUSED).toBe(
      "not copied: the destination does not accept a character in this name (such as an emoji). Rename it at the source, or use encrypted names",
    );
    expect(DOCUMENTED_MESSAGES).toContain(NAME_CHARACTER_REFUSED);
  });

  it("nameBeyondBmp looks at the file's name only: an emoji there is one; an emoji in a folder, an accent or a CJK character is not", () => {
    expect(nameBeyondBmp(`smile ${EMOJI}.txt`)).toBe(true);
    expect(nameBeyondBmp(`out/docs/smile ${EMOJI}.txt`)).toBe(true);
    expect(nameBeyondBmp(`${EMOJI}`)).toBe(true);
    // U+10000, the first character beyond the BMP; U+FFFF, the last one in it.
    expect(nameBeyondBmp(`a${String.fromCodePoint(0x10000)}`)).toBe(true);
    expect(nameBeyondBmp(`a${String.fromCodePoint(0xffff)}`)).toBe(false);
    expect(nameBeyondBmp(`out/${EMOJI} photos/smile.txt`)).toBe(false);
    expect(nameBeyondBmp(`caf${String.fromCharCode(0xe9)}.txt`)).toBe(false);
    expect(nameBeyondBmp(`${String.fromCharCode(0x4e2d, 0x6587)}.txt`)).toBe(false);
    expect(nameBeyondBmp("plain.txt")).toBe(false);
    expect(nameBeyondBmp("")).toBe(false);
    // An unpaired surrogate is no character beyond the BMP.
    expect(nameBeyondBmp(`a${String.fromCharCode(0xd83d)}.txt`)).toBe(false);
  });

  it("a WebDAV destination's 405 with such a name, with or without a code, reads NAME_CHARACTER_REFUSED", () => {
    const path = `out/smile ${EMOJI}.txt`;
    expect(providerItemError(e405(), "destination", "webdav", path)).toBe(NAME_CHARACTER_REFUSED);
    expect(providerItemError(new Fatal("x", { status: 405, code: "MethodNotAllowed" }), "destination", "webdav", path)).toBe(
      NAME_CHARACTER_REFUSED,
    );
    expect(mappedItemError(e405(), "destination", "webdav", path)).toBe(NAME_CHARACTER_REFUSED);
  });

  it("anything else keeps its text: a 405 for another name, without a path, on another storage type, on the source side, or another status", () => {
    const path = `out/smile ${EMOJI}.txt`;
    expect(providerItemError(e405(), "destination", "webdav", "out/smile.txt")).toBe(providerError("destination", "HTTP 405"));
    expect(providerItemError(e405(), "destination", "webdav", `out/${EMOJI}/smile.txt`)).toBe(providerError("destination", "HTTP 405"));
    expect(providerItemError(e405(), "destination", "webdav")).toBe(providerError("destination", "HTTP 405"));
    for (const t of ["s3", "sftp", "onedrive", "gdrive", "dropbox", undefined] as const) {
      expect(providerItemError(e405(), "destination", t, path), String(t)).toBe(providerError("destination", "HTTP 405"));
    }
    expect(providerItemError(e405(), "source", "webdav", path)).toBe(providerError("source", "HTTP 405"));
    expect(providerItemError(new Fatal("x", { status: 400 }), "destination", "webdav", path)).toBe(providerError("destination", "HTTP 400"));
    // A text the catalogue already had stays first: a 409 is still the conflict, a 413 the request limit.
    expect(providerItemError(new Fatal("x", { status: 409 }), "destination", "webdav", path)).toBe(CONFLICT_AT_DESTINATION);
    expect(providerItemError(new Fatal("x", { status: 413 }), "destination", "webdav", path)).toBe(TOO_LARGE_FOR_SERVER);
  });
});

// pCloud plan Task 4 (revision 7.3, amendment I2): a readfile answer without X-Error under a status
// R6 has no row for is Fatal `read_status_<n>` with the number in its code and message and no
// `status` field (src/providers/pcloud.ts `readStatusError`; test/worker/providers/pcloud.test.ts
// shows the adapter building them so). The message table must read nothing into the number.
describe("(pCloud plan Task 4, amendment I2) a readfile answer's read_status_<n> carries no status", () => {
  /** An error as the adapter builds it: the code and the message hold the number, `status` is not set. */
  const readStatus = (n: number) => new Fatal(`pcloud read failed: HTTP ${n} without X-Error (read_status_${n})`, { code: `read_status_${n}` });

  it("mappedItemError is null for read_status_403, _409, _413 and _507 on the source side and on the destination side, with and without dstType pcloud", () => {
    for (const n of [403, 409, 413, 507]) {
      const e = readStatus(n);
      expect(e.status, String(n)).toBeNull();
      for (const side of ["source", "destination"] as const) {
        for (const dstType of [undefined, "pcloud"] as const) {
          expect(mappedItemError(e, side, dstType), `${n} ${side} ${String(dstType)}`).toBeNull();
        }
      }
    }
  });

  it("providerItemError shows the generic text with the code; the same number as a status would have been read as access refused, a conflict, too large or full", () => {
    for (const n of [403, 409, 413, 507]) {
      for (const side of ["source", "destination"] as const) {
        for (const dstType of [undefined, "pcloud"] as const) {
          const text = providerItemError(readStatus(n), side, dstType);
          expect(text, `${n} ${side}`).toBe(providerError(side, `read_status_${n}`));
          expect(text, `${n} ${side}`).toContain(`read_status_${n}`);
        }
      }
    }
    // Why the field is left out: with it, the table turns each into a text the answer never said.
    expect(mappedItemError(new Fatal("x", { status: 403, code: "read_status_403" }), "destination", "pcloud")).not.toBeNull();
    // Hypothetical: the adapter never builds a 507 with this code (an HTTP 507 is R6's 5xx row, a
    // Transient with status 507); the row pins what the table would make of the field.
    expect(mappedItemError(new Fatal("x", { status: 507, code: "read_status_507" }), "destination", "pcloud")).toBe(DESTINATION_FULL);
  });
});

// pCloud plan Task 5 (revision 7.3, R6 and R14): pCloud's 2003 is Fatal `access_denied`
// (src/providers/pcloud.ts). On a pCloud destination it reads PCLOUD_WRITE_REFUSED, whose remedy is the
// pCloud app's write access or the folder. Anywhere else the code is not read (controller ruling of the
// Task 5 review, m1): a Drive, OneDrive or Dropbox token refresh answered 400 `access_denied`
// (src/oauth/tokens.ts) keeps its generic text.
describe("(pCloud plan Task 5) access_denied: PCLOUD_WRITE_REFUSED on a pCloud destination only", () => {
  const e2003 = () => new Fatal("pcloud write failed: access_denied (r2003)", { code: "access_denied" });

  it("PCLOUD_WRITE_REFUSED, verbatim, documented, naming no path, id or account", () => {
    expect(PCLOUD_WRITE_REFUSED).toBe(
      'not copied: pCloud refused the write (its code 2003) — either the pCloud app this remote is connected through has no write access, or this folder cannot be written to (a share that you may only read, for one). Write access belongs to the app as it was requested at pCloud ("Write access: Yes"); signing in again adds it only if the app has it. If every file fails this way, connect a remote through a pCloud app that has write access; if only this folder does, exclude it from the job',
    );
    expect(DOCUMENTED_MESSAGES).toContain(PCLOUD_WRITE_REFUSED);
    for (const word of [/\bno longer\b/i, /\bnow\b/i, /\bnew\b/i, /\bpreviously\b/i, /\bused to\b/i, /this version/i]) {
      expect(PCLOUD_WRITE_REFUSED, String(word)).not.toMatch(word);
    }
  });

  it("access_denied on a pCloud destination is PCLOUD_WRITE_REFUSED; on another type's destination, without a type, and on any source the generic text with the code", () => {
    expect(providerItemError(e2003(), "destination", "pcloud")).toBe(PCLOUD_WRITE_REFUSED);
    expect(mappedItemError(e2003(), "destination", "pcloud")).toBe(PCLOUD_WRITE_REFUSED);
    for (const t of ["s3", "webdav", "sftp", "onedrive", "gdrive", "dropbox", undefined] as const) {
      expect(mappedItemError(e2003(), "destination", t), String(t)).toBeNull();
      expect(providerItemError(e2003(), "destination", t), String(t)).toBe(providerError("destination", "access_denied"));
    }
    for (const t of ["pcloud", "s3", undefined] as const) {
      expect(providerItemError(e2003(), "source", t), String(t)).toBe(providerError("source", "access_denied"));
    }
  });

  it("a token refresh answered 400 access_denied (src/oauth/tokens.ts) keeps the generic text on Drive, OneDrive and Dropbox, either side", () => {
    const refused = () => new Fatal("token refresh failed: HTTP 400 (access_denied)", { status: 400, code: "access_denied" });
    for (const t of ["gdrive", "onedrive", "dropbox", undefined] as const) {
      expect(providerItemError(refused(), "destination", t), String(t)).toBe(providerError("destination", "HTTP 400, access_denied"));
      expect(providerItemError(refused(), "source", t), String(t)).toBe(providerError("source", "HTTP 400, access_denied"));
    }
  });

  it("pCloud's other write codes keep their texts: quota is full, name_refused the refused name, not_a_folder in the way", () => {
    expect(providerItemError(new Fatal("x", { code: "quota" }), "destination", "pcloud")).toBe(DESTINATION_FULL);
    expect(providerItemError(new Fatal("x", { code: "name_refused" }), "destination", "pcloud")).toBe(NAME_REFUSED_BY_STORAGE);
    expect(providerItemError(new Fatal("x", { code: "not_a_folder" }), "destination", "pcloud")).toBe(IN_THE_WAY);
    // Only the adapter's own code reads the pCloud text: another access code keeps the generic access text.
    expect(providerItemError(new Fatal("x", { code: "accessDenied" }), "destination", "pcloud")).toBe(accessDenied("destination"));
  });
});
