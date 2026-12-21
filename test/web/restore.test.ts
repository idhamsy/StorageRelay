import { describe, expect, it } from "vitest";
import type { RemoteType } from "../../web/src/api.js";
import {
  alwaysFoldsCase,
  emptyJobDraft,
  fieldOfJobError,
  jobRequest,
  mayFoldCase,
  messageForField,
  mirrorBlockedReason,
  validateJobDraft,
  type JobDraft,
} from "../../web/src/job-form.js";
import {
  fileRestoreBase,
  globForExactName,
  INEXPRESSIBLE_NAME,
  restoreCaseNote,
  restoreContextOf,
  RESTORE_DECRYPT_JOB_NOTE,
  restoreDraft,
  restoreFolderName,
  restoreGuessNote,
  restoreInsideSourceNote,
  restoreNavigationState,
  restorePrefillFromState,
  restoreSourceFor,
  restoreStamp,
  type RestorePrefill,
  type RestoreSource,
} from "../../web/src/restore.js";

const NOW = new Date(Date.UTC(2026, 10, 11, 9, 30, 42));
const TZ = "UTC";
/** An encrypted name as the Worker writes them (lower-case base32). */
const ENC = "mfrggzdfmztwq2lknnwg23tpobyxe43uov3ho6dzpiydcmrtgq2tmnzyhe";

const JOB: NonNullable<RestoreSource["job"]> = {
  id: "j1",
  name: "Nightly photos",
  srcRemoteId: "laptop",
  srcPath: "photos",
  transform: "encrypt",
  encryptNames: true,
};

function draftOf(src: RestoreSource): JobDraft {
  const d = restoreDraft(src, NOW, TZ);
  if ("blocked" in d) throw new Error(`blocked: ${d.blocked}`);
  return d;
}

describe("globForExactName", () => {
  it("globForExactName: an encrypted name and 'report.pdf' pass; names with *, ?, a comma, outer spaces, a leading ./, a control character or 1025 characters give null; 1024 pass", () => {
    expect(globForExactName(ENC)).toBe(ENC);
    expect(globForExactName("report.pdf")).toBe("report.pdf");
    // Characters that are literal in a pattern stay as they are.
    expect(globForExactName("a [draft] (1) {x}.txt")).toBe("a [draft] (1) {x}.txt");
    expect(globForExactName(".hidden")).toBe(".hidden");
    for (const bad of ["a*.pdf", "what?.txt", "a,b.txt", " lead.txt", "trail.txt ", "./x", "/x", "tab\there", "nul\u0000", "del\u007f", "x".repeat(1025), "", ".", ".."]) {
      expect(globForExactName(bad)).toBeNull();
    }
    expect(globForExactName("x".repeat(1024))).toBe("x".repeat(1024));
  });
});

describe("restoreFolderName", () => {
  it("appends -restored-<YYYYMMDD-HHmm> on the given clock, or restored-… at the root", () => {
    expect(restoreStamp(NOW)).toBe("20261111-0930");
    expect(restoreFolderName("photos/2026", NOW)).toBe("photos/2026-restored-20261111-0930");
    expect(restoreFolderName("", NOW)).toBe("restored-20261111-0930");
    expect(restoreFolderName("/photos/", NOW)).toBe("photos-restored-20261111-0930");
    expect(restoreFolderName("photos", NOW, "Asia/Jakarta")).toBe("photos-restored-20261111-1630");
    expect(restoreFolderName("photos", NOW, "Not/AZone")).toBe("photos-restored-20261111-0930");
  });
});

describe("restoreDraft", () => {
  it("restoreDraft from a job's backup: decrypt, names as the job has them, migrate, mirror off, destination the job's source remote and '<srcPath>-restored-<stamp>'", () => {
    const d = draftOf({ remoteId: "r2", folder: `backup/${ENC}`, namesEncrypted: true, encrypted: true, job: JOB });
    expect(d).toMatchObject({
      srcRemoteId: "r2",
      srcPath: `backup/${ENC}`,
      dstRemoteId: "laptop",
      dstPath: "photos-restored-20261111-0930",
      transform: "decrypt",
      encryptNames: true,
      kind: "migrate",
      preset: { kind: "manual" },
      mirror: false,
      keepVersions: "0",
      keepVersionDays: "",
      includeGlob: "",
      excludeGlob: "",
    });
    expect(d.name).toBe("Restore Nightly photos 20261111-0930");
    // What the editor would send: a valid, unscheduled job with mirror off.
    expect(validateJobDraft(d)).toEqual({});
    expect(jobRequest(d)).toMatchObject({ schedule: null, mirror: false, keepVersions: 0, kind: "migrate" });

    const visibleNames = draftOf({ remoteId: "r2", folder: "backup", namesEncrypted: false, encrypted: true, job: { ...JOB, encryptNames: false } });
    expect(visibleNames).toMatchObject({ transform: "decrypt", encryptNames: false });
    // A plain copy (or a decrypt job's plaintext output) is restored by a plain copy.
    expect(draftOf({ remoteId: "r2", folder: "backup", namesEncrypted: false, encrypted: false, job: { ...JOB, transform: "plain" } })).toMatchObject({
      transform: "plain",
      encryptNames: false,
    });
    expect(draftOf({ remoteId: "r2", folder: "backup", namesEncrypted: false, encrypted: false, job: { ...JOB, transform: "decrypt" } })).toMatchObject({
      transform: "plain",
      encryptNames: false,
    });
  });

  it("a decrypt job's restore: a plain copy, the destination remote left EMPTY (its source remote is the encrypted store), and the banner says why", () => {
    // J2 decrypts cloud:backup → nas:restore; Browse of J2 shows the plain files on nas.
    const decryptJob: NonNullable<RestoreSource["job"]> = {
      id: "j2",
      name: "Restore to NAS",
      srcRemoteId: "cloud",
      srcPath: "backup",
      transform: "decrypt",
      encryptNames: true,
    };
    const src: RestoreSource = { remoteId: "nas", folder: "restore", namesEncrypted: false, encrypted: false, job: decryptJob };
    const d = draftOf(src);
    expect(d).toMatchObject({ srcRemoteId: "nas", srcPath: "restore", dstRemoteId: "", transform: "plain", encryptNames: false, mirror: false });
    expect(d.dstRemoteId).not.toBe("cloud");
    // A single file and a subfolder alike.
    expect(draftOf({ ...src, fileStoredName: "a.txt" }).dstRemoteId).toBe("");
    expect(draftOf({ ...src, folder: "restore/sub" }).dstRemoteId).toBe("");
    // The banner's line, verbatim (controller ruling), shown for a decrypt job only.
    expect(RESTORE_DECRYPT_JOB_NOTE).toBe(
      "This job decrypts: the files here are plain. Choose where to restore them; to put them back on encrypted storage, choose Encrypt.",
    );
    expect(restoreContextOf(src).decryptJob).toBe(true);
    expect(restoreContextOf({ ...src, job: JOB }).decryptJob).toBe(false);
    expect(restoreContextOf({ ...src, job: { ...JOB, transform: "plain" } }).decryptJob).toBe(false);
    expect(restoreContextOf({ remoteId: "nas", folder: "x", namesEncrypted: false, encrypted: false }).decryptJob).toBe(false);
    // An encrypt or plain job still pre-fills its source remote.
    expect(draftOf({ ...src, job: { ...decryptJob, transform: "plain" } }).dstRemoteId).toBe("cloud");
    expect(draftOf({ ...src, job: { ...decryptJob, transform: "encrypt" } }).dstRemoteId).toBe("cloud");
  });

  it("a job that backs up its remote's whole root: the destination remote is left for the user, the folder is restored-<stamp>", () => {
    for (const srcPath of ["", "/"]) {
      const d = draftOf({ remoteId: "r2", folder: "backup", namesEncrypted: true, encrypted: true, job: { ...JOB, srcPath } });
      expect(d.dstRemoteId).toBe("");
      expect(d.dstPath).toBe("restored-20261111-0930");
    }
  });

  it("restoreDraft from a bare remote leaves the destination remote empty and picks decrypt only when the names or the file are encrypted", () => {
    const names = draftOf({ remoteId: "r2", folder: ENC, namesEncrypted: true, encrypted: false });
    expect(names).toMatchObject({ dstRemoteId: "", dstPath: "restored-20261111-0930", transform: "decrypt", encryptNames: true, mirror: false });
    expect(names.name).toBe("Restore files 20261111-0930");
    expect(draftOf({ remoteId: "r2", folder: "docs", namesEncrypted: false, encrypted: true })).toMatchObject({
      dstRemoteId: "",
      transform: "decrypt",
      encryptNames: false,
    });
    expect(draftOf({ remoteId: "r2", folder: "docs", namesEncrypted: false, encrypted: false })).toMatchObject({
      dstRemoteId: "",
      transform: "plain",
      encryptNames: false,
    });
  });

  it("restoreDraft for one file uses its folder and an include glob of its stored name; an inexpressible name is blocked with the reason", () => {
    const d = draftOf({ remoteId: "r2", folder: `backup/${ENC}`, fileStoredName: ENC, namesEncrypted: true, encrypted: true, job: JOB });
    expect(d.srcPath).toBe(`backup/${ENC}`);
    expect(d.includeGlob).toBe(ENC);
    expect(jobRequest(d).includeGlob).toBe(ENC);
    expect(validateJobDraft(d)).toEqual({});
    expect(draftOf({ remoteId: "r2", folder: "", fileStoredName: "report.pdf", namesEncrypted: false, encrypted: false }).includeGlob).toBe("report.pdf");

    expect(restoreDraft({ remoteId: "r2", folder: "docs", fileStoredName: "a*b.txt", namesEncrypted: false, encrypted: false }, NOW, TZ)).toEqual({
      blocked: INEXPRESSIBLE_NAME,
    });
    expect(INEXPRESSIBLE_NAME).toMatch(/Restore its folder instead, or download the file/);
  });

  it("restoreDraft never produces the backup job's original source folder, nor a destination equal to or inside the source folder of the restore, and never turns mirror on", () => {
    const sources: RestoreSource[] = [
      { remoteId: "r2", folder: "backup", namesEncrypted: true, encrypted: true, job: JOB },
      { remoteId: "r2", folder: "", namesEncrypted: false, encrypted: false, job: { ...JOB, srcPath: "" } },
      { remoteId: "r2", folder: "", namesEncrypted: false, encrypted: false },
      // A job whose source and backup live on one remote, side by side.
      { remoteId: "laptop", folder: "photos-restored-20261111-0930/backup", namesEncrypted: true, encrypted: true, job: JOB },
      { remoteId: "laptop", folder: "", namesEncrypted: true, encrypted: true, job: { ...JOB, srcPath: "x" } },
    ];
    for (const src of sources) {
      const d = draftOf(src);
      expect(d.mirror).toBe(false);
      expect(d.kind).toBe("migrate");
      expect(d.preset).toEqual({ kind: "manual" });
      if (src.job !== undefined) expect(d.dstRemoteId === src.job.srcRemoteId && d.dstPath === src.job.srcPath).toBe(false);
      if (d.dstRemoteId === src.remoteId) {
        const inside = d.dstPath === d.srcPath || d.srcPath === "" || d.dstPath.startsWith(`${d.srcPath}/`) || d.srcPath.startsWith(`${d.dstPath}/`);
        expect(inside).toBe(false);
      }
    }
    // The overlapping ones leave the destination remote for the user to choose.
    expect(draftOf(sources[3]!).dstRemoteId).toBe("");
    expect(draftOf(sources[4]!).dstRemoteId).toBe("");
  });

  it("a browsed folder is taken as stored: white space at either end is kept (the server keeps it), only '/' is trimmed", () => {
    expect(draftOf({ remoteId: "r2", folder: " docs /x ", namesEncrypted: false, encrypted: false }).srcPath).toBe(" docs /x ");
    expect(draftOf({ remoteId: "r2", folder: "/a b/", namesEncrypted: false, encrypted: false }).srcPath).toBe("a b");
    // Compared exactly: " photos-restored-…" is another folder than the pre-filled "photos-restored-…".
    const d = draftOf({ remoteId: "laptop", folder: " photos-restored-20261111-0930", namesEncrypted: true, encrypted: true, job: JOB });
    expect(d.srcPath).toBe(" photos-restored-20261111-0930");
    expect(d.dstRemoteId).toBe("laptop");
    expect(d.dstPath).toBe("photos-restored-20261111-0930");
  });
});

describe("restoreCaseNote", () => {
  it("restoreCaseNote: the definite sentence where names always fold case, the conditional one where they only may, null where names are case-sensitive and for no destination", () => {
    const DEFINITE = "Names that differ only in capital letters cannot both be restored here: the second one fails.";
    const CONDITIONAL =
      "If this server treats capital and small letters as the same (some do), two names that differ only in capital letters become one file: only one of them is restored.";
    const plain = { ...emptyJobDraft("UTC"), transform: "plain" as const };
    const types: RemoteType[] = ["s3", "webdav", "sftp", "gdrive", "onedrive", "dropbox"];
    for (const t of types) {
      // One list: the mirror rule refuses plaintext names exactly where names may fold case.
      expect(mayFoldCase(t), t).toBe(mirrorBlockedReason(plain, t) !== null);
      // "Always" is a subset of "may".
      if (alwaysFoldsCase(t)) expect(mayFoldCase(t), t).toBe(true);
      const note = restoreCaseNote(t);
      if (!mayFoldCase(t)) expect(note, t).toBeNull();
      else expect(note, t).toBe(alwaysFoldsCase(t) ? DEFINITE : CONDITIONAL);
    }
    // Today's types: OneDrive and Dropbox always fold case; WebDAV and SFTP servers only may; S3 and Google Drive do not.
    expect(types.filter(alwaysFoldsCase)).toEqual(["onedrive", "dropbox"]);
    expect(restoreCaseNote("onedrive")).toBe(DEFINITE);
    expect(restoreCaseNote("dropbox")).toBe(DEFINITE);
    expect(restoreCaseNote("sftp")).toBe(CONDITIONAL);
    expect(restoreCaseNote("webdav")).toBe(CONDITIONAL);
    expect(restoreCaseNote("s3")).toBeNull();
    expect(restoreCaseNote("gdrive")).toBeNull();
    expect(restoreCaseNote(undefined)).toBeNull();
    expect(alwaysFoldsCase(undefined)).toBe(false);
  });
});

describe("the banner's notes", () => {
  const backupJob = { name: "Nightly photos", srcRemoteId: "laptop", srcPath: "photos" };

  it("restoreInsideSourceNote: shown for the job's source folder and inside it on its remote, not outside", () => {
    const line =
      'This folder is inside the folder that job "Nightly photos" backs up, so its next run will back up the restored files too. Choose another remote or folder, or exclude it in that job first.';
    expect(restoreInsideSourceNote(backupJob, "laptop", "photos")).toBe(line);
    expect(restoreInsideSourceNote(backupJob, "laptop", "photos/restored")).toBe(line);
    expect(restoreInsideSourceNote(backupJob, "laptop", "/photos/2026/")).toBe(line);
    // What the user types is saved trimmed, so it is compared trimmed.
    expect(restoreInsideSourceNote(backupJob, "laptop", "  photos/x  ")).toBe(line);
    // Outside: the pre-filled sibling, another folder, another remote, no remote yet, no job.
    expect(restoreInsideSourceNote(backupJob, "laptop", "photos-restored-20261111-0930")).toBeNull();
    expect(restoreInsideSourceNote(backupJob, "laptop", "")).toBeNull();
    expect(restoreInsideSourceNote(backupJob, "laptop", "Photos/x")).toBeNull();
    expect(restoreInsideSourceNote(backupJob, "nas", "photos/x")).toBeNull();
    expect(restoreInsideSourceNote(backupJob, "", "photos/x")).toBeNull();
    expect(restoreInsideSourceNote(null, "laptop", "photos/x")).toBeNull();
  });

  it("restoreInsideSourceNote follows a manual pick: the pre-fill is outside, a folder picked inside a non-root source is not", () => {
    const d = draftOf({ remoteId: "r2", folder: "backup", namesEncrypted: true, encrypted: true, job: JOB });
    const ctx = restoreContextOf({ remoteId: "r2", folder: "backup", namesEncrypted: true, encrypted: true, job: JOB });
    expect(restoreInsideSourceNote(ctx.backupJob, d.dstRemoteId, d.dstPath)).toBeNull();
    // The user then picks a folder inside the job's source on the same remote.
    expect(restoreInsideSourceNote(ctx.backupJob, d.dstRemoteId, "photos/old")).not.toBeNull();
  });

  it("restoreInsideSourceNote for a job of the remote's root: any folder of that remote, once the user picks it", () => {
    const rootJob = { ...backupJob, srcPath: "" };
    const d = draftOf({ remoteId: "r2", folder: "backup", namesEncrypted: true, encrypted: true, job: { ...JOB, srcPath: "" } });
    expect(restoreInsideSourceNote(rootJob, d.dstRemoteId, d.dstPath)).toBeNull(); // no remote chosen yet
    expect(restoreInsideSourceNote(rootJob, "laptop", d.dstPath)).not.toBeNull();
    expect(restoreInsideSourceNote(rootJob, "nas", d.dstPath)).toBeNull();
  });

  it("restoreGuessNote: one file looked at, none, or (with a job) nothing to say", () => {
    expect(restoreGuessNote("probed")).toMatch(/^Only one file was looked at/);
    expect(restoreGuessNote("unknown")).toMatch(/^No file could be looked at/);
    expect(restoreGuessNote(null)).toBeNull();
  });
});

describe("restoreSourceFor", () => {
  const base = { remoteId: "r2", folder: "docs", namesEncrypted: false };

  it("with a job: its transform decides, nothing is probed, the job's fields are copied", () => {
    const src = restoreSourceFor(base, JOB, null);
    expect(src).toEqual({ ...base, encrypted: true, job: JOB });
    expect(restoreContextOf(src)).toEqual({
      backupJob: { name: JOB.name, srcRemoteId: JOB.srcRemoteId, srcPath: JOB.srcPath },
      guess: null,
      decryptJob: false,
    });
    expect(restoreSourceFor(base, { ...JOB, transform: "plain" }, { encrypted: true }).encrypted).toBe(false);
  });

  it("without a job: one probed file decides, a problem counts as encrypted, no file is 'unknown'", () => {
    expect(restoreSourceFor(base, null, { encrypted: true })).toEqual({ ...base, encrypted: true, looked: "probed" });
    expect(restoreSourceFor(base, null, { encrypted: false, problem: "wrong_key" })).toMatchObject({ encrypted: true, looked: "probed" });
    expect(restoreSourceFor(base, null, { encrypted: false })).toMatchObject({ encrypted: false, looked: "probed" });
    // A file reported as not encrypted (job scope only) never makes a restore decrypt.
    expect(restoreSourceFor(base, null, { encrypted: false, problem: "not_encrypted" })).toMatchObject({ encrypted: false, looked: "probed" });
    const none = restoreSourceFor({ ...base, fileStoredName: "a.txt" }, null, null);
    expect(none).toEqual({ ...base, fileStoredName: "a.txt", encrypted: false, looked: "unknown" });
    expect(restoreContextOf(none)).toEqual({ backupJob: null, guess: "unknown", decryptJob: false });
    expect(restoreDraft(restoreSourceFor(base, null, { encrypted: true }), NOW, TZ)).toMatchObject({ transform: "decrypt", encryptNames: false });
  });
});

describe("handing the draft to the editor", () => {
  const prefillOf = (src: RestoreSource): RestorePrefill => ({ draft: draftOf(src), context: restoreContextOf(src) });

  it("round-trips through history.state and is rebuilt as a restore whatever the state says", () => {
    for (const src of [
      { remoteId: "r2", folder: `backup/${ENC}`, fileStoredName: ENC, namesEncrypted: true, encrypted: true, job: JOB },
      { remoteId: "r2", folder: "docs", namesEncrypted: false, encrypted: true, looked: "probed" as const },
      { remoteId: "nas", folder: "restore", namesEncrypted: false, encrypted: false, job: { ...JOB, transform: "decrypt" as const } },
    ]) {
      const p = prefillOf(src);
      const state = restoreNavigationState(p);
      expect(restorePrefillFromState(state, "UTC")).toEqual(p);
      // Structured clone (what history.state keeps) does not change it.
      expect(restorePrefillFromState(structuredClone(state), "UTC")).toEqual(p);
    }

    // Extra fields in a crafted state never turn mirror on, add a schedule or keep versions.
    const state = restoreNavigationState(prefillOf({ remoteId: "r2", folder: "backup", namesEncrypted: true, encrypted: true, job: JOB }));
    const crafted = {
      restoreDraft: { ...(state["restoreDraft"] as object), mirror: true, kind: "backup", keepVersions: "5", preset: { kind: "hourly", minute: 0 } },
    };
    expect(restorePrefillFromState(crafted, "UTC")?.draft).toMatchObject({ mirror: false, kind: "migrate", keepVersions: "0", preset: { kind: "manual" } });
  });

  it("a state without a well-formed restore draft is ignored", () => {
    const good = restoreNavigationState(prefillOf({ remoteId: "r2", folder: "b", namesEncrypted: false, encrypted: false, job: JOB }))[
      "restoreDraft"
    ] as Record<string, unknown>;
    const bareGood = restoreNavigationState(prefillOf({ remoteId: "r2", folder: "b", namesEncrypted: false, encrypted: false, looked: "unknown" }))[
      "restoreDraft"
    ] as Record<string, unknown>;
    expect(restorePrefillFromState({ restoreDraft: good }, "UTC")).not.toBeNull();
    expect(restorePrefillFromState({ restoreDraft: bareGood }, "UTC")).not.toBeNull();
    for (const bad of [
      null,
      undefined,
      { path: "a" },
      { restoreDraft: null },
      { restoreDraft: [] },
      { restoreDraft: { ...good, transform: "encrypt" } },
      { restoreDraft: { ...good, srcRemoteId: "" } },
      { restoreDraft: { ...good, encryptNames: "yes" } },
      { restoreDraft: { ...good, includeGlob: "x".repeat(1025) } },
      { restoreDraft: { ...good, name: "n".repeat(101) } },
      // The backup job's fields are checked text too.
      { restoreDraft: { ...good, backupJob: { name: 1, srcRemoteId: "laptop", srcPath: "photos" } } },
      { restoreDraft: { ...good, backupJob: { name: "n", srcRemoteId: "", srcPath: "photos" } } },
      { restoreDraft: { ...good, backupJob: { name: "n", srcRemoteId: "laptop", srcPath: "p".repeat(4097) } } },
      { restoreDraft: { ...good, backupJob: "laptop" } },
      // A job's restore is never a guess, and a guess never has a job.
      { restoreDraft: { ...good, guess: "probed" } },
      { restoreDraft: { ...bareGood, guess: null } },
      { restoreDraft: { ...bareGood, guess: "maybe" } },
      // The decrypt-job flag: a boolean, only with a job, a plain copy and no destination remote.
      { restoreDraft: { ...good, decryptJob: "yes" } },
      { restoreDraft: { ...good, decryptJob: undefined } },
      { restoreDraft: { ...bareGood, decryptJob: true } },
      { restoreDraft: { ...good, decryptJob: true } },
      { restoreDraft: { ...good, decryptJob: true, dstRemoteId: "", transform: "decrypt" } },
    ]) {
      expect(restorePrefillFromState(bad, "UTC")).toBeNull();
    }
  });
});

/* ------------------------------------------------------------------ long encrypted names (plan 2026-12-04, Task 5) */

/** The base32 alphabet of docs/FORMAT.md 6.2, repeated: the characters of a stored name. */
const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const storedOf = (chars: number): string => ALPHABET.repeat(Math.ceil(chars / ALPHABET.length)).slice(0, chars);
/** Characters of the stored name of a `bytes`-byte name: SIV (12) + ciphertext + tag (16), unpadded base32. */
const storedChars = (bytes: number): number => Math.ceil(((bytes + 28) * 8) / 5);
/**
 * The split form of a stored name (docs/FORMAT.md 6.6), joined with "/": k = ceil(S / 142) - 1
 * pieces of "0" + 142 characters, then "1" + the rest. What the list API gives as `storedName`.
 */
function groupOf(stored: string): string {
  const k = Math.ceil(stored.length / 142) - 1;
  const segments: string[] = [];
  for (let i = 0; i < k; i++) segments.push(`0${stored.slice(i * 142, (i + 1) * 142)}`);
  segments.push(`1${stored.slice(k * 142)}`);
  return segments.join("/");
}

/** The jobs API's refusal of a piece as a decrypt job's source folder (src/api/jobs.ts), as text. */
const jobsApi =
  Object.values(import.meta.glob("../../src/api/jobs.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>)[0] ?? "";
const PIECE_SOURCE_FOLDER = /PIECE_SOURCE_FOLDER =\s*"([^"]+)"/.exec(jobsApi)?.[1] ?? "";

describe("long encrypted names", () => {
  // A 255-byte name on a 255 storage: S = 453, three pieces and a last piece.
  const GROUP = groupOf(storedOf(storedChars(255)));
  const [P0, P1, P2, LAST] = GROUP.split("/") as [string, string, string, string];

  it("the test's groups have the format's lengths (FORMAT.md 6.6: S + 2k + 1 characters joined)", () => {
    expect(storedChars(255)).toBe(453);
    expect(GROUP.split("/").map((s) => s.length)).toEqual([143, 143, 143, 28]);
    expect(storedChars(602)).toBe(1008);
    expect(storedChars(603)).toBe(1010);
    expect(groupOf(storedOf(1008)).length).toBe(1023);
    expect(groupOf(storedOf(1010)).length).toBe(1025);
  });

  it("one file: the include glob is the whole group, the source folder the entry's path less '/' + its stored name", () => {
    // Listed from an ordinary folder: the source folder is the folder listed.
    const fromFolder = { path: `backup/${ENC}/${GROUP}`, storedName: GROUP };
    expect(fileRestoreBase(fromFolder, `backup/${ENC}`)).toEqual({ folder: `backup/${ENC}`, fileStoredName: GROUP });
    const d = draftOf({ remoteId: "r2", ...fileRestoreBase(fromFolder, `backup/${ENC}`), namesEncrypted: true, encrypted: true, job: JOB });
    expect(d).toMatchObject({ srcPath: `backup/${ENC}`, includeGlob: GROUP, transform: "decrypt", encryptNames: true });
    expect(jobRequest(d).includeGlob).toBe(GROUP);
    expect(validateJobDraft(d)).toEqual({});

    // Listed from inside a piece folder (and from a deeper one): the folder above the group,
    // never the piece folder listed (which the jobs API refuses as a decrypt job's source).
    for (const listed of [`backup/${ENC}/${P0}`, `backup/${ENC}/${P0}/${P1}/${P2}`]) {
      const fromPiece = { path: `backup/${ENC}/${P0}/${P1}/${P2}/${LAST}`, storedName: GROUP };
      expect(fileRestoreBase(fromPiece, listed)).toEqual({ folder: `backup/${ENC}`, fileStoredName: GROUP });
      const p = draftOf({ remoteId: "r2", ...fileRestoreBase(fromPiece, listed), namesEncrypted: true, encrypted: true, job: JOB });
      expect(p).toMatchObject({ srcPath: `backup/${ENC}`, includeGlob: GROUP });
    }

    // At a remote's root, the source folder is the root.
    expect(fileRestoreBase({ path: GROUP, storedName: GROUP }, P0)).toEqual({ folder: "", fileStoredName: GROUP });
    // An ordinary name: the folder listed, as for any file.
    expect(fileRestoreBase({ path: "docs/report.pdf", storedName: "report.pdf" }, "docs")).toEqual({ folder: "docs", fileStoredName: "report.pdf" });
    expect(fileRestoreBase({ path: "report.pdf", storedName: "report.pdf" }, "")).toEqual({ folder: "", fileStoredName: "report.pdf" });
  });

  it("the glob bound on real groups: a 602-byte name's group (1,023 characters) is a glob, a 603-byte name's (1,025) is not", () => {
    const g602 = groupOf(storedOf(storedChars(602)));
    const g603 = groupOf(storedOf(storedChars(603)));
    expect(globForExactName(g602)).toBe(g602);
    const ok = draftOf({ remoteId: "r2", folder: "backup", fileStoredName: g602, namesEncrypted: true, encrypted: true, job: JOB });
    expect(ok.includeGlob).toBe(g602);
    // The editor accepts it through history.state as well.
    const context = restoreContextOf({ remoteId: "r2", folder: "backup", namesEncrypted: true, encrypted: true, job: JOB });
    expect(restorePrefillFromState(restoreNavigationState({ draft: ok, context }), TZ)?.draft.includeGlob).toBe(g602);

    expect(globForExactName(g603)).toBeNull();
    expect(restoreDraft({ remoteId: "r2", folder: "backup", fileStoredName: g603, namesEncrypted: true, encrypted: true, job: JOB }, NOW, TZ)).toEqual({
      blocked: INEXPRESSIBLE_NAME,
    });
    // No group has exactly 1,024 characters: this one is synthetic, to pin the bound itself.
    const synthetic1024 = `${g602}a`;
    expect(synthetic1024.length).toBe(1024);
    expect(globForExactName(synthetic1024)).toBe(synthetic1024);
  });

  it("a folder restore whose source folder ends in a piece: both call sites make a draft the jobs API refuses, and the editor shows its text under the source folder", () => {
    expect(PIECE_SOURCE_FOLDER).toMatch(/^srcPath: this folder is one piece of a long encrypted name/);
    // "Restore this folder…" while a piece folder is browsed (restoreCurrent, folder: current), and
    // "Restore…" on a piece folder listed as stored (restoreEntry, folder: e.path): the same draft.
    for (const folder of [`backup/${ENC}/${P0}`, `backup/${ENC}/${P0}/${P1}`]) {
      for (const src of [
        restoreSourceFor({ remoteId: "r2", folder, namesEncrypted: true }, JOB, null),
        restoreSourceFor({ remoteId: "r2", folder, namesEncrypted: true }, null, { encrypted: true }),
      ]) {
        const d = draftOf(src);
        // What the API refuses (Ruling 20): decrypt, encrypted names, the last segment a piece.
        expect(d).toMatchObject({ srcPath: folder, transform: "decrypt", encryptNames: true });
        // The client lets it through (once a destination remote is chosen): the API decides.
        expect(validateJobDraft({ ...d, dstRemoteId: d.dstRemoteId === "" ? "nas" : d.dstRemoteId })).toEqual({});
      }
    }
    // The editor (JobEditor's save) shows a refused draft's text under the field it names.
    expect(fieldOfJobError("invalid_path", PIECE_SOURCE_FOLDER)).toBe("srcPath");
    expect(messageForField(PIECE_SOURCE_FOLDER)).toBe(
      "This folder is one piece of a long encrypted name (a folder named 0…). Choose the folder above it, or the folder named 1… at the end of the name",
    );
    // A folder restore of a long-name folder takes its full stored path (ending in the whole group).
    expect(draftOf(restoreSourceFor({ remoteId: "r2", folder: `backup/${GROUP}`, namesEncrypted: true }, JOB, null)).srcPath).toBe(`backup/${GROUP}`);
  });
});
