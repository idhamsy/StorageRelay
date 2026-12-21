import { describe, expect, it } from "vitest";
import { ApiFailure, type BrowseEntry, type BrowsePage, type Inspection, type VersionView } from "../../web/src/api.js";
import {
  browseState,
  canRestoreEntry,
  crumbs,
  downloadChoice,
  downloadFailure,
  entryLabel,
  folderIsEmpty,
  folderNoteKey,
  formatVersionTime,
  hasMorePages,
  insideRoot,
  insideVersionsFolder,
  isSafeHistoryState,
  isVersionsFolderName,
  MAX_DOWNLOAD_BYTES,
  NOT_ENCRYPTED_TEXT,
  NOT_ENCRYPTED_TOO_LARGE,
  probeCandidate,
  remoteProblem,
  showsDecryptedNames,
  TOO_LARGE_AS_STORED,
  TOO_LARGE_FILE,
  TOO_LARGE_VERSION,
  versionPathText,
  versionRows,
  versionsListFailure,
  withPage,
} from "../../web/src/browse.js";
import { formatBytes } from "../../web/src/progress.js";

const GIB = 1024 ** 3;

/** Pieces of a long encrypted name (docs/FORMAT.md 6.6): "0" + 142 base32 characters, then "1" + the rest. */
const P0 = `0${"a".repeat(142)}`;
const P1 = `0${"b".repeat(142)}`;
const LAST = `1${"c".repeat(27)}`;
/** A long name's group, as the server gives it in `storedName` and a display segment's `stored`. */
const GROUP = `${P0}/${P1}/${LAST}`;

function inspection(patch: Partial<Inspection> = {}): Inspection {
  return { isDir: false, size: 100, mtime: 1, encrypted: false, validator: null, exported: false, downloadable: true, ...patch };
}

function entry(patch: Partial<BrowseEntry> = {}): BrowseEntry {
  return {
    name: "report.pdf",
    storedName: "report.pdf",
    path: "a/report.pdf",
    isDir: false,
    size: 2048,
    mtime: null,
    nameDecrypted: false,
    reserved: false,
    exported: false,
    ...patch,
  };
}

describe("crumbs", () => {
  it("a remote: Root, then one crumb per segment with its display name and stored path", () => {
    expect(
      crumbs("", [
        { stored: "abc", name: "Photos", decrypted: true },
        { stored: "def", name: "2026", decrypted: true },
      ]),
    ).toEqual([
      { label: "Root", path: "", decrypted: false },
      { label: "Photos", path: "abc", decrypted: true },
      { label: "2026", path: "abc/def", decrypted: true },
    ]);
  });

  it("a job: the destination folder first, the segments of that folder are not repeated", () => {
    const segments = [
      { stored: "backups", name: "backups", decrypted: false },
      { stored: "photos", name: "photos", decrypted: false },
      { stored: "x7", name: "Holiday", decrypted: true },
    ];
    expect(crumbs("backups/photos", segments)).toEqual([
      { label: "backups/photos", path: "backups/photos", decrypted: false },
      { label: "Holiday", path: "backups/photos/x7", decrypted: true },
    ]);
    expect(crumbs("backups/photos", segments.slice(0, 2))).toEqual([{ label: "backups/photos", path: "backups/photos", decrypted: false }]);
  });

  it("a long encrypted name: its group is one crumb that opens the full stored path", () => {
    const segments = [
      { stored: "backup", name: "backup", decrypted: false },
      { stored: GROUP, name: "Holiday", decrypted: true },
      { stored: "x7", name: "2026", decrypted: true },
    ];
    expect(crumbs("", segments)).toEqual([
      { label: "Root", path: "", decrypted: false },
      { label: "backup", path: "backup", decrypted: false },
      { label: "Holiday", path: `backup/${GROUP}`, decrypted: true },
      { label: "2026", path: `backup/${GROUP}/x7`, decrypted: true },
    ]);
  });

  it("a root of two plain segments named 0… and 1… skips exactly two (the server never groups the root)", () => {
    const segments = [
      { stored: "0a", name: "0a", decrypted: false },
      { stored: "1b", name: "1b", decrypted: false },
      { stored: GROUP, name: "Holiday", decrypted: true },
    ];
    expect(crumbs("0a/1b", segments)).toEqual([
      { label: "0a/1b", path: "0a/1b", decrypted: false },
      { label: "Holiday", path: `0a/1b/${GROUP}`, decrypted: true },
    ]);
  });

  it("a path ending in a piece folder: one crumb per piece", () => {
    const segments = [
      { stored: "backup", name: "backup", decrypted: false },
      { stored: P0, name: P0, decrypted: false },
      { stored: P1, name: P1, decrypted: false },
    ];
    expect(crumbs("backup", segments)).toEqual([
      { label: "backup", path: "backup", decrypted: false },
      { label: P0, path: `backup/${P0}`, decrypted: false },
      { label: P1, path: `backup/${P0}/${P1}`, decrypted: false },
    ]);
  });

  it("a bidi control in a name is shown, never applied", () => {
    expect(crumbs("", [{ stored: "s", name: "invoice‮fdp.exe", decrypted: false }])[1]!.label).toBe("invoice<U+202E>fdp.exe");
  });
});

describe("pages of a folder", () => {
  const page = (patch: Partial<BrowsePage> = {}): BrowsePage => ({ root: "", segments: [], entries: [], ...patch });
  const a = entry({ path: "d/a", storedName: "a" });
  const b = entry({ path: `d/${GROUP}`, storedName: GROUP, name: "long name", nameDecrypted: true });

  it("a page with no entry and a cursor offers Load more, and the next page is appended", () => {
    // A page that listed only piece folders that held nothing to show: no entry, a cursor.
    const first = withPage(null, "d", undefined, page({ cursor: "c1" }));
    expect(first.entries).toEqual([]);
    expect(hasMorePages(first)).toBe(true);
    expect(folderIsEmpty(first)).toBe(false);

    // "Load more": another such page, then one with entries; nothing is lost on the way.
    const second = withPage(withPage(first, "d", "c1", page({ entries: [a], cursor: "c2" })), "d", "c2", page({ cursor: "c3" }));
    expect(second.entries).toEqual([a]);
    expect(hasMorePages(second)).toBe(true);
    const last = withPage(second, "d", "c3", page({ entries: [b] }));
    expect(last.entries).toEqual([a, b]);
    expect(hasMorePages(last)).toBe(false);
    expect(folderIsEmpty(last)).toBe(false);
  });

  it("a whole folder with nothing in it is empty; another folder, or a first page, starts over", () => {
    expect(folderIsEmpty(withPage(null, "d", undefined, page()))).toBe(true);
    expect(folderIsEmpty(withPage(null, "d", undefined, page({ unsupported: [{ path: "d/x", isDir: false, reason: "size" }] })))).toBe(false);
    const shown = withPage(null, "d", undefined, page({ entries: [a], cursor: "c1" }));
    expect(withPage(shown, "e", "c1", page({ entries: [b] })).entries).toEqual([b]);
    expect(withPage(shown, "d", undefined, page({ entries: [b] })).entries).toEqual([b]);
  });
});

describe("entryLabel", () => {
  it("a decrypted name carries the decrypted mark and the size", () => {
    expect(entryLabel(entry({ name: "Report.pdf", nameDecrypted: true }))).toEqual({
      name: "Report.pdf",
      marks: ["decrypted"],
      size: formatBytes(2048),
    });
    expect(entryLabel(entry({ isDir: true })).size).toBe("—");
  });

  it("entryLabel marks an exported entry and shows its size as an estimate; downloadChoice allows it", () => {
    const label = entryLabel(entry({ name: "Report.docx", exported: true, size: 5000 }));
    expect(label.marks).toEqual(["exported when downloaded"]);
    expect(label.size).toBe(`about ${formatBytes(5000)}`);
    const choice = downloadChoice(inspection({ exported: true, size: 5000 }));
    expect(choice.allowed).toBe(true);
    expect(choice.offerAsStored).toBe(false);
    expect(choice.text).toMatch(/estimate/);
  });

  it("showsDecryptedNames: any decrypted entry or breadcrumb segment", () => {
    expect(showsDecryptedNames([entry()], [])).toBe(false);
    expect(showsDecryptedNames([entry({ nameDecrypted: true })], [])).toBe(true);
    expect(showsDecryptedNames([], [{ stored: "a", name: "A", decrypted: true }])).toBe(true);
  });
});

describe("downloadChoice", () => {
  it("downloadChoice: a 1 GiB file is allowed; a larger one is refused with the restore-job sentence; a file under another key is refused with the key sentence", () => {
    expect(MAX_DOWNLOAD_BYTES).toBe(GIB);
    // The server's verdict decides (the limit is on the plaintext of an encrypted file).
    expect(downloadChoice(inspection({ encrypted: true, size: GIB + 4096, plaintextSize: GIB, downloadable: true })).allowed).toBe(true);
    expect(downloadChoice(inspection({ size: GIB, downloadable: true })).allowed).toBe(true);

    const big = downloadChoice(inspection({ size: GIB + 1, downloadable: false, reason: "too_large" }));
    expect(big).toEqual({ allowed: false, text: TOO_LARGE_FILE, offerAsStored: false });
    expect(big.text).toMatch(/restore job/);

    const otherKey = downloadChoice(inspection({ problem: "wrong_key", downloadable: false, reason: "problem" }));
    expect(otherKey.allowed).toBe(false);
    expect(otherKey.text).toMatch(/another key/);
    expect(otherKey.offerAsStored).toBe(true);
  });

  it("follows the server's downloadable and reason, never a size it recomputes", () => {
    // A verdict the page would not have computed itself is still the one shown.
    expect(downloadChoice(inspection({ size: GIB * 2, downloadable: true, exported: true })).allowed).toBe(true);
    expect(downloadChoice(inspection({ size: 10, downloadable: false, reason: "too_large" })).text).toBe(TOO_LARGE_FILE);
    expect(downloadChoice(inspection({ downloadable: false })).allowed).toBe(false);
  });

  it("every problem offers the stored bytes, named by the problem field", () => {
    for (const problem of ["wrong_key", "bad_header", "corrupt"] as const) {
      const c = downloadChoice(inspection({ problem, encrypted: false, downloadable: false, reason: "problem" }));
      expect(c.allowed).toBe(false);
      expect(c.offerAsStored).toBe(true);
      expect(c.text).toMatch(/as stored/);
    }
  });

  it("a file that is not encrypted although the job encrypts: a warning with its own sentence and Download as stored, never 'still encrypted'", () => {
    const c = downloadChoice(inspection({ problem: "not_encrypted", encrypted: false, downloadable: false, reason: "problem" }));
    expect(c).toEqual({ allowed: false, text: NOT_ENCRYPTED_TEXT, offerAsStored: true, notEncrypted: true });
    // The controller's sentence, verbatim.
    expect(NOT_ENCRYPTED_TEXT).toBe(
      "Not encrypted by this app, although this job encrypts: it may have been replaced at the storage. Download it as stored only if you trust it.",
    );
    expect(c.text).not.toMatch(/still encrypted|offline tool/);
    // Over 1 GiB: nothing is downloadable here, and it is not called encrypted either.
    const big = downloadChoice(inspection({ problem: "not_encrypted", size: GIB + 1, downloadable: false, reason: "problem" }));
    expect(big).toEqual({ allowed: false, text: NOT_ENCRYPTED_TOO_LARGE, offerAsStored: false, notEncrypted: true });
    expect(big.text.startsWith("Not encrypted by this app, although this job encrypts")).toBe(true);
    expect(big.text).not.toMatch(/storagerelay|edgecrypt|still encrypted/);
    // The other problems carry no such flag.
    expect(downloadChoice(inspection({ problem: "wrong_key", downloadable: false, reason: "problem" })).notEncrypted).toBeUndefined();
    // A plain file the server allows (remote scope, or a plain job) stays an ordinary download.
    expect(downloadChoice(inspection()).notEncrypted).toBeUndefined();
  });

  it("a problem file over 1 GiB offers nothing here: not as stored, not a restore job, but a copy and the offline tool", () => {
    const c = downloadChoice(inspection({ problem: "wrong_key", size: GIB + 1, downloadable: false, reason: "problem" }));
    expect(c.allowed).toBe(false);
    expect(c.offerAsStored).toBe(false);
    expect(c.text).toContain(TOO_LARGE_AS_STORED);
    expect(c.text).not.toMatch(/restore job/);
    // Exactly 1 GiB stored can still be downloaded as stored.
    expect(downloadChoice(inspection({ problem: "corrupt", size: GIB, downloadable: false, reason: "problem" })).offerAsStored).toBe(true);
  });

  it("an encrypted file is decrypted, a plain one is sent as stored, a folder is refused", () => {
    expect(downloadChoice(inspection({ encrypted: true, plaintextSize: 10 })).text).toMatch(/Decrypted/);
    expect(downloadChoice(inspection()).text).toMatch(/as it is stored/);
    expect(downloadChoice(inspection({ isDir: true, downloadable: false, reason: "is_folder" })).allowed).toBe(false);
  });
});

describe("previous-versions folders and probing", () => {
  it("a reserved folder is marked, and no restore is offered on it or inside it", () => {
    expect(entryLabel(entry({ name: ".ecs-versions", isDir: true, reserved: true })).marks).toEqual(["previous versions"]);
    expect(canRestoreEntry({ reserved: true }, [])).toBe(false);
    expect(canRestoreEntry({ reserved: false }, [])).toBe(true);
    expect(canRestoreEntry({ reserved: false }, [{ stored: "backup" }, { stored: ".ecs-versions" }, { stored: "x" }])).toBe(false);
    expect(insideVersionsFolder([{ stored: "backup" }])).toBe(false);
    // A long name's group is one segment, never a versions folder; a versions folder under a
    // plain folder named 0… is one.
    expect(insideVersionsFolder([{ stored: "backup" }, { stored: GROUP }])).toBe(false);
    expect(insideVersionsFolder([{ stored: GROUP }])).toBe(false);
    expect(insideVersionsFolder([{ stored: "0x" }, { stored: ".ecs-versions" }, { stored: "y" }])).toBe(true);
    expect(insideVersionsFolder([{ stored: "0x" }, { stored: ".ecs-versions" }])).toBe(true);
    expect(canRestoreEntry({ reserved: false }, [{ stored: "backup" }, { stored: GROUP }])).toBe(true);
    // The server's folding: NFKC, lower case, trailing dots and spaces.
    for (const name of [".ecs-versions", ".ECS-Versions", ".ecs-versions. ", "\uFF0Eecs-versions"]) expect(isVersionsFolderName(name), name).toBe(true);
    expect(isVersionsFolderName("ecs-versions")).toBe(false);
  });

  it("probeCandidate: the first file with bytes that is not an exported document", () => {
    const list = [
      entry({ path: "d", isDir: true }),
      entry({ path: "empty", size: 0 }),
      entry({ path: "doc", exported: true }),
      entry({ path: "real", size: 9 }),
      entry({ path: "later", size: 9 }),
    ];
    expect(probeCandidate(list)?.path).toBe("real");
    expect(probeCandidate(list.slice(0, 3))).toBeNull();
  });

  it("a folder's own message key can never be a listed path", () => {
    expect(folderNoteKey("a/b")).toBe("\u0000a/b");
    expect(folderNoteKey("")).not.toBe("");
  });
});

describe("downloadFailure", () => {
  const fail = (status: number, code: string) => new ApiFailure(status, code, "Server words");

  it("decides by code; a remote that cannot be opened links to Remotes", () => {
    expect(downloadFailure(fail(409, "remote_auth_failed"), "file")).toMatchObject({ remotesLink: true, tone: "warn" });
    expect(downloadFailure(fail(409, "host_key_changed"), "version").text).toMatch(/host key/);
    expect(downloadFailure(fail(404, "not_found"), "file").text).toMatch(/no longer there/);
    expect(downloadFailure(fail(404, "not_found"), "jobVersion").text).toMatch(/version is no longer stored/);
    expect(downloadFailure(fail(409, "not_decryptable"), "version")).toMatchObject({ asStored: true, tone: "warn" });
    // The code may stand for a file that is not encrypted at all: never "still encrypted".
    for (const what of ["file", "version", "jobVersion"] as const) {
      const note = downloadFailure(fail(409, "not_decryptable"), what);
      expect(note.text).toMatch(/not encrypted by this app/);
      expect(note.text).not.toMatch(/still encrypted/);
    }
    expect(downloadFailure(fail(409, "changed"), "file").text).toMatch(/start it again/);
    // An unknown code: the server's message, as an error.
    expect(downloadFailure(fail(502, "remote_error"), "file")).toEqual({ text: "Server words", tone: "error" });
    expect(downloadFailure(new Error("x"), "file").tone).toBe("error");
  });

  it("413: a file points to a restore job, a version to the offline tool, the stored bytes to a copy", () => {
    expect(downloadFailure(fail(413, "too_large"), "file")).toMatchObject({ text: TOO_LARGE_FILE, tooLarge: true });
    expect(downloadFailure(fail(413, "too_large"), "version")).toMatchObject({ text: TOO_LARGE_VERSION, tooLarge: true });
    expect(downloadFailure(fail(413, "too_large"), "jobVersion").text).toBe(TOO_LARGE_VERSION);
    expect(downloadFailure(fail(413, "too_large"), "file", true)).toMatchObject({ text: TOO_LARGE_AS_STORED, tooLarge: true });
  });

  it("400 invalid_path: a version kept under a former destination folder has its own line", () => {
    expect(downloadFailure(fail(400, "invalid_path"), "jobVersion").text).toMatch(/former destination folder/);
    expect(downloadFailure(fail(400, "invalid_path"), "version").text).toMatch(/not one the job wrote/);
    expect(downloadFailure(fail(400, "invalid_path"), "file").text).toBe("Server words");
  });
});

describe("versionsListFailure", () => {
  const fail = (status: number, code: string) => new ApiFailure(status, code, "Server words");

  it("a versions list that could not be loaded: a remote problem links to Remotes; a missing job and a file the job did not write have their own lines", () => {
    for (const what of ["file", "job"] as const) {
      expect(versionsListFailure(fail(409, "remote_auth_failed"), what)).toMatchObject({ remotesLink: true, tone: "warn" });
      expect(versionsListFailure(fail(409, "host_not_allowed"), what)).toMatchObject({ remotesLink: true, tone: "warn" });
      // not_found on a list is the job, never "this version is no longer stored".
      const gone = versionsListFailure(fail(404, "not_found"), what);
      expect(gone).toEqual({ text: "This job no longer exists (it may have been deleted): go back to Browse.", tone: "warn" });
      expect(gone.text).not.toMatch(/version/);
      expect(versionsListFailure(fail(502, "remote_error"), what)).toEqual({ text: "Server words", tone: "error" });
      expect(versionsListFailure(new Error("x"), what).tone).toBe("error");
    }
    expect(versionsListFailure(fail(400, "invalid_path"), "file").text).toMatch(/not one the job wrote/);
    expect(versionsListFailure(fail(400, "invalid_path"), "job")).toEqual({ text: "Server words", tone: "error" });
  });
});

describe("remoteProblem", () => {
  it("remoteProblem has a line for remote_auth_failed, remote_credentials_unreadable, host_key_changed and host_not_allowed, and null for other codes", () => {
    expect(remoteProblem("remote_auth_failed")).toMatch(/Reconnect this remote on the Remotes page/);
    expect(remoteProblem("remote_credentials_unreadable")).toMatch(/Remotes page/);
    expect(remoteProblem("host_key_changed")).toMatch(/host key/);
    expect(remoteProblem("host_not_allowed")).toBe(
      "This remote's host is not one the app may connect to: it must be public (private, loopback, link-local and local addresses and names are refused, and for SFTP also Cloudflare addresses). Enter a public host for it on the Remotes page.",
    );
    // Its fixed line reaches every place a remote problem is shown, with the Remotes link.
    expect(downloadFailure(new ApiFailure(409, "host_not_allowed", "Server words"), "file")).toMatchObject({ remotesLink: true, tone: "warn" });
    expect(remoteProblem("not_found")).toBeNull();
    expect(remoteProblem("remote_error")).toBeNull();
    expect(remoteProblem("")).toBeNull();
  });
});

describe("versionRows", () => {
  const view = (patch: Partial<VersionView>): VersionView => ({
    at: Date.UTC(2026, 10, 11, 9, 30, 5),
    stamp: "20261111T093005000Z",
    size: 1234,
    reason: "replaced",
    state: "present",
    ...patch,
  });

  it("versionRows: present and unrecorded versions offer a download, missing ones do not", () => {
    const rows = versionRows(
      [
        view({ state: "present" }),
        view({ state: "unrecorded", reason: null, stamp: "20261110T000000000Z", at: Date.UTC(2026, 10, 10) }),
        view({ state: "missing", stamp: "20261109T000000000Z", at: Date.UTC(2026, 10, 9) }),
        view({ state: "duplicate", reason: null, size: 0, stamp: "20261108T000000000Z", at: Date.UTC(2026, 10, 8) }),
      ],
    );
    expect(rows.map((r) => r.download)).toEqual([true, true, false, false]);
    // Keys carry the row's index: two rows sharing a stamp and state stay distinct.
    expect(new Set(versionRows([view({}), view({})]).map((r) => r.key)).size).toBe(2);
    expect(rows[0]).toMatchObject({ time: "11 Nov 2026 09:30:05", size: formatBytes(1234), state: "Stored", reason: "Replaced by a newer copy" });
    expect(rows[1]!.reason).toBe("");
    expect(rows[2]!.state).toMatch(/Missing/);
    expect(rows[3]!.size).toBe("—");
  });

  it("an unchecked version (the list was cut short) is never called missing and may still be downloaded", () => {
    const [row] = versionRows([view({ state: "unchecked" })]);
    expect(row!.state).toBe("Not checked");
    expect(row!.state).not.toMatch(/missing/i);
    expect(row!.download).toBe(true);
  });

  it("times carry the year, on the given clock; an unknown zone falls back to UTC, labelled", () => {
    const at = Date.UTC(2026, 10, 11, 23, 30, 0);
    expect(formatVersionTime(at, "UTC")).toBe("11 Nov 2026 23:30:00");
    expect(formatVersionTime(at, "Asia/Jakarta")).toBe("12 Nov 2026 06:30:00");
    expect(formatVersionTime(at, "Not/AZone")).toBe("11 Nov 2026 23:30:00 UTC");
    expect(formatVersionTime(Number.NaN, "UTC")).toBe("—");
  });
});

describe("versionPathText", () => {
  it("versionPathText joins display names with ' › ', so a name holding / stays one name", () => {
    expect(versionPathText([{ name: "2023/24" }, { name: "a.txt" }])).toBe("2023/24 › a.txt");
  });

  it("shows each name through visibleName (a bidi control is spelled out) and one name alone", () => {
    expect(versionPathText([{ name: "a\u202Eb" }, { name: "c.txt" }])).toBe("a<U+202E>b › c.txt");
    expect(versionPathText([{ name: "only.txt" }])).toBe("only.txt");
    expect(versionPathText([])).toBe("");
  });
});

describe("history state", () => {
  it("a history state that is not a plain { path: string } is ignored", () => {
    expect(isSafeHistoryState({ path: "a/b" })).toBe(true);
    expect(browseState({ path: "a/b" })).toBe("a/b");
    expect(browseState({ path: "" })).toBe("");
    for (const bad of [
      null,
      undefined,
      "a/b",
      ["a"],
      {},
      { path: 1 },
      { path: "a", extra: true },
      { path: "a\u0000b" },
      { path: "x".repeat(4097) },
      Object.assign(Object.create({ inherited: 1 }) as object, { path: "a" }),
      { importRemote: { name: "x" } },
    ]) {
      expect(isSafeHistoryState(bad)).toBe(false);
      expect(browseState(bad)).toBeNull();
    }
  });

  it("insideRoot: the root itself or below it, compared exactly", () => {
    expect(insideRoot("", "anything")).toBe(true);
    expect(insideRoot("b/p", "b/p")).toBe(true);
    expect(insideRoot("b/p", "b/p/x")).toBe(true);
    expect(insideRoot("b/p", "b/px")).toBe(false);
    expect(insideRoot("b/p", "B/p/x")).toBe(false);
    expect(insideRoot("b/p", "")).toBe(false);
  });
});
