import { describe, expect, it } from "vitest";
import * as messages from "../../shared/item-messages.js";
import { SFTP_WHOLE_MAX_BYTES, SFTP_WHOLE_MAX_GIB, WHOLE_STEP_BUDGET_MIN, sizeLimitText } from "../../shared/whole-file-limits.js";

const {
  BACKSLASH_IN_NAME,
  DOCUMENTED_MESSAGES,
  OPTION_LABEL,
  accessDenied,
  authFailed,
  destinationGoneAt,
  emptyNativeName,
  fileTooLarge,
  longNameOverPath,
  nameClash,
  nameTooLong,
  notVisibleYet,
  overSingleUpload,
  partTooSlow,
  partsRefused,
  pathTooLong,
  pathTooLongAsSent,
  pathTooLongForTemp,
  providerError,
  stillFailing,
  wholeFileTooSlow,
} = messages;

/** Each exported function with the renderings DOCUMENTED_MESSAGES must hold (N, L, M, “NAME”, DETAIL, CODE, each storage, each side). */
const RENDERINGS: Record<string, (f: (...args: never[]) => string) => string[]> = {
  emptyFoldersWarning: (f) => [(f as (n: string) => string)("N")],
  tempFilesWarning: (f) => [(f as (n: string) => string)("N")],
  nameTooLong: (f) => [false, true].map((e) => (f as typeof nameTooLong)("N", "L", e)),
  wholeFileTooSlow: (f) => [false, true].map((p) => (f as typeof wholeFileTooSlow)(p)),
  partTooSlow: (f) => (["source", "destination"] as const).map((s) => (f as typeof partTooSlow)(s)),
  pathTooLong: (f) => [false, true].map((e) => (f as typeof pathTooLong)("N", "L", e)),
  pathTooLongAsSent: (f) => [false, true].map((e) => (f as typeof pathTooLongAsSent)("N", "L", e)),
  pathTooLongForTemp: (f) => [false, true].map((e) => (f as typeof pathTooLongForTemp)("N", "L", e)),
  longNameOverPath: (f) => [(f as typeof longNameOverPath)("N", "L")],
  nameClash: (f) =>
    (["file", "folder"] as const).flatMap((w) => (["case", "form", "end"] as const).map((k) => (f as typeof nameClash)(k, "NAME", w))),
  notEncryptedWarning: (f) => [(f as (n: string) => string)("N")],
  notValidEncrypted: (f) => [(f as (d: string) => string)("DETAIL")],
  fileTooLarge: (f) => [(f as typeof fileTooLarge)("M", "P")],
  emptyNativeName: (f) => (["S3", "Google Drive"] as const).map((s) => (f as typeof emptyNativeName)(s)),
  accessDenied: (f) => (["source", "destination"] as const).map((s) => (f as typeof accessDenied)(s)),
  authFailed: (f) => (["source", "destination"] as const).map((s) => (f as typeof authFailed)(s)),
  stillFailing: (f) => [(f as typeof stillFailing)("CODE")],
  partsRefused: (f) => [(f as typeof partsRefused)("CODE")],
  overSingleUpload: (f) => [(f as typeof overSingleUpload)("L")],
  destinationGoneAt: (f) => [(f as typeof destinationGoneAt)("CODE")],
  notVisibleYet: (f) => [(f as typeof notVisibleYet)("CODE")],
  providerError: (f) => (["source", "destination"] as const).map((s) => (f as typeof providerError)(s, "DETAIL")),
};

/** String exports that are parts of other texts, not messages of their own. */
const PARTS = new Set(["OPTION_LABEL", "NAME_CASE_CONFLICT_HELP"]);

describe("the item message catalogue (shared/item-messages.ts)", () => {
  it("no message holds a URL or a hole", () => {
    expect(DOCUMENTED_MESSAGES.length).toBeGreaterThan(0);
    for (const m of DOCUMENTED_MESSAGES) {
      expect(m.trim(), m).not.toBe("");
      expect(m, m).not.toContain("http");
      expect(m, m).not.toContain("undefined");
      expect(m, m).not.toContain("null");
      expect(m, m).not.toContain("NaN");
    }
  });

  it("every item message that starts with 'not copied' or 'folder not scanned' has a second sentence saying what to do", () => {
    const items = DOCUMENTED_MESSAGES.filter((m) => m.startsWith("not copied") || m.startsWith("folder not scanned"));
    expect(items.length).toBeGreaterThan(20);
    for (const m of items) expect(m.indexOf(". ", 40), m).toBeGreaterThan(-1);
  });

  it("nameTooLong(270, 255, true)", () => {
    expect(nameTooLong(270, 255, true)).toBe(
      "name too long for this destination with encrypted names: 270 bytes, the limit is 255. Shorten the name, use plain names, or back up to S3, R2 or Google Drive",
    );
    expect(nameTooLong(270, 255, false)).toBe(
      "name too long for this destination: 270 bytes, the limit is 255. Shorten the name, or back up to S3, R2 or Google Drive",
    );
  });

  it("longNameOverPath(401, 400): a long encrypted name whose nested folders alone are over the path limit (plan 2026-12-04 Ruling 5)", () => {
    expect(longNameOverPath(401, 400)).toBe(
      "name too long for this destination with encrypted names: stored as nested folders it takes 401 bytes, and a whole path is limited to 400. Shorten the name, use plain names, or back up to S3, R2 or Google Drive",
    );
    // Not the path text: a shorter destination folder or fewer levels cannot help.
    expect(longNameOverPath(401, 400)).not.toContain("folder levels");
    expect(DOCUMENTED_MESSAGES).toContain(longNameOverPath("N", "L"));
  });

  it("pathTooLongAsSent and pathTooLongForTemp: the four texts in full, each with its numbers and the remedies of pathTooLong (the pCloud plan of 2026-11-29, 10.1, R21)", () => {
    expect(pathTooLongAsSent(4029, 4006, false)).toBe(
      'path too long for this destination: in the encoded form the storage receives it takes 4029 bytes, the limit is 4006 (encoded, each "/" takes 3 bytes and each accented or non-Latin letter 6 or more). Use a shorter destination folder or fewer folder levels, or back up to S3, R2 or Google Drive',
    );
    expect(pathTooLongAsSent(4029, 4006, true)).toBe(
      'path too long for this destination with encrypted names: in the encoded form the storage receives it takes 4029 bytes, the limit is 4006 (encoded, each "/" takes 3 bytes and each accented or non-Latin letter 6 or more). Use a shorter destination folder or fewer folder levels, use plain names, or back up to S3, R2 or Google Drive',
    );
    expect(pathTooLongForTemp(4025, 4000, false)).toBe(
      "path too long for this destination: the app first uploads the file under a temporary name of 34 bytes in the same folder and then renames it; with that temporary name the path is 4025 bytes, the limit is 4000. Use a shorter destination folder or fewer folder levels, or back up to S3, R2 or Google Drive",
    );
    expect(pathTooLongForTemp(4025, 4000, true)).toBe(
      "path too long for this destination with encrypted names: the app first uploads the file under a temporary name of 34 bytes in the same folder and then renames it; with that temporary name the path is 4025 bytes, the limit is 4000. Use a shorter destination folder or fewer folder levels, use plain names, or back up to S3, R2 or Google Drive",
    );
    for (const e of [false, true]) {
      for (const text of [pathTooLongAsSent("N", "L", e), pathTooLongForTemp("N", "L", e)]) {
        expect(DOCUMENTED_MESSAGES).toContain(text);
        expect(text).not.toBe(pathTooLong("N", "L", e));
        for (const word of [/\bno longer\b/i, /this version/i, /existing remote/i, /\bpcloud\b/i]) expect(text, String(word)).not.toMatch(word);
      }
    }
  });

  it("PATH_TOO_LONG_TO_SEND and SOURCE_PATH_TOO_LONG: the two texts in full (the pCloud plan of 2026-11-29, 10.2)", () => {
    expect(messages.PATH_TOO_LONG_TO_SEND).toBe(
      "not copied: this file's path at the destination is longer than the destination accepts in a request. Use a shorter destination folder or fewer folder levels",
    );
    expect(messages.SOURCE_PATH_TOO_LONG).toBe(
      "not copied: this file's path at the source is longer than the source accepts in a request. Rename it or move it to a shorter path at the source",
    );
    expect(DOCUMENTED_MESSAGES).toContain(messages.PATH_TOO_LONG_TO_SEND);
    expect(DOCUMENTED_MESSAGES).toContain(messages.SOURCE_PATH_TOO_LONG);
  });

  it("PCLOUD_FOLDER_TOO_LARGE: the run's error for a pCloud folder over the listing cap, in full (the owner's words; 10.16)", () => {
    expect(messages.PCLOUD_FOLDER_TOO_LARGE).toBe(
      "the run stopped: a pCloud folder in this job holds more items directly inside it than the app can list (about 60,000; fewer when names are long or use non-Latin letters). Nothing was copied or deleted. Move some of its items into subfolders at pCloud, or choose a job folder that does not contain it",
    );
    expect(DOCUMENTED_MESSAGES).toContain(messages.PCLOUD_FOLDER_TOO_LARGE);
  });

  it("PCLOUD_CRYPTO_FOLDER: the placeholder of a pCloud Crypto folder at a source, in full, with its own reason (not the folder name's)", () => {
    expect(messages.PCLOUD_CRYPTO_FOLDER).toBe(
      "folder not scanned, nothing inside was copied: it is a pCloud Crypto folder, and the app cannot read the files in it (pCloud keeps them encrypted). To copy these files, put copies of them in a folder outside the Crypto folder at pCloud",
    );
    expect(messages.PCLOUD_CRYPTO_FOLDER).not.toBe(messages.UNSUPPORTED_FOLDER);
    expect(messages.PCLOUD_CRYPTO_FOLDER).not.toMatch(/\bname\b/);
    expect(DOCUMENTED_MESSAGES).toContain(messages.PCLOUD_CRYPTO_FOLDER);
  });

  it("DUPLICATE_STORED_NAME: one name stored twice at a decrypt job's source, whole and split (plan 2026-12-04 Ruling 17), a fixed text", () => {
    expect(messages.DUPLICATE_STORED_NAME).toBe(
      "not copied: the source holds this name twice, once as one long name and once as nested folders named 0… and 1…; the other one is copied. Remove one of the two at the source",
    );
    expect(DOCUMENTED_MESSAGES).toContain(messages.DUPLICATE_STORED_NAME);
  });

  it("DOCUMENTED_MESSAGES holds every exported text", () => {
    const documented = new Set(DOCUMENTED_MESSAGES);
    expect(documented.size, "no text twice").toBe(DOCUMENTED_MESSAGES.length);
    const expected: string[] = [];
    for (const [name, value] of Object.entries(messages)) {
      if (typeof value === "string") {
        if (PARTS.has(name)) continue;
        expect(documented.has(value), name).toBe(true);
        expected.push(value);
      } else if (typeof value === "function") {
        const render = RENDERINGS[name];
        expect(render, `a rendering for ${name}`).toBeDefined();
        for (const text of render!(value as (...args: never[]) => string)) {
          expect(documented.has(text), `${name}: ${text}`).toBe(true);
          expected.push(text);
        }
      }
    }
    // And nothing else: every documented text is one of the exports.
    expect([...documented].sort()).toEqual([...new Set(expected)].sort());
  });

  it("the texts that offer the option name it as the remote form labels it", () => {
    expect(OPTION_LABEL).toBe("Encode special names");
    for (const m of [
      messages.UNSUPPORTED_NAME_ENCODABLE,
      messages.UNSUPPORTED_FOLDER_ENCODABLE,
      messages.TRAILING_SLASH,
      messages.NAME_NOT_ALLOWED,
      messages.BACKSLASH_IN_NAME,
    ]) {
      expect(m).toContain(`“${OPTION_LABEL}”`);
    }
    // Final review: where the option is on already or cannot help, the message does not offer it.
    for (const m of [messages.UNSUPPORTED_NAME, messages.UNSUPPORTED_FOLDER]) {
      expect(m).not.toContain(OPTION_LABEL);
      expect(m).toMatch(/Rename it at the source$/);
    }
    expect(messages.BACKSLASH_IN_NAME).toContain("contains \\ and");
    // It fits every destination that refuses \: WebDAV, SFTP, Dropbox and OneDrive with the option off.
    for (const t of ["WebDAV", "SFTP", "Dropbox", "OneDrive"]) expect(messages.BACKSLASH_IN_NAME).toContain(t);
    // Both causes of a destination not_a_file / not_a_folder, and what to do about each.
    expect(messages.IN_THE_WAY).toContain("or something that is not a file already sits there");
    expect(messages.IN_THE_WAY).toMatch(/Rename one at the source, or remove the item at the destination$/);
    expect(messages.NAME_NOT_ALLOWED).toContain('one of " * : < > ? \\ |,');
  });

  it("a clash message names the other file's name and nothing else", () => {
    expect(nameClash("case", "Report.txt")).toBe(
      "not copied: the name differs only in upper/lower case from “Report.txt” in the same folder; this destination may ignore case and would overwrite one with the other. Rename one, use encrypted names, or back up to S3, R2 or Google Drive",
    );
    // The file texts are the default.
    expect(nameClash("form", "x")).toBe(nameClash("form", "x", "file"));
  });

  it("the folder variant names the other folder and says the two folders would merge", () => {
    expect(nameClash("case", "Docs", "folder")).toBe(
      "not copied: a folder on this file's path differs only in upper/lower case from the folder “Docs” beside it; this destination may ignore case and would merge the two folders, overwriting files of the same name. Rename one folder, use encrypted names, or back up to S3, R2 or Google Drive",
    );
    expect(nameClash("form", "Docs", "folder")).toBe(
      "not copied: a folder on this file's path differs only in Unicode form (the same letters stored as other code points) from the folder “Docs” beside it; this destination may treat them as one folder and would merge the two, overwriting files of the same name. Rename one folder, use encrypted names, or back up to S3, R2 or Google Drive",
    );
  });

  it("F2: the end variant names the other file or folder and says a WebDAV or SFTP server on Windows drops the dots and spaces", () => {
    expect(nameClash("end", "contract.pdf")).toBe(
      "not copied: the name differs in the dots or spaces at its end from “contract.pdf” in the same folder; a WebDAV or SFTP server on Windows drops them and would overwrite one with the other. Rename this file, use encrypted names, or back up to S3, R2 or Google Drive",
    );
    expect(nameClash("end", "Docs", "folder")).toBe(
      "not copied: a folder on this file's path differs in the dots or spaces at its end from the folder “Docs” beside it; a WebDAV or SFTP server on Windows drops them and would merge the two folders, overwriting files of the same name. Rename the folder on this file's path, use encrypted names, or back up to S3, R2 or Google Drive",
    );
    expect(DOCUMENTED_MESSAGES).toContain(nameClash("end", "NAME"));
    expect(DOCUMENTED_MESSAGES).toContain(nameClash("end", "NAME", "folder"));
  });

  it("the provider-error texts name the side, the permission it needs, and the status or code", () => {
    expect(providerError("destination", "HTTP 400, InvalidRequest")).toContain("(HTTP 400, InvalidRequest)");
    expect(providerError("destination", "HTTP 400, InvalidRequest")).toBe(
      "not copied: the destination answered with an error the app has no advice for (HTTP 400, InvalidRequest). Check the file and the account at the destination; the next run tries again",
    );
    expect(accessDenied("source")).toContain("read permission");
    expect(accessDenied("destination")).toContain("write permission");
    expect(authFailed("destination")).toBe("authentication failed on destination — reconnect the remote");
    expect(authFailed("source")).toBe("authentication failed on source — reconnect the remote");
    expect(stillFailing("HTTP 503")).toContain("(HTTP 503)");
    expect(stillFailing("ECONNRESET")).toContain("(ECONNRESET)");
    expect(partsRefused("PartWriteUnsupported")).toContain("(PartWriteUnsupported)");
    expect(partsRefused("PartsBeginUnsupported")).toContain("part size");
    expect(providerError("source", "no HTTP status")).toContain("(no HTTP status)");
  });

  it("a detail or code that is a URL, a path or the server's prose shows as 'no HTTP status'", () => {
    const unsafe = [
      "https://user:pw@host.example/dir/file.txt",
      "HTTP 400, https://host.example/x",
      "/home/alice/secret.txt",
      "The file /dir/a.txt is locked by bob",
      "HTTP 400, Invalid request for key dir/a.txt",
      // A code with a "." (no provider's code has one): a host or a file name, never shown.
      "host.example",
      "HTTP 400, files.host.example",
      "secret.txt",
      "",
      "x".repeat(65),
    ];
    for (const d of unsafe) {
      const texts = [providerError("destination", d), providerError("source", d), stillFailing(d), partsRefused(d)];
      for (const t of texts) {
        expect(t, d).toContain("(no HTTP status)");
        if (d) expect(t, d).not.toContain(d);
      }
    }
  });

  it("the WebDAV 404 texts show 'HTTP 404, <code>' for a code word and 'no HTTP status' for anything else", () => {
    expect(destinationGoneAt("PutNotFound")).toContain("(HTTP 404, PutNotFound)");
    expect(notVisibleYet("MoveNotVisibleYet")).toContain("(HTTP 404, MoveNotVisibleYet)");
    for (const t of [destinationGoneAt("a/b.txt"), notVisibleYet("a/b.txt")]) {
      expect(t, t).toContain("(no HTTP status)");
      expect(t, t).not.toContain("a/b.txt");
    }
  });

  it("every 'this time' text says the next run tries again", () => {
    const thisTime = DOCUMENTED_MESSAGES.filter((x) => x.includes("this time"));
    expect(thisTime.length).toBeGreaterThanOrEqual(4);
    for (const m of thisTime) expect(m, m).toMatch(/next run tries again|Run the job again/);
  });

  it("a second sentence starts with a capital letter", () => {
    const items = DOCUMENTED_MESSAGES.filter((m) => m.startsWith("not copied") || m.startsWith("folder not scanned"));
    expect(items.length).toBeGreaterThan(20);
    for (const m of items) expect(m, m).toMatch(/\. [A-Z]/);
  });

  it("fileTooLarge names the part count and the largest part size (96 MiB on S3-type storage, R14)", () => {
    expect(fileTooLarge(10_000, 96)).toBe(
      "not copied: the file is larger than this destination accepts (10000 parts of 96 MiB; the part size was already raised to its maximum for this file). Split the file, or back up to another destination",
    );
    expect(fileTooLarge(10_000, 1024)).toContain("(10000 parts of 1024 MiB;");
    expect(fileTooLarge("M", "P")).toContain("(M parts of P MiB;");
  });

  it("OVER_REQUEST_LIMIT names the app's 96 MiB cap and Cloudflare's 100 MiB limit, says nothing was sent and what to do, and offers no 'ask Cloudflare' (R16)", () => {
    const m = messages.OVER_REQUEST_LIMIT;
    expect(m).toContain("96 MiB");
    expect(m).toContain("100 MiB");
    expect(m).toContain("WebDAV");
    expect(m).toContain("Cloudflare");
    expect(m).toContain("Nothing was sent.");
    expect(m).toMatch(/^not copied: /);
    expect(m).toMatch(/Back this file up to an S3-type, Google Drive or OneDrive destination .*, or exclude it from the job$/);
    expect(m).not.toMatch(/ask|support|raise/i);
    expect(DOCUMENTED_MESSAGES).toContain(m);
    // Not the 413 text: that one stays for a server whose own limit is lower (R19).
    expect(m).not.toBe(messages.TOO_LARGE_FOR_SERVER);
  });

  it("overSingleUpload names the destination's limit, the remote's option, that nothing was sent and what to do (plan 2026-12-04, SFTP big files)", () => {
    expect(overSingleUpload("2 GiB")).toBe(
      'not copied: the file is larger than this SFTP server can take in one write (2 GiB) — the remote is set to "whole files only", so a file goes up in one write that cannot be resumed. Nothing was sent. Back this file up to a destination that takes a large file in pieces, or exclude it from the job',
    );
    expect(overSingleUpload(sizeLimitText(SFTP_WHOLE_MAX_BYTES))).toBe(overSingleUpload("2 GiB"));
    expect(overSingleUpload(sizeLimitText(3 * 1024 * 1024))).toContain("in one write (3 MiB) — ");
    expect(DOCUMENTED_MESSAGES).toContain(overSingleUpload("L"));
    // Not the WebDAV request limit's text: that one names Cloudflare's 100 MiB.
    expect(overSingleUpload("L")).not.toBe(messages.OVER_REQUEST_LIMIT);
  });

  it("partsRefused offers the remote's option, labelled as the form labels it, and its limit; no part size workaround", () => {
    expect(partsRefused("PartsBeginUnsupported")).toBe(
      'not copied: this SFTP server does not accept a file uploaded in parts (PartsBeginUnsupported) — a file larger than the job\'s part size is written in parts, and the server refused that. Edit the remote and turn on "This server takes whole files only": each file is then sent in one write, up to 2 GiB',
    );
    expect(partsRefused("CODE")).toContain(`up to ${SFTP_WHOLE_MAX_GIB} GiB`);
    expect(partsRefused("CODE")).not.toContain("1024 MiB");
    expect(partsRefused("CODE")).not.toContain("Advanced");
  });

  it("wholeFileTooSlow: the two texts in full, without and with parts at the destination (plan sftp-big, Task 6, Q8)", () => {
    expect(wholeFileTooSlow(false)).toBe(
      "not copied: the file was not finished within the time one step may run (50 minutes) — it is sent in one write, which cannot be resumed. Use a faster link, or a destination that takes a large file in parts. The next run tries again",
    );
    expect(wholeFileTooSlow(true)).toBe(
      "not copied: the file was not finished within the time one step may run (50 minutes) — it is sent in one write, which cannot be resumed. Lower the job's part size (Advanced settings) below this file's size so it is sent in parts, or use a faster link. The next run tries again",
    );
    expect(WHOLE_STEP_BUDGET_MIN).toBe(50);
    for (const parts of [false, true]) {
      expect(wholeFileTooSlow(parts)).toContain(`(${WHOLE_STEP_BUDGET_MIN} minutes)`);
      expect(wholeFileTooSlow(parts)).not.toMatch(/\.$/);
      expect(DOCUMENTED_MESSAGES).toContain(wholeFileTooSlow(parts));
    }
  });

  it("partTooSlow: the two texts in full, naming the side that was slow and no count (plan 2026-11-29-pcloud-api, 10.7, R26)", () => {
    expect(partTooSlow("source")).toBe(
      "not copied: the source sent this file too slowly for a part of it to arrive in time. The next run tries again; if it keeps happening, check the source's connection",
    );
    expect(partTooSlow("destination")).toBe(
      "not copied: the destination took this file too slowly for a part of it to arrive in time. The next run tries again; if it keeps happening, check the destination's connection",
    );
    for (const side of ["source", "destination"] as const) {
      const text = partTooSlow(side);
      expect(DOCUMENTED_MESSAGES).toContain(text);
      // True however the item came to it (three slow tries, or a slow try that was a step's last): no count.
      expect(text).not.toMatch(/[0-9]|three|twice|times/);
      for (const word of [/\bno longer\b/i, /this version/i, /existing remote/i]) expect(text, String(word)).not.toMatch(word);
    }
    expect(partTooSlow("source")).not.toBe(partTooSlow("destination"));
  });

  it("sizeLimitText: the largest whole unit (5 GiB, 3 MiB, 1000 bytes)", () => {
    expect(sizeLimitText(5 * 1024 ** 3)).toBe("5 GiB");
    expect(sizeLimitText(3 * 1024 * 1024)).toBe("3 MiB");
    expect(sizeLimitText(1000)).toBe("1000 bytes");
  });

  it("a too-large file reads as a WebDAV request limit only for WebDAV", () => {
    expect(messages.TOO_LARGE_FOR_SERVER).toContain("WebDAV");
    expect(messages.TOO_LARGE_FOR_DESTINATION).not.toContain("WebDAV");
    expect(messages.TOO_LARGE_FOR_DESTINATION).toContain("(HTTP 413 or the storage's size limit)");
  });

  it("BACKSLASH_IN_NAME fits every destination that shows it: WebDAV, SFTP, Dropbox and OneDrive with the option off", () => {
    // Gate A of the Dropbox plan (FINDING 4): a Dropbox destination got only WebDAV, SFTP and
    // OneDrive reasons. The reasons name each storage; the advice that fits every destination
    // comes first, and the option is offered for a OneDrive remote only.
    expect(BACKSLASH_IN_NAME).toBe(
      "not copied: the name contains \\ and this destination cannot hold it in a name. Dropbox and OneDrive refuse \\ in names, and a WebDAV or SFTP server may take it for a folder separator and put the file in another folder. Use encrypted names, or rename it at the source. On a OneDrive remote you can also turn on “Encode special names”",
    );
    expect(BACKSLASH_IN_NAME).not.toContain("—");
  });

  it("the empty native name says what, why and what to do for each storage", () => {
    expect(emptyNativeName("S3")).toBe(
      "not copied: this name cannot be stored on S3 (it would become an empty name) — with “Encode special names” on, a name that is only ‛ stands for an empty name, which S3 cannot hold or would not list back. Rename it at the source",
    );
    expect(emptyNativeName("Google Drive")).toContain("cannot be stored on Google Drive");
  });
});
