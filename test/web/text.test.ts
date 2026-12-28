import { describe, expect, it } from "vitest";
import { KEEP_RUNS } from "../../shared/history-limits.js";
import { FINDING_TEXT, NOT_VERIFIED_CODES } from "../../shared/verify-findings.js";
import type { Identity } from "../../web/src/api.js";
import {
  accessCardUserLine,
  accessRow,
  accessStepTitle,
  cancelNote,
  decryptedRoot,
  DELETIONS_NOTE,
  devBypassLine,
  EXPORT_NOTES_HEADING,
  deletionsHeading,
  deletionText,
  FINDING_GENERIC_DAMAGED,
  FINDING_GENERIC_NOT_VERIFIED,
  findingKind,
  findingText,
  ITEMS_TRIMMED_NOTE,
  itemNames,
  oneUserLine,
  PARTLY_SENT_RESTARTS,
  RUN_CANCELLED_NOTE,
  RUN_GONE_REASON,
  RUN_STOP_QUESTION,
  RUN_STOPPING_NOTE,
  sentence,
  signedInLine,
  TRANSFER_FIGURES,
  UNKNOWN_TYPE_NOTE,
  VERIFY_CANCELLED_NOTE,
  VERIFY_EXPLAINER,
  VERIFY_REPAIR_NOTE,
  VERIFY_STOPPING_NOTE,
} from "../../web/src/text.js";

// Sources as text (Vite inlines them at test time): the web tests cannot load Worker modules.
const raw = (glob: Record<string, unknown>): Record<string, string> => glob as Record<string, string>;
const one = (glob: Record<string, unknown>): string => {
  const [source] = Object.values(raw(glob));
  if (source === undefined) throw new Error("source not found");
  return source;
};
const engineVerify = one(import.meta.glob("../../src/engine/verify.ts", { query: "?raw", import: "default", eager: true }));
const dbVerify = one(import.meta.glob("../../src/db/verify.ts", { query: "?raw", import: "default", eager: true }));
const webSources = raw(import.meta.glob("../../web/src/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }));

/**
 * The bracketed lists (array literals, `new Set([…])`) in `source` that name two or more
 * not-verified codes as quoted strings: a copy of NOT_VERIFIED_CODES under any name.
 */
function listsOfNotVerifiedCodes(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(/\[[^[\]]*\]/g)) {
    const list = match[0] ?? "";
    const named = NOT_VERIFIED_CODES.filter((code) => list.includes(`"${code}"`) || list.includes(`'${code}'`) || list.includes(`\`${code}\``));
    if (named.length >= 2) found.push(list);
  }
  return found;
}

const NOT_SET =
  "ALLOWED_EMAILS is not set or not valid: the deployed app shows “Setup required” to everyone until it holds exactly one address.";
const ONE_USER_YOU =
  "This app has one user: you. Only the address in ALLOWED_EMAILS gets in, and everything here (remotes, jobs, backups) belongs to this deployment, not to a person.";
const ONE_USER_DEV = "This app has one user: only the address in ALLOWED_EMAILS gets into the deployed app.";

describe("oneUserLine", () => {
  it("says the app has one user, or that ALLOWED_EMAILS is not set or not valid", () => {
    expect(oneUserLine(true, true)).toBe(ONE_USER_YOU);
    expect(oneUserLine(true, false)).toBe(ONE_USER_DEV);
    expect(oneUserLine(false, true)).toBe(NOT_SET);
    expect(oneUserLine(false, false)).toBe(NOT_SET);
  });

  it("never holds an address", () => {
    for (const set of [true, false]) {
      for (const throughAccess of [true, false]) expect(oneUserLine(set, throughAccess)).not.toContain("@");
    }
  });
});

describe("accessCardUserLine (Settings → Access)", () => {
  it("through Access: the 'you' line", () => {
    expect(accessCardUserLine("access", true)).toBe(ONE_USER_YOU);
    expect(accessCardUserLine("access", false)).toBe(NOT_SET);
  });

  it("in the dev bypass: the deployed-app line, whatever the local ALLOWED_EMAILS says", () => {
    expect(accessCardUserLine("dev", true)).toBe(ONE_USER_DEV);
    expect(accessCardUserLine("dev", false)).toBe(ONE_USER_DEV);
  });

  it("no identity: no line", () => {
    expect(accessCardUserLine(null, true)).toBeNull();
    expect(accessCardUserLine(null, false)).toBeNull();
  });

  it("never claims the deployed variable is missing when the visitor came through the dev bypass", () => {
    for (const set of [true, false]) {
      expect(accessCardUserLine("dev", set)).not.toBe(NOT_SET);
      expect(accessCardUserLine("dev", set) ?? "").not.toContain("not set");
    }
  });

  it("the Settings page takes its line from accessCardUserLine, not from oneUserLine directly", () => {
    const source = webSources["../../web/src/pages/Settings.tsx"] ?? "";
    expect(source).toContain("accessCardUserLine(");
    expect(source).not.toContain("oneUserLine(");
    expect(source).not.toContain("Zero Trust dashboard, not here");
    // The handover phrase, the same as the "Not allowed" page and docs/deploy.md ("One user").
    expect(source).toContain("in the Worker's Variables and Secrets");
  });
});

describe("the Access texts of the Setup checklist and Settings → Access", () => {
  const token: Identity = { mode: "access", email: "you@example.com", teamDomain: "myteam.cloudflareaccess.com" };
  const platform: Identity = { mode: "access", email: "you@example.com", teamDomain: null };
  const dev: Identity = { mode: "dev" };
  const plain = (identity: Identity | null) => signedInLine(identity).map((part) => part.text).join("");

  it("accessStepTitle: protected when the visitor came through Access, with or without a team domain", () => {
    expect(accessStepTitle(token)).toBe("Protected by Cloudflare Access");
    expect(accessStepTitle(platform)).toBe("Protected by Cloudflare Access");
    expect(accessStepTitle(dev)).toBe("Cloudflare Access is not checked here");
    expect(accessStepTitle(null)).toBe("Cloudflare Access");
  });

  it("signedInLine: through the team domain, or through Cloudflare Access; only the values are marked up", () => {
    expect(plain(token)).toBe("Signed in as you@example.com through myteam.cloudflareaccess.com");
    expect(plain(platform)).toBe("Signed in as you@example.com through Cloudflare Access");
    expect(signedInLine(token).filter((part) => part.as !== undefined)).toEqual([
      { text: "you@example.com", as: "strong" },
      { text: "myteam.cloudflareaccess.com", as: "code" },
    ]);
    expect(signedInLine(platform).filter((part) => part.as !== undefined)).toEqual([{ text: "you@example.com", as: "strong" }]);
    expect(plain(dev)).toBe("Development mode — signed in through the local bypass, not Cloudflare Access.");
    expect(signedInLine(null)).toEqual([]);
  });

  it("devBypassLine: only in the dev bypass", () => {
    expect(devBypassLine(dev)).toBe(
      "You are in through the local development bypass. Before you deploy, turn on Cloudflare Access for the Worker and set ALLOWED_EMAILS, or the deployed app refuses every request.",
    );
    for (const identity of [token, platform, null]) expect(devBypassLine(identity)).toBeNull();
  });

  it("accessRow: the domain, Set, or Not set (not needed)", () => {
    const none = "Not set (not needed)";
    expect(accessRow(token, true)).toEqual({ teamDomain: { text: "myteam.cloudflareaccess.com", as: "code" }, audience: "Set ✓" });
    expect(accessRow(platform, false)).toEqual({ teamDomain: { text: none }, audience: none });
    expect(accessRow(dev, true)).toEqual({ teamDomain: { text: "Set" }, audience: "Set ✓" });
    expect(accessRow(dev, false)).toEqual({ teamDomain: { text: none }, audience: none });
    expect(accessRow(null, true)).toEqual({ teamDomain: { text: "Set" }, audience: "Set ✓" });
    expect(accessRow(null, false)).toEqual({ teamDomain: { text: none }, audience: none });
  });

  it("the pages take these texts from text.ts, and no page asks for the two variables", () => {
    const setup = webSources["../../web/src/pages/Setup.tsx"] ?? "";
    const settings = webSources["../../web/src/pages/Settings.tsx"] ?? "";
    for (const name of ["accessStepTitle(", "signedInLine(", "devBypassLine("]) expect(setup).toContain(name);
    expect(settings).toContain("accessRow(");
    for (const source of [setup, settings]) expect(source).not.toMatch(/ACCESS_TEAM_DOMAIN|ACCESS_AUD/);
    expect(settings.replace(/<\/?code>/g, "").replace(/\s+/g, " ")).toContain(
      "To hand the app to another address, change ALLOWED_EMAILS in the Worker's Variables and Secrets, and make sure the Access policy lets the new address sign in; the new address gets everything that is here.",
    );
  });
});

describe("sentence", () => {
  it("sentence capitalises a fragment and leaves an empty string alone", () => {
    expect(sentence("source folder not found")).toBe("Source folder not found");
    expect(sentence("")).toBe("");
    expect(sentence("Already capitalised")).toBe("Already capitalised");
    // Only the first letter: the rest keeps its case.
    expect(sentence("a.TXT and A.txt")).toBe("A.TXT and A.txt");
  });
});

describe("verify findings", () => {
  it("the Worker and the web read the finding sentences and the not-verified codes from one shared list: no second copy", () => {
    expect(engineVerify).toContain('import { FINDING_TEXT, type FindingCode } from "../../shared/verify-findings.js";');
    expect(dbVerify).toContain('import { NOT_VERIFIED_CODES } from "../../shared/verify-findings.js";');
    expect(webSources["../../web/src/text.ts"]).toContain('import { FINDING_TEXT, NOT_VERIFIED_CODES } from "../../shared/verify-findings.js";');
    expect(Object.keys(webSources).length).toBeGreaterThan(10);
    // No sentence is written out again anywhere it could drift from the shared one.
    const sources: [string, string][] = [["src/engine/verify.ts", engineVerify], ["src/db/verify.ts", dbVerify], ...Object.entries(webSources)];
    for (const text of Object.values(FINDING_TEXT)) {
      for (const [name, source] of sources) expect(source.includes(`"${text}"`), `${name}: ${text}`).toBe(false);
    }
    // No second list of the not-verified codes, whatever it is called.
    for (const [name, source] of sources) expect(listsOfNotVerifiedCodes(source), name).toEqual([]);
  });

  it("the copy detector finds a list of not-verified codes under any name, and nothing else", () => {
    expect(listsOfNotVerifiedCodes('const skipCodes = ["unreadable", "too_large"];')).toHaveLength(1);
    expect(listsOfNotVerifiedCodes("const s = new Set(['changed',\n  'duplicate']);")).toHaveLength(1);
    expect(listsOfNotVerifiedCodes('const x: FindingCode[] = ["too_large", "changed", "unreadable", "duplicate"];')).toHaveLength(1);
    // One code alone, a type, a switch or an index is not a list of them.
    expect(listsOfNotVerifiedCodes('if (code === "too_large") return x["changed"];')).toEqual([]);
    expect(listsOfNotVerifiedCodes('type R = "too_large" | "changed"; const a: string[] = [];')).toEqual([]);
  });

  it("each not-verified code's sentence says not verified", () => {
    expect([...NOT_VERIFIED_CODES].sort()).toEqual(["changed", "duplicate", "too_large", "unreadable"]);
    for (const code of NOT_VERIFIED_CODES) expect(FINDING_TEXT[code], code).toMatch(/^not verified:/);
  });

  it("findingText shows a known sentence capitalised; an unknown or missing text gets a generic text by kind", () => {
    expect(findingText({ status: "failed", error: FINDING_TEXT.corrupt })).toBe("Damaged: its content failed the check");
    expect(findingText({ status: "skipped", error: FINDING_TEXT.unreadable })).toBe("Not verified: the file could not be read");
    // A text that is not one of the fixed sentences is never shown as it came.
    expect(findingText({ status: "failed", error: "<b>s3://bucket/secret.txt</b> exploded" })).toBe(FINDING_GENERIC_DAMAGED);
    expect(findingText({ status: "skipped", error: "something new" })).toBe(FINDING_GENERIC_NOT_VERIFIED);
    expect(findingText({ status: "failed", error: null })).toBe(FINDING_GENERIC_DAMAGED);
    expect(findingText({ status: "skipped", error: null })).toBe(FINDING_GENERIC_NOT_VERIFIED);
  });

  it("a not-verified finding is never presented as damage", () => {
    for (const code of NOT_VERIFIED_CODES) {
      const text = FINDING_TEXT[code];
      expect(findingKind({ status: "skipped", error: text }), code).toBe("not_verified");
      // Even filed under the wrong status, its own sentence keeps it out of the damage list.
      expect(findingKind({ status: "failed", error: text }), code).toBe("not_verified");
      expect(findingText({ status: "skipped", error: text }), code).not.toMatch(/damaged/i);
    }
    for (const [code, text] of Object.entries(FINDING_TEXT)) {
      if ((NOT_VERIFIED_CODES as readonly string[]).includes(code)) continue;
      expect(findingKind({ status: "failed", error: text }), code).toBe("damaged");
    }
    // Only a failed item is damage; any other status is not.
    expect(findingKind({ status: "skipped", error: null })).toBe("not_verified");
    expect(findingKind({ status: "done", error: null })).toBe("not_verified");
    expect(FINDING_GENERIC_NOT_VERIFIED).not.toMatch(/damage|problem/i);
  });

  it("the explainer under the report says what verified means, in both depths, and where uncopied files are listed", () => {
    expect(VERIFY_EXPLAINER).toBe(
      "Verified means every byte of an encrypted copy was authenticated (full) or its header and size were checked (quick). " +
        "A copy stored unencrypted is checked for presence, size and, in full mode, readability only. " +
        "Verify checks what this job has copied: files a run could not copy (failed items, documents the provider could not export) are listed on that run.",
    );
  });

  it("VERIFY_REPAIR_NOTE says the next run copies again from the source, names what it does not replace, and names no path", () => {
    expect(VERIFY_REPAIR_NOTE).toBe(
      "The next run of this job copies again, from the source, each current copy listed here as missing or damaged. " +
        "It does not replace a folder that is in a file's place, an item that is not a stored copy, or a previous version: clear those at the storage. " +
        "Then run Verify again: Needs attention clears when a verify finds no damaged copy.",
    );
    expect(VERIFY_REPAIR_NOTE).toMatch(/next run of this job copies again, from the source,/);
    for (const kept of ["a folder", "an item that is not a stored copy", "a previous version"]) expect(VERIFY_REPAIR_NOTE, kept).toContain(kept);
    expect(VERIFY_REPAIR_NOTE).toMatch(/run Verify again/);
    // A fixed sentence: no path, slash, URL or placeholder.
    expect(VERIFY_REPAIR_NOTE).not.toMatch(/[/\\]|\$\{|<|>|:\/\//);
  });
});

describe("deletions", () => {
  it("deletionText: Deleted for a done item, the item's fixed text otherwise, capitalised", () => {
    expect(deletionText({ status: "done", error: null })).toBe("Deleted");
    expect(deletionText({ status: "skipped", error: "not deleted: mirror deletions were skipped for this run" })).toBe(
      "Not deleted: mirror deletions were skipped for this run",
    );
    expect(deletionText({ status: "failed", error: "not deleted: transient error persisted" })).toBe("Not deleted: transient error persisted");
    expect(deletionText({ status: "skipped", error: null })).toBe("Not deleted");
    expect(deletionText({ status: "failed", error: null })).toBe("Not deleted: the deletion failed");
  });

  // Gate A (Dropbox plan, FINDING 1): "Deletions … Deleted (3)" was read as source files deleted.
  it("deletionsHeading names the destination remote, and says it is the destination; without a name, the destination", () => {
    expect(deletionsHeading("My Dropbox")).toBe("Deletions at My Dropbox (the destination)");
    expect(deletionsHeading(null)).toBe("Deletions at the destination");
    expect(deletionsHeading("")).toBe("Deletions at the destination");
  });

  it("DELETIONS_NOTE, verbatim: the source is never changed", () => {
    expect(DELETIONS_NOTE).toBe(
      "Mirror deletions remove copies at the destination whose source file is gone. They never change the source. A skipped deletion left the copy in place; the reason is given for each file.",
    );
  });

  it("the Run page's Deletions card uses the heading with the job's destination remote and the note", () => {
    const run = webSources["../../web/src/pages/Run.tsx"] ?? "";
    expect(run).toContain("{deletionsHeading(");
    expect(run).toContain("{DELETIONS_NOTE}");
    expect(run).toContain("job !== null && job.updatedAt <= run.createdAt ? job.dstRemoteId : undefined");
  });
});

// Gate A (Dropbox plan, FINDINGS 2 and 5): the copied count was missing, and "Files 10 / 10" with
// 4 failed read as all done. The files figure counts processed files; Copied, Skipped and Failed
// beside it say what became of them.
describe("a copy run's figures", () => {
  it("the labels, verbatim", () => {
    expect(TRANSFER_FIGURES).toEqual({ files: "Files processed", copied: "Copied", skipped: "Skipped (unchanged)", failed: "Failed" });
  });

  it("the Run page shows them in that order, Copied from filesDone, before Data and Speed", () => {
    const run = webSources["../../web/src/pages/Run.tsx"] ?? "";
    const at = (s: string) => {
      const i = run.indexOf(s);
      expect(i, s).toBeGreaterThan(-1);
      return i;
    };
    const files = at("<dt>{TRANSFER_FIGURES.files}</dt>");
    const copied = at("<dt>{TRANSFER_FIGURES.copied}</dt>");
    const skipped = at("<dt>{TRANSFER_FIGURES.skipped}</dt>");
    const failed = at("<dt>{TRANSFER_FIGURES.failed}</dt>");
    expect(files).toBeLessThan(copied);
    expect(copied).toBeLessThan(skipped);
    expect(skipped).toBeLessThan(failed);
    expect(failed).toBeLessThan(at("<dt>Data</dt>"));
    expect(run.slice(copied, skipped)).toContain("formatCount(run.filesDone)");
  });
});

// Gate B (Dropbox plan, FINDING 7): a cancelled run showed Data 0 for a big file it had partly
// sent, and the page said only that copied files stay. A partly sent file starts again.
describe("a copy run's cancel texts", () => {
  it("verbatim: copied files stay, and a partly sent file starts again in the next run", () => {
    expect(PARTLY_SENT_RESTARTS).toBe("A file that was only partly sent is not counted and starts again from the beginning in the next run.");
    expect(RUN_CANCELLED_NOTE).toBe(
      "The run was cancelled. Files already copied stay at the destination; the next run carries on from there. A file that was only partly sent is not counted and starts again from the beginning in the next run.",
    );
    expect(RUN_STOP_QUESTION).toBe(
      "Stop this run? Files already copied stay at the destination; the next run carries on from there. A file that was only partly sent is not counted and starts again from the beginning in the next run.",
    );
  });

  it("the Run page uses them for a copy run (not a verify) and holds no older copy of the texts", () => {
    const run = webSources["../../web/src/pages/Run.tsx"] ?? "";
    expect(cancelNote({ kind: "transfer", status: "cancelled" }, false, "Cancelled", false)).toBe(RUN_CANCELLED_NOTE);
    expect(run).toContain("cancelNote(");
    expect(run).toContain(": RUN_STOP_QUESTION;");
    expect(run).not.toContain("the next run carries on from there");
  });
});

// Gate B (Dropbox plan, FINDING 9): the cancelled note showed only in the tab that sent the
// cancel, so anyone who opened or reloaded the run's page later never read that a partly sent
// file starts again. Every cancelled run's page shows it now.
describe("cancelNote", () => {
  const transfer = (status: "cancelling" | "cancelled" | "succeeded" | "failed" | "transferring") => ({ kind: "transfer" as const, status });
  const verify = (status: "cancelling" | "cancelled" | "succeeded" | "transferring") => ({ kind: "verify" as const, status });

  it("a cancelled run shows its note whether or not the cancel was sent from this page (a reload, another tab, a link)", () => {
    for (const requested of [true, false]) {
      expect(cancelNote(transfer("cancelled"), requested, "Cancelled", false), String(requested)).toBe(RUN_CANCELLED_NOTE);
      expect(cancelNote(verify("cancelled"), requested, "Cancelled", false), String(requested)).toBe(VERIFY_CANCELLED_NOTE);
    }
    expect(VERIFY_CANCELLED_NOTE).toBe(
      "The verify was cancelled. Nothing at the destination was changed; the problems found so far stay listed.",
    );
  });

  it("a cancelling run says it is stopping, from any page", () => {
    for (const requested of [true, false]) {
      expect(cancelNote(transfer("cancelling"), requested, "Cancelling", true)).toBe(RUN_STOPPING_NOTE);
      expect(cancelNote(verify("cancelling"), requested, "Cancelling", true)).toBe(VERIFY_STOPPING_NOTE);
    }
    expect(RUN_STOPPING_NOTE).toBe("Stopping — the run ends after the files in progress.");
    expect(VERIFY_STOPPING_NOTE).toBe("Stopping — the verify ends after the objects being checked.");
  });

  it("'ended before the cancel took effect' only right after a cancel sent from this page", () => {
    expect(cancelNote(transfer("succeeded"), true, "Succeeded", false)).toBe("The run ended before the cancel took effect (succeeded).");
    expect(cancelNote(transfer("failed"), true, "Failed", false)).toBe("The run ended before the cancel took effect (failed).");
    expect(cancelNote(verify("succeeded"), true, "Verified", false)).toBe("The run ended before the cancel took effect (verified).");
    expect(cancelNote(transfer("succeeded"), false, "Succeeded", false)).toBeNull();
    expect(cancelNote(transfer("failed"), false, "Failed", false)).toBeNull();
  });

  it("a run still going, never cancelled, has no note", () => {
    expect(cancelNote(transfer("transferring"), false, "Transferring", true)).toBeNull();
    expect(cancelNote(verify("transferring"), false, "Checking", true)).toBeNull();
    // A cancel just accepted while the page has not seen `cancelling` yet: no early "ended" text.
    expect(cancelNote(transfer("transferring"), true, "Transferring", true)).toBeNull();
  });

  it("the Run page passes whether the cancel was sent from it, and holds none of the texts itself", () => {
    const run = webSources["../../web/src/pages/Run.tsx"] ?? "";
    expect(run).toMatch(/cancelNote\(run, requested, status\.label, status\.active\)/);
    for (const text of ["The verify was cancelled", "Stopping —", "ended before the cancel took effect"]) {
      expect(run, text).not.toContain(text);
    }
  });
});

describe("run history (history trim, 2026-11-28)", () => {
  it("ITEMS_TRIMMED_NOTE, verbatim (reworded by plan 2026-12-02 \"fewer D1 writes\", Q4a)", () => {
    expect(ITEMS_TRIMMED_NOTE).toBe(
      "This is an older run, so its file list is shortened: files the run did not reach are not listed for older runs. Unchanged files are counted, never listed. The figures above still count every file.",
    );
  });

  it("RUN_GONE_REASON, verbatim, with the number of runs the Worker keeps", () => {
    expect(RUN_GONE_REASON).toBe(
      `it may have been deleted with its job, or removed from the history (each job keeps its ${KEEP_RUNS} most recent copy runs and its ${KEEP_RUNS} most recent verify runs)`,
    );
  });
});

describe("the web/src glob", () => {
  // The guards above are negative (no copy anywhere): they would pass on an empty glob, or on one
  // that skipped a folder. test/node/repo-guards.test.ts pins the subfolders of web/src.
  it("(positive control) the web/src glob holds components/ and pages/ files, all with text", () => {
    const names = Object.keys(webSources);
    for (const must of ["../../web/src/components/FolderPicker.tsx", "../../web/src/components/ui.tsx", "../../web/src/pages/Jobs.tsx"]) {
      expect(names, must).toContain(must);
    }
    for (const [name, source] of Object.entries(webSources)) {
      expect(typeof source, name).toBe("string");
      expect(source.length, name).toBeGreaterThan(0);
    }
    expect(webSources["../../web/src/components/FolderPicker.tsx"]).toContain("export");
  });
});

// Gate B (Dropbox plan, FINDING 12): a decrypt (restore) run of a backup with encrypted names
// listed a failed file under its encrypted stored name ("hihkhz7ll4…") instead of the name it was
// being restored under ("googlechrome.dmg"). The plan records that name as the item's
// destination path; the run page shows it, and the stored name on a second, muted line.
describe("a failed item's names (FINDING 12)", () => {
  const ENC_DIR = "mfrggzdfmztwq2lknnwg23tpobyxe43uov3ho6dzpiydcmrtgq2tmnzyhe";
  const ENC_FILE = "hihkhz7ll4mfrggzdfmztwq2lknnwg23tpobyxe43u";
  const job = { transform: "decrypt" as const, encryptNames: true, updatedAt: 1000, dstPath: "sr-restored" };
  const run = { createdAt: 2000 };

  it("decryptedRoot: the job's destination folder for a run of a decrypt job with encrypted names that was not edited since; else null", () => {
    expect(decryptedRoot(run, job)).toBe("sr-restored");
    expect(decryptedRoot(run, { ...job, dstPath: "" })).toBe("");
    // Edited after the run began: the run's settings are not known.
    expect(decryptedRoot(run, { ...job, updatedAt: 2001 })).toBeNull();
    expect(decryptedRoot(run, { ...job, updatedAt: 2000 })).toBe("sr-restored");
    expect(decryptedRoot(run, { ...job, encryptNames: false })).toBeNull();
    expect(decryptedRoot(run, { ...job, transform: "encrypt" })).toBeNull();
    expect(decryptedRoot(run, { ...job, transform: "plain" })).toBeNull();
    expect(decryptedRoot(run, null)).toBeNull();
  });

  it("itemNames: the destination name first and the stored name second, for a decrypted run", () => {
    expect(itemNames({ path: ENC_FILE, dstPath: "sr-restored/googlechrome.dmg" }, "sr-restored")).toEqual({
      name: "googlechrome.dmg",
      stored: ENC_FILE,
    });
    expect(itemNames({ path: `${ENC_DIR}/${ENC_FILE}`, dstPath: "sr-restored/apps/googlechrome.dmg" }, "sr-restored")).toEqual({
      name: "apps/googlechrome.dmg",
      stored: `${ENC_DIR}/${ENC_FILE}`,
    });
    // The destination is the remote's root.
    expect(itemNames({ path: ENC_FILE, dstPath: "googlechrome.dmg" }, "")).toEqual({ name: "googlechrome.dmg", stored: ENC_FILE });
  });

  it("itemNames: the stored name alone without a decrypted run, without a destination path (failed before its name was decrypted), or when the path is not under the folder", () => {
    expect(itemNames({ path: ENC_FILE, dstPath: "sr-restored/googlechrome.dmg" }, null)).toEqual({ name: ENC_FILE, stored: null });
    expect(itemNames({ path: ENC_FILE, dstPath: null }, "sr-restored")).toEqual({ name: ENC_FILE, stored: null });
    expect(itemNames({ path: ENC_FILE, dstPath: "elsewhere/googlechrome.dmg" }, "sr-restored")).toEqual({ name: ENC_FILE, stored: null });
    expect(itemNames({ path: ENC_FILE, dstPath: "sr-restored-old/googlechrome.dmg" }, "sr-restored")).toEqual({ name: ENC_FILE, stored: null });
    expect(itemNames({ path: ENC_FILE, dstPath: "sr-restored" }, "sr-restored")).toEqual({ name: ENC_FILE, stored: null });
    // The same name on both sides: one line.
    expect(itemNames({ path: "a.txt", dstPath: "sr-restored/a.txt" }, "sr-restored")).toEqual({ name: "a.txt", stored: null });
  });

  it("the Run page's failed list uses them, the stored name on its own muted line", () => {
    const run = webSources["../../web/src/pages/Run.tsx"] ?? "";
    expect(run).toContain("const root = decryptedRoot(run, job);");
    expect(run).toContain("const names = itemNames(item, root);");
    expect(run).toMatch(/\{visibleName\(names\.name\)\}/);
    expect(run).toMatch(/names\.stored !== null && <span className="failed-stored">Stored as \{visibleName\(names\.stored\)\}<\/span>/);
  });

  // Review of 2a61807, M4: a mirror deletion row's path is the index entry's source (stored)
  // path, and its destination path the restored name, so the Deletions list does the same.
  it("a deletion row (its destination path from the index) gets the same two names", () => {
    expect(itemNames({ path: ENC_FILE, dstPath: "sr-restored/old-report.pdf" }, "sr-restored")).toEqual({
      name: "old-report.pdf",
      stored: ENC_FILE,
    });
    // A plain job's delete row: one name.
    expect(itemNames({ path: "a.txt", dstPath: "backup/a.txt" }, null)).toEqual({ name: "a.txt", stored: null });
  });

  it("the Run page's Deletions list uses them too (ItemTabs' root), the other lists do not", () => {
    const run = webSources["../../web/src/pages/Run.tsx"] ?? "";
    expect(run).toContain("const names = itemNames(item, props.root ?? null);");
    expect(run).toMatch(/names\.stored !== null && <span className="failed-stored">Stored as \{visibleName\(names\.stored\)\}<\/span>\}\s*\{detail !== null/);
    expect(run.match(/root=\{decryptedRoot\(run, job\)\}/g)?.length).toBe(1);
    expect(run).toMatch(/label="deletions"[\s\S]{0,800}root=\{decryptedRoot\(run, job\)\}/);
  });
});

describe("owner-approved texts (2026-12-18)", () => {
  it("the Remotes page's note on a remote of an unknown type, and the heading of a settings export's notes, verbatim", () => {
    expect(UNKNOWN_TYPE_NOTE).toBe(
      "This app does not know this remote's type, so it cannot read, test or use the remote. Its saved settings are kept as they are. Deploy a release that includes this type to use it, or delete it here.",
    );
    expect(EXPORT_NOTES_HEADING).toBe("The settings file was saved with these notes:");
  });
});
