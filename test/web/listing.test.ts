import { describe, expect, it } from "vitest";
import { chooseButton, childName, labelsOf, labelsText, parentOf, pickerDir, unsupportedView, visibleName } from "../../web/src/listing.js";

/** The folder picker's source, as text (inlined by Vite at test time). */
const pickerSource = Object.values(
  import.meta.glob("../../web/src/components/FolderPicker.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>,
)[0];

const S3_OFF = { type: "s3", config: { encodeNames: false } };
const DRIVE_OFF = { type: "gdrive", config: { encodeNames: false } };

describe("folder picker helpers", () => {
  it("names a child relative to the folder being shown", () => {
    expect(childName("", "photos")).toBe("photos");
    expect(childName("a/b", "a/b/c")).toBe("c");
    expect(parentOf("")).toBe("");
    expect(parentOf("a")).toBe("");
    expect(parentOf("a/b/c")).toBe("a/b");
  });

  it("describes names the remote cannot represent, with the reason", () => {
    expect(unsupportedView("u", { path: "u/", isDir: true, reason: "name" }, S3_OFF)).toEqual({
      name: "(folder with an empty name)",
      reason: "A folder with an empty name — it can't be opened or copied. Turn on “Encode special names” for this remote to copy it",
    });
    expect(unsupportedView("v", { path: "v/", isDir: false, reason: "name" }, S3_OFF)).toEqual({
      name: "(this folder's own marker object)",
      reason: "An object whose name ends in “/” and holds data — it can't be copied. Turn on “Encode special names” for this remote to copy it",
    });
    expect(unsupportedView("", { path: "locked", isDir: true, reason: "undescribed" })).toEqual({
      name: "locked",
      reason: "The server listed it but would not describe it — often a permission problem",
    });
    expect(unsupportedView("d", { path: "d/x/", isDir: false, reason: "name" }).name).toBe("x/");
    expect(unsupportedView("d", { path: "d/big.bin", isDir: false, reason: "size" })).toEqual({
      name: "big.bin",
      reason: "The server reported an invalid size for it — it can't be copied",
    });
    expect(unsupportedView("d", { path: "d/to-elsewhere", isDir: true, reason: "link" })).toEqual({
      name: "to-elsewhere",
      reason: "A shortcut, a link to a folder, a broken link or a special file — it is skipped",
    });
  });

  it("describes the cloud drives' reasons (Plan 3C)", () => {
    expect(unsupportedView("d", { path: "d/Report", isDir: false, reason: "duplicate" })).toEqual({
      name: "Report",
      reason: "Two items here share this name — rename one in Google Drive",
    });
    expect(unsupportedView("d", { path: "d/Photos", isDir: true, reason: "duplicate" }).reason).toBe(
      "Two items here share this name — rename one in Google Drive",
    );
    expect(unsupportedView("", { path: "Survey", isDir: false, reason: "native" })).toEqual({
      name: "Survey",
      reason: "A Google or OneNote item with no downloadable file — it can't be copied",
    });
    // Dropbox plan Task 8 (owner answer Q4): a Dropbox Paper document or another file Dropbox cannot download is skipped.
    const dropbox = { type: "dropbox", config: { clientId: "k", account: "a@example.com" } };
    expect(unsupportedView("d", { path: "d/Plan.paper", isDir: false, reason: "native" }, dropbox)).toEqual({
      name: "Plan.paper",
      reason: "A Dropbox Paper document or another file Dropbox cannot download — it is not copied",
    });
    for (const type of ["gdrive", "onedrive"]) {
      expect(unsupportedView("", { path: "Survey", isDir: false, reason: "native" }, { type, config: null }).reason, type).toBe(
        "A Google or OneNote item with no downloadable file — it can't be copied",
      );
    }
    // Any other type: a neutral text, never another provider's (review M2).
    expect(unsupportedView("", { path: "Doc", isDir: false, reason: "native" }, { type: "ftpx", config: null }).reason).toBe(
      "An item with no downloadable file — it can't be copied",
    );
    // pCloud plan Task 8: a Crypto folder (the adapter lists it as "native"; Q6: skipped).
    expect(unsupportedView("", { path: "Crypto Folder", isDir: true, reason: "native" }, { type: "pcloud", config: null })).toEqual({
      name: "Crypto Folder",
      reason: "A pCloud Crypto folder — its content cannot be read by the app and is not copied",
    });
    expect(unsupportedView("", { path: "Huge sheet", isDir: false, reason: "export_too_large" })).toEqual({
      name: "Huge sheet",
      reason: "A Google document too large for Google to export — it can't be copied",
    });
    expect(unsupportedView("d", { path: "d/Report.docx", isDir: false, reason: "export_failed" })).toEqual({
      name: "Report.docx",
      reason: "Google could not export this document — it is tried again on the next run",
    });
  });

  it("a name that is not a usable path segment (a cloud drive's “a/b”, “..”) is not described as an S3 marker", () => {
    expect(unsupportedView("d", { path: "d/a/b", isDir: false, reason: "name" }, DRIVE_OFF)).toEqual({
      name: "a/b",
      reason:
        "A name that can't be used in a path here (it holds “/” or is “.” or “..”) — it can't be copied. Turn on “Encode special names” for this remote to copy it",
    });
    expect(unsupportedView("", { path: "..", isDir: true, reason: "name" }).reason).toMatch(/can't be used in a path/);
  });

  it("(final review) the hint to turn on “Encode special names” only where the option would help", () => {
    const HINT = "Turn on “Encode special names” for this remote to copy it";
    const slash = { path: "d/a/b", isDir: false, reason: "name" } as const;
    const emptyDir = { path: "u/", isDir: true, reason: "name" } as const;
    const marker = { path: "v/", isDir: false, reason: "name" } as const;
    // Helps: S3 empty names and keys ending in "/", Drive names with "/" (or . and ..), option off.
    expect(unsupportedView("u", emptyDir, S3_OFF).reason).toContain(HINT);
    expect(unsupportedView("v", marker, S3_OFF).reason).toContain(HINT);
    expect(unsupportedView("d", slash, DRIVE_OFF).reason).toContain(HINT);
    // A config stored before the option existed (no field) counts as off.
    expect(unsupportedView("u", emptyDir, { type: "s3", config: {} }).reason).toContain(HINT);
    // Already on: the name is one the option cannot help (an empty Drive name, say).
    const driveOn = { type: "gdrive", config: { encodeNames: true } };
    const s3On = { type: "s3", config: { encodeNames: true } };
    expect(unsupportedView("d", slash, driveOn).reason).not.toContain(HINT);
    expect(unsupportedView("", { path: "", isDir: false, reason: "name" }, driveOn).reason).not.toContain(HINT);
    expect(unsupportedView("u", emptyDir, s3On).reason).not.toContain(HINT);
    // The option cannot help that kind of name on that type, or the type has no option.
    expect(unsupportedView("d", slash, S3_OFF).reason).not.toContain(HINT);
    expect(unsupportedView("u", emptyDir, DRIVE_OFF).reason).not.toContain(HINT);
    for (const type of ["webdav", "sftp", "onedrive"]) {
      expect(unsupportedView("d", slash, { type, config: {} }).reason, type).not.toContain(HINT);
      expect(unsupportedView("u", emptyDir, { type, config: {} }).reason, type).not.toContain(HINT);
    }
    // Unknown remote, or a config that cannot be read: no hint.
    expect(unsupportedView("d", slash).reason).not.toContain(HINT);
    expect(unsupportedView("u", emptyDir, { type: "s3", config: null }).reason).not.toContain(HINT);
    // Without the hint the sentence still ends cleanly.
    expect(unsupportedView("d", slash).reason).toBe("A name that can't be used in a path here (it holds “/” or is “.” or “..”) — it can't be copied.");
  });

  it("a name the server sent in a form the app cannot address says to rename it at the server", () => {
    expect(unsupportedView("d", { path: "d/caf\uFFFD.txt", isDir: false, reason: "unaddressable" })).toEqual({
      name: "caf\uFFFD.txt",
      reason: "The server sent this name in a form the app cannot address — rename it at the server with UTF-8 characters, or for S3 check that the server lists folders by the / delimiter",
    });
  });
});

describe("the picker's folder names (display only)", () => {
  it("opens a path without its empty segments", () => {
    expect(pickerDir("")).toBe("");
    expect(pickerDir("/")).toBe("");
    expect(pickerDir("/a//b/")).toBe("a/b");
    expect(pickerDir("photos/2026")).toBe("photos/2026");
  });

  it("takes the server's segments when there is one per segment of the folder", () => {
    expect(labelsOf("", [])).toEqual([]);
    expect(labelsOf("", undefined)).toEqual([]);
    expect(labelsOf("x/2023／24", ["x", "2023/24"])).toEqual(["x", "2023/24"]);
    // An answer without segments (an older Worker): the path's own segments.
    expect(labelsOf("x/2023／24", undefined)).toEqual(["x", "2023／24"]);
    // A count that does not match the path is not trusted.
    expect(labelsOf("a/b", ["only"])).toEqual(["a", "b"]);
    // Empty segments of an un-normalised path are not segments, so the display names still apply.
    expect(labelsOf("a//b/", ["A", "B"])).toEqual(["A", "B"]);
  });

  it("joins the names with “/”, or with “ › ” when a name holds “/” itself", () => {
    expect(labelsText([])).toBe("");
    expect(labelsText(["photos", "2026"])).toBe("photos/2026");
    expect(labelsText(["x", "2023/24"])).toBe("x › 2023/24");
    expect(labelsText(["2023/24"])).toBe("2023/24");
  });
});

describe("visibleName (names from a storage server, for display)", () => {
  it("shows explicit bidi controls instead of letting them reorder the name", () => {
    // "invoice<RLO>fdp.exe" would render as "invoiceexe.pdf".
    expect(visibleName("invoice\u202Efdp.exe")).toBe("invoice<U+202E>fdp.exe");
    expect(visibleName("a\u202Ab\u202Bc\u202Cd\u202De")).toBe("a<U+202A>b<U+202B>c<U+202C>d<U+202D>e");
    expect(visibleName("\u2066x\u2067y\u2068z\u2069")).toBe("<U+2066>x<U+2067>y<U+2068>z<U+2069>");
  });

  it("leaves ordinary names, right-to-left text and emoji alone", () => {
    for (const name of ["photos", "2026/IMG 0001.jpg", "שלום.txt", "تقرير.pdf", "👨‍👩‍👧 family", ""]) {
      expect(visibleName(name)).toBe(name);
    }
  });
});

describe("the picker's choose button while a folder opens (plan 2026-11-29-pcloud-api, 10.13)", () => {
  const root = { dir: "", name: "" };
  const photos = { dir: "photos", name: "photos" };
  const y2026 = { dir: "photos/2026", name: "2026" };

  it("nothing listed yet: disabled, “Loading…”", () => {
    expect(chooseButton({ listed: null, loading: true, target: photos })).toEqual({ label: "Loading…", disabled: true, opening: false });
    expect(chooseButton({ listed: null, loading: true, target: root })).toEqual({ label: "Loading…", disabled: true, opening: false });
    expect(chooseButton({ listed: null, loading: true, target: null })).toEqual({ label: "Loading…", disabled: true, opening: false });
    // A first listing that failed: still disabled, with today's words.
    expect(chooseButton({ listed: null, loading: false, target: root })).toEqual({ label: "Use the root", disabled: true, opening: false });
  });

  it("a folder is listed and another is being opened: disabled, “Loading “NAME”…”, the root “Loading the root…”", () => {
    expect(chooseButton({ listed: photos, loading: true, target: y2026 })).toEqual({ label: "Loading “2026”…", disabled: true, opening: true });
    expect(chooseButton({ listed: root, loading: true, target: photos })).toEqual({ label: "Loading “photos”…", disabled: true, opening: true });
    expect(chooseButton({ listed: y2026, loading: true, target: root })).toEqual({ label: "Loading the root…", disabled: true, opening: true });
  });

  it("more pages of the listed folder are being loaded: enabled, “Use “NAME”” as today", () => {
    expect(chooseButton({ listed: photos, loading: true, target: photos })).toEqual({ label: "Use “photos”", disabled: false, opening: false });
    expect(chooseButton({ listed: root, loading: true, target: root })).toEqual({ label: "Use the root", disabled: false, opening: false });
  });

  it("an error with a folder listed, or nothing loading: enabled for the folder that is listed", () => {
    expect(chooseButton({ listed: photos, loading: false, target: y2026 })).toEqual({ label: "Use “photos”", disabled: false, opening: false });
    expect(chooseButton({ listed: y2026, loading: false, target: y2026 })).toEqual({ label: "Use “2026”", disabled: false, opening: false });
    expect(chooseButton({ listed: root, loading: false, target: null })).toEqual({ label: "Use the root", disabled: false, opening: false });
  });

  it("a name is shown through visibleName, in the button and while it opens", () => {
    const rlo = String.fromCodePoint(0x202e);
    const odd = { dir: `x/a${rlo}b`, name: `a${rlo}b` };
    expect(chooseButton({ listed: odd, loading: false, target: odd }).label).toBe("Use “a<U+202E>b”");
    expect(chooseButton({ listed: root, loading: true, target: odd }).label).toBe("Loading “a<U+202E>b”…");
  });

  it("the picker takes the button's words and its disabled from the helper, and marks the list busy", () => {
    const source = pickerSource ?? "";
    expect(source).toContain("const choose = chooseButton({");
    expect(source).toContain("disabled={choose.disabled} onClick={() => onChoose(dir)}");
    expect(source).toContain("{choose.label}");
    expect(source).toContain("aria-busy={choose.opening}");
    // The live region's "Loading…" line stays.
    expect(source).toContain('{loading && <p className="muted small">Loading…</p>}');
    // The folder being opened is remembered before the request goes out.
    expect(source).toMatch(/setTarget\(\{ dir, name \}\);\s*setLoading\(true\);/);
  });
});
