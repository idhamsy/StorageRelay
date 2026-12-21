// src/notify/texts.ts (plan Tasks 4, 6, 8 and 8b): the run email's subject and text, the expiry
// reminder and "Reconnect needed" (Task 6), the skipped-runs email (Task 8), the email for a
// scheduled run not started on a remote that needs a reconnect (Task 8b), `cleanName` (a name can
// never add a header or a line), and `utc`.
import { describe, expect, it } from "vitest";
import {
  cleanName,
  footer,
  type RunFacts,
  renderExpiry,
  renderReconnect,
  renderReconnectSkip,
  renderRun,
  renderSkipped,
  refusedSide,
  runReason,
  utc,
} from "../../../src/notify/texts.js";
import { LINK_LOOP, NAMES_NOT_ENCRYPTED, NONE_ENCRYPTED_BY_THIS_KEY, PCLOUD_FOLDER_TOO_LARGE } from "../../../shared/item-messages.js";
import {
  HOST_KEY_CHANGED,
  SOURCE_FOLDER_NOT_FOUND,
  START_FAILED,
  STOPPED_UNEXPECTEDLY,
  VERIFY_ACCESS_REFUSED,
  VERIFY_KEPT_FAILING,
  VERIFY_NOTHING_READ,
} from "../../../shared/run-errors.js";

const ORIGIN = "https://app.example.com";
const REPEAT = "More failures of this job are emailed at most once in 24 hours, until a run succeeds.";

const facts = (extra: Partial<RunFacts> = {}): RunFacts => ({
  jobName: "Photos",
  kind: "transfer",
  status: "failed",
  filesDone: 1204,
  filesSkipped: 88,
  filesFailed: 3,
  startedAt: Date.UTC(2026, 10, 24, 2, 0),
  endedAt: Date.UTC(2026, 10, 24, 2, 41),
  runId: "run-1",
  ...extra,
});

describe("renderRun: subjects", () => {
  const rows: [Partial<RunFacts>, string][] = [
    [{ kind: "transfer", status: "failed" }, 'StorageRelay: "Photos" failed'],
    [{ kind: "transfer", status: "succeeded_with_errors" }, 'StorageRelay: "Photos" finished with 3 failed files'],
    [{ kind: "transfer", status: "succeeded_with_errors", filesFailed: 1 }, 'StorageRelay: "Photos" finished with 1 failed file'],
    [{ kind: "transfer", status: "succeeded" }, 'StorageRelay: "Photos" finished'],
    [{ kind: "verify", status: "failed" }, 'StorageRelay: verify of "Photos" failed'],
    // The count is failed + skipped: 3 + 88.
    [{ kind: "verify", status: "succeeded_with_errors" }, 'StorageRelay: verify of "Photos" found 91 problems'],
    [{ kind: "verify", status: "succeeded_with_errors", filesFailed: 1, filesSkipped: 0 }, 'StorageRelay: verify of "Photos" found 1 problem'],
    [{ kind: "verify", status: "succeeded" }, 'StorageRelay: verify of "Photos" found no problems'],
  ];
  for (const [extra, subject] of rows) {
    it(`${extra.kind} ${extra.status} (${extra.filesFailed ?? 3} failed): ${subject}`, () => {
      expect(renderRun(facts(extra), ORIGIN).subject).toBe(subject);
    });
  }
});

describe("renderRun: text", () => {
  it("the transfer text, exact", () => {
    expect(renderRun(facts(), ORIGIN).text).toBe(
      [
        "Job: Photos",
        "Result: failed",
        "Copied: 1204   Skipped: 88   Failed: 3",
        "Started: 2026-11-24 02:00 UTC",
        "Ended: 2026-11-24 02:41 UTC",
        "",
        "Open the run: https://app.example.com/runs/run-1",
        "",
        REPEAT,
        "",
        footer(ORIGIN),
      ].join("\n"),
    );
  });

  it("finished with failed files, and finished (no repeat line on a succeeded run)", () => {
    const withErrors = renderRun(facts({ status: "succeeded_with_errors" }), ORIGIN).text;
    expect(withErrors).toContain("\nResult: finished with failed files\n");
    expect(withErrors).toContain(REPEAT);
    const clean = renderRun(facts({ status: "succeeded" }), ORIGIN).text;
    expect(clean).toContain("\nResult: finished\n");
    expect(clean).not.toContain(REPEAT);
    expect(clean.endsWith(`\n\n${footer(ORIGIN)}`)).toBe(true);
  });

  it("a verify says Checked, Not verified, Damaged, and its own results", () => {
    const failed = renderRun(facts({ kind: "verify", status: "failed" }), ORIGIN).text;
    expect(failed).toContain("Result: failed\nChecked: 1204   Not verified: 88   Damaged: 3\n");
    expect(failed).toContain(REPEAT);
    expect(failed).not.toContain("Copied:");
    expect(renderRun(facts({ kind: "verify", status: "succeeded_with_errors" }), ORIGIN).text).toContain("\nResult: problems found\n");
    const clean = renderRun(facts({ kind: "verify", status: "succeeded" }), ORIGIN).text;
    expect(clean).toContain("\nResult: no problems\n");
    expect(clean).not.toContain(REPEAT);
  });

  it("Started is left out when the run never started", () => {
    const text = renderRun(facts({ startedAt: null }), ORIGIN).text;
    expect(text).not.toContain("Started:");
    expect(text).toContain("Copied: 1204   Skipped: 88   Failed: 3\nEnded: 2026-11-24 02:41 UTC\n");
  });

  it("the job's name goes through cleanName in the subject and the text", () => {
    const email = renderRun(facts({ jobName: "x\r\nBcc: q@y.z" }), ORIGIN);
    expect(email.subject).toBe('StorageRelay: "xBcc: q@y.z" failed');
    expect(email.text.startsWith("Job: xBcc: q@y.z\nResult: failed\n")).toBe(true);
  });
});

// Dropbox plan Task 10 round 2 (Gate A finding 6, owner 2026-11-30): a failed run's email says why,
// from the run's stored error, with fixed texts only.
describe("runReason and the Reason line", () => {
  const DST_REFUSED = "destination refused access — reconnect the remote";
  const SRC_REFUSED = "source refused access — reconnect the remote";

  it("refusedSide reads the two refused-access errors, and nothing else", () => {
    expect(refusedSide(DST_REFUSED)).toBe("destination");
    expect(refusedSide(SRC_REFUSED)).toBe("source");
    expect(refusedSide(null)).toBeNull();
    expect(refusedSide("the destination refused access to the objects being checked (HTTP 403)")).toBeNull();
    expect(refusedSide(`${DST_REFUSED} `)).toBeNull();
  });

  it("a refused access names the OAuth storage type and the remote, and says where to reconnect", () => {
    expect(runReason(DST_REFUSED, { name: "sr-gate-a", type: "dropbox" })).toBe(
      'Dropbox refused access — reconnect the Dropbox remote "sr-gate-a" (Remotes → Reconnect)',
    );
    expect(runReason(SRC_REFUSED, { name: "My Drive", type: "gdrive" })).toBe(
      'Google Drive refused access — reconnect the Google Drive remote "My Drive" (Remotes → Reconnect)',
    );
    expect(runReason(DST_REFUSED, { name: "Work", type: "onedrive" })).toBe(
      'OneDrive refused access — reconnect the OneDrive remote "Work" (Remotes → Reconnect)',
    );
  });

  it("a refused access on S3, WebDAV or SFTP says to check the remote's sign-in details (those rows have Edit, not Reconnect)", () => {
    for (const type of ["s3", "webdav", "sftp"]) {
      expect(runReason(DST_REFUSED, { name: "nas", type }), type).toBe(
        'The destination remote "nas" refused access — check its sign-in details (Remotes → Edit)',
      );
    }
    expect(runReason(SRC_REFUSED, { name: "bucket", type: "s3" })).toBe(
      'The source remote "bucket" refused access — check its sign-in details (Remotes → Edit)',
    );
  });

  it("a refused access whose remote is not known (the job was edited since) names the side only", () => {
    expect(runReason(DST_REFUSED, null)).toBe("The destination refused access — reconnect the destination remote (Remotes)");
    expect(runReason(SRC_REFUSED, null)).toBe("The source refused access — reconnect the source remote (Remotes)");
  });

  it("the remote's name goes through cleanName: it cannot add a line", () => {
    const reason = runReason(DST_REFUSED, { name: "x\r\nBcc: q@y.z", type: "dropbox" })!;
    expect(reason).toBe('Dropbox refused access — reconnect the Dropbox remote "xBcc: q@y.z" (Remotes → Reconnect)');
    expect(reason).not.toMatch(/[\r\n]/);
  });

  it("the fixed run errors are shown as they are, first letter in upper case", () => {
    for (const error of [
      HOST_KEY_CHANGED,
      LINK_LOOP,
      NAMES_NOT_ENCRYPTED,
      NONE_ENCRYPTED_BY_THIS_KEY,
      PCLOUD_FOLDER_TOO_LARGE,
      SOURCE_FOLDER_NOT_FOUND,
      START_FAILED,
      STOPPED_UNEXPECTEDLY,
      VERIFY_ACCESS_REFUSED,
      VERIFY_KEPT_FAILING,
      VERIFY_NOTHING_READ,
    ]) {
      expect(runReason(error, null), error).toBe(error.charAt(0).toUpperCase() + error.slice(1));
    }
    expect(runReason("the run stopped: the scan step kept failing (Transient)", null)).toBe(
      "The run stopped: the scan step kept failing (Transient)",
    );
    expect(runReason("the run stopped: internal error (TypeError)", null)).toBe("The run stopped: internal error (TypeError)");
    expect(runReason("the run stopped: the plan step failed (D1_ERROR_SQLITE_BUSY)", null)).toBe(
      "The run stopped: the plan step failed (D1_ERROR_SQLITE_BUSY)",
    );
    expect(runReason("the run stopped: the destination check step failed (HostNotAllowed)", null)).toBe(
      "The run stopped: the destination check step failed (HostNotAllowed)",
    );
    expect(runReason("3 files failed (strict job)", null)).toBe("3 files failed (strict job)");
    expect(runReason("1 file failed (strict job)", null)).toBe("1 file failed (strict job)");
  });

  it("anything else is 'See the run page': no path, host, URL, token or provider text gets through", () => {
    for (const error of [
      "MARKER-ERROR at /secret/photos/IMG_0001.jpg",
      "the run stopped: the scan step failed (photos/IMG_0001.jpg)",
      "the run stopped: the scan step failed (a.b)",
      "the run stopped: the scan step failed at https://10.0.0.5 (Fatal)",
      "the run stopped: the scan step failed (Fatal) /secret",
      "the run stopped: the scan step failed (Fatal)\nBcc: q@y.z",
      "s3 ListObjectsV2 failed: HTTP 403 AccessDenied",
      "Bearer at-123 refused",
      `${HOST_KEY_CHANGED} `,
      "0 files failed (strict job)",
      "",
    ]) {
      expect(runReason(error, { name: "r", type: "dropbox" }), error).toBe("See the run page (link below)");
    }
    expect(runReason(null, null)).toBeNull();
  });

  it("renderRun puts the reason under Result on a failed run, exact text", () => {
    const reason = runReason(DST_REFUSED, { name: "sr-gate-a", type: "dropbox" });
    expect(renderRun(facts({ reason }), ORIGIN).text).toBe(
      [
        "Job: Photos",
        "Result: failed",
        'Reason: Dropbox refused access — reconnect the Dropbox remote "sr-gate-a" (Remotes → Reconnect)',
        "Copied: 1204   Skipped: 88   Failed: 3",
        "Started: 2026-11-24 02:00 UTC",
        "Ended: 2026-11-24 02:41 UTC",
        "",
        "Open the run: https://app.example.com/runs/run-1",
        "",
        REPEAT,
        "",
        footer(ORIGIN),
      ].join("\n"),
    );
    // A failed verify too.
    expect(renderRun(facts({ kind: "verify", reason: "The verify step kept failing" }), ORIGIN).text).toContain(
      "Result: failed\nReason: The verify step kept failing\nChecked: 1204",
    );
  });

  it("no Reason line without a reason, nor on a run that did not fail", () => {
    expect(renderRun(facts({ reason: null }), ORIGIN).text).not.toContain("Reason:");
    expect(renderRun(facts(), ORIGIN).text).not.toContain("Reason:");
    for (const status of ["succeeded_with_errors", "succeeded"] as const) {
      expect(renderRun(facts({ status, reason: "See the run page (link below)" }), ORIGIN).text, status).not.toContain("Reason:");
    }
  });
});

describe("cleanName", () => {
  it("a name cannot add a header: no CR or LF, and the subject is one line", () => {
    const name = cleanName("x\r\nBcc: q@y.z");
    expect(name).not.toMatch(/[\r\n]/);
    expect(name).toBe("xBcc: q@y.z");
    const subject = renderRun(facts({ jobName: "x\r\nBcc: q@y.z" }), ORIGIN).subject;
    expect(subject.split(/\r\n|\r|\n/)).toHaveLength(1);
  });

  it("removes every control character and the bidi controls", () => {
    expect(cleanName("a\u0000b\u0007c\u007fd\u0085e\u009bf\tg")).toBe("abcdefg");
    const bidi = ["\u061C", "\u200E", "\u200F", "\u202A", "\u202B", "\u202C", "\u202D", "\u202E", "\u2066", "\u2067", "\u2068", "\u2069"];
    expect(cleanName(`P${bidi.join("")}hotos`)).toBe("Photos");
    expect(cleanName("\u202Egpj.exe")).toBe("gpj.exe");
  });

  it("removes the line and paragraph separators", () => {
    expect(cleanName("a\u2028b\u2029c")).toBe("abc");
  });

  it("collapses runs of whitespace to one space and trims", () => {
    expect(cleanName("  My    photos  ")).toBe("My photos");
  });

  it("cuts a long name to 100 characters", () => {
    expect(cleanName("x".repeat(300))).toBe("x".repeat(100));
    // Characters, not UTF-16 units: an emoji is never cut in half.
    expect(cleanName("😀".repeat(150))).toBe("😀".repeat(100));
  });

  it("an empty result is (no name)", () => {
    expect(cleanName("")).toBe("(no name)");
    expect(cleanName("\r\n\u202E \t")).toBe("(no name)");
  });
});

describe("renderExpiry and renderReconnect (Task 6)", () => {
  const HOUR = 3_600_000;
  const EXPIRES = Date.UTC(2026, 11, 1, 2, 0);
  const LINK = "Reconnect it: https://app.example.com/remotes";

  it("before the expiry, exact", () => {
    const email = renderExpiry(
      { remoteName: "Photos", type: "gdrive", expiresAt: EXPIRES, now: EXPIRES - 23 * HOUR, jobs: ["Photos to B2", "Documents"] },
      ORIGIN,
    );
    expect(email).toEqual({
      subject: 'StorageRelay: Google Drive access for "Photos" ends in 23 h',
      text: [
        'Google Drive access for "Photos" ends in 23 h (2026-12-01 02:00 UTC).',
        "After that, runs that use it do not work until you reconnect it.",
        "",
        LINK,
        "",
        "Scheduled jobs that use it:",
        "- Photos to B2",
        "- Documents",
        "",
        footer(ORIGIN),
      ].join("\n"),
    });
  });

  it("at or after the expiry, exact; OneDrive by its own name", () => {
    const email = renderExpiry({ remoteName: "Photos", type: "onedrive", expiresAt: EXPIRES, now: EXPIRES + 2 * HOUR, jobs: ["Documents"] }, ORIGIN);
    expect(email).toEqual({
      subject: 'StorageRelay: OneDrive access for "Photos" has ended: reconnect it',
      text: [
        'OneDrive access for "Photos" ended 2 h ago (2026-12-01 02:00 UTC).',
        "Runs that use it do not work until you reconnect it.",
        "",
        LINK,
        "",
        "Scheduled jobs that use it:",
        "- Documents",
        "",
        footer(ORIGIN),
      ].join("\n"),
    });
    // At the expiry itself it has ended.
    expect(renderExpiry({ remoteName: "Photos", type: "gdrive", expiresAt: EXPIRES, now: EXPIRES, jobs: [] }, ORIGIN).text).toContain(
      'Google Drive access for "Photos" ended less than a minute ago (2026-12-01 02:00 UTC).',
    );
  });

  it("on day3 one more line: This is the last reminder. (not on day2)", () => {
    const day3 = renderExpiry({ remoteName: "Photos", type: "gdrive", expiresAt: EXPIRES, now: EXPIRES + 73 * HOUR, jobs: [] }, ORIGIN);
    expect(day3.text.split("\n\n")[0]).toBe(
      [
        'Google Drive access for "Photos" ended 3 days 1 h ago (2026-12-01 02:00 UTC).',
        "Runs that use it do not work until you reconnect it.",
        "This is the last reminder.",
      ].join("\n"),
    );
    const day2 = renderExpiry({ remoteName: "Photos", type: "gdrive", expiresAt: EXPIRES, now: EXPIRES + 71 * HOUR, jobs: [] }, ORIGIN);
    expect(day2.text).not.toContain("last reminder");
  });

  it("renderReconnect, exact; the reason code is not shown", () => {
    expect(renderReconnect({ remoteName: "Photos", type: "gdrive", jobs: ["Photos to B2"] }, ORIGIN)).toEqual({
      subject: 'StorageRelay: "Photos" needs a reconnect',
      text: [
        'Google Drive refused the stored access for "Photos". Runs that use it do not work until you reconnect it.',
        "",
        LINK,
        "",
        "Scheduled jobs that use it:",
        "- Photos to B2",
        "",
        footer(ORIGIN),
      ].join("\n"),
    });
  });

  it("12 jobs → 10 names, one per line, then `and 2 more` on its own line, each through cleanName", () => {
    const jobs = Array.from({ length: 12 }, (_, i) => `Job ${i + 1}`);
    jobs[0] = "x\r\nBcc: q@y.z";
    const list = [
      "Scheduled jobs that use it:",
      "- xBcc: q@y.z",
      ...Array.from({ length: 9 }, (_, i) => `- Job ${i + 2}`),
      "and 2 more",
    ].join("\n");
    expect(renderReconnect({ remoteName: "Photos", type: "gdrive", jobs }, ORIGIN).text).toContain(`\n\n${list}\n\n`);
    expect(renderExpiry({ remoteName: "Photos", type: "gdrive", expiresAt: EXPIRES, now: EXPIRES - HOUR, jobs }, ORIGIN).text).toContain(`\n\n${list}\n\n`);
    // Exactly 10: no "more".
    const ten = renderReconnect({ remoteName: "Photos", type: "gdrive", jobs: jobs.slice(2) }, ORIGIN).text;
    expect(ten).not.toContain("more");
    expect(ten).toContain("\n- Job 12\n\n");
  });

  it("every line of a list of ten 100-character names is short (one name per line)", () => {
    const jobs = Array.from({ length: 10 }, (_, i) => `${i}`.padEnd(100, "x"));
    const text = renderReconnect({ remoteName: "y".repeat(100), type: "gdrive", jobs }, ORIGIN).text;
    // One name and its sentence at most: far under RFC 5322's 998 octets even at 4 bytes a character.
    for (const line of text.split("\n")) expect(line.length).toBeLessThanOrEqual(240);
  });

  it("no job → no line", () => {
    const reconnect = renderReconnect({ remoteName: "Photos", type: "gdrive", jobs: [] }, ORIGIN).text;
    expect(reconnect).toBe(
      ['Google Drive refused the stored access for "Photos". Runs that use it do not work until you reconnect it.', LINK, footer(ORIGIN)].join("\n\n"),
    );
    const expiry = renderExpiry({ remoteName: "Photos", type: "gdrive", expiresAt: EXPIRES, now: EXPIRES - HOUR, jobs: [] }, ORIGIN).text;
    expect(expiry).not.toContain("Scheduled jobs");
    expect(expiry.endsWith(`${LINK}\n\n${footer(ORIGIN)}`)).toBe(true);
  });

  it("the remote's name goes through cleanName in the subject and the text", () => {
    const email = renderReconnect({ remoteName: "x\r\nBcc: q@y.z", type: "gdrive", jobs: [] }, ORIGIN);
    expect(email.subject).toBe('StorageRelay: "xBcc: q@y.z" needs a reconnect');
    expect(email.text.startsWith('Google Drive refused the stored access for "xBcc: q@y.z".')).toBe(true);
    const expiry = renderExpiry({ remoteName: "x\r\nBcc: q@y.z", type: "gdrive", expiresAt: EXPIRES, now: EXPIRES - HOUR, jobs: [] }, ORIGIN);
    expect(expiry.subject.split(/\r\n|\r|\n/)).toHaveLength(1);
    expect(expiry.subject).toContain('"xBcc: q@y.z"');
  });

  it("the texts hold no client ID, account or reason code: the renderers are given none", () => {
    const texts = [
      renderReconnect({ remoteName: "Photos", type: "gdrive", jobs: ["A"] }, ORIGIN),
      renderReconnect({ remoteName: "Photos", type: "onedrive", jobs: [] }, ORIGIN),
      renderExpiry({ remoteName: "Photos", type: "gdrive", expiresAt: EXPIRES, now: EXPIRES - HOUR, jobs: ["A"] }, ORIGIN),
      renderExpiry({ remoteName: "Photos", type: "onedrive", expiresAt: EXPIRES, now: EXPIRES + 73 * HOUR, jobs: [] }, ORIGIN),
    ]
      .map((e) => `${e.subject}\n${e.text}`)
      .join("\n");
    for (const word of ["revoked", "client_rejected", "client ID", "clientId", "client_id", "account", "@", "token"]) {
      expect(texts, word).not.toContain(word);
    }
  });
});

describe("renderSkipped (Task 8)", () => {
  const skipped = (jobName: string) =>
    renderSkipped({ jobName, skips: 3, runStartedAt: Date.UTC(2026, 10, 22, 2, 0), runId: "run-1", jobId: "job-1" }, ORIGIN);

  it("exact", () => {
    expect(skipped("Photos")).toEqual({
      subject: 'StorageRelay: "Photos" was skipped 3 times in a row',
      text: [
        'The scheduled job "Photos" was skipped 3 times in a row because its previous run is still running.',
        "That run started 2026-11-22 02:00 UTC.",
        "",
        "Open the run: https://app.example.com/runs/run-1",
        "Open the job: https://app.example.com/jobs/job-1",
        "",
        footer(ORIGIN),
      ].join("\n"),
    });
  });

  it("the job's name goes through cleanName in the subject and the text", () => {
    const email = skipped("x\r\nBcc: q@y.z");
    expect(email.subject).toBe('StorageRelay: "xBcc: q@y.z" was skipped 3 times in a row');
    expect(email.text.startsWith('The scheduled job "xBcc: q@y.z" was skipped')).toBe(true);
  });
});

describe("renderReconnectSkip (Task 8b)", () => {
  const skipped = (jobName: string, remoteName: string, type: "gdrive" | "onedrive" | "dropbox" | "pcloud" = "gdrive") =>
    renderReconnectSkip({ jobName, remoteName, type, jobId: "job-1" }, ORIGIN);

  it("exact", () => {
    expect(skipped("Photos to B2", "Photos")).toEqual({
      subject: 'StorageRelay: "Photos to B2" was not started: "Photos" needs a reconnect',
      text: [
        'The scheduled run of "Photos to B2" was not started: Google Drive access for "Photos" has ended or was refused.',
        "Scheduled runs of this job are skipped until you reconnect it. This is the only email about it for this job.",
        "",
        "Reconnect it: https://app.example.com/remotes",
        "Open the job: https://app.example.com/jobs/job-1",
        "",
        footer(ORIGIN),
      ].join("\n"),
    });
  });

  it("a OneDrive remote is named as such", () => {
    expect(skipped("Docs", "Work", "onedrive").text.startsWith('The scheduled run of "Docs" was not started: OneDrive access for "Work" has ended')).toBe(true);
  });

  it("(Dropbox plan Task 7) a Dropbox remote is named as such, here and in the reconnect email", () => {
    expect(skipped("Docs", "Work", "dropbox").text.startsWith('The scheduled run of "Docs" was not started: Dropbox access for "Work" has ended')).toBe(true);
    expect(renderReconnect({ remoteName: "Work", type: "dropbox", jobs: [] }, ORIGIN).text.split("\n")[0]).toBe(
      'Dropbox refused the stored access for "Work". Runs that use it do not work until you reconnect it.',
    );
  });

  it("(pCloud plan Task 7) a pCloud remote is named as such, here, in the reconnect email and in a failed run's reason", () => {
    expect(skipped("Docs", "Work", "pcloud").text.startsWith('The scheduled run of "Docs" was not started: pCloud access for "Work" has ended')).toBe(true);
    expect(renderReconnect({ remoteName: "Work", type: "pcloud", jobs: [] }, ORIGIN).text.split("\n")[0]).toBe(
      'pCloud refused the stored access for "Work". Runs that use it do not work until you reconnect it.',
    );
    expect(runReason("destination refused access — reconnect the remote", { name: "Work", type: "pcloud" })).toBe(
      'pCloud refused access — reconnect the pCloud remote "Work" (Remotes → Reconnect)',
    );
  });

  it("both names go through cleanName in the subject and the text", () => {
    const email = skipped("x\r\nBcc: q@y.z", "r\nTo: a@b.c");
    expect(email.subject).toBe('StorageRelay: "xBcc: q@y.z" was not started: "rTo: a@b.c" needs a reconnect');
    expect(email.text.split("\n")[0]).toBe('The scheduled run of "xBcc: q@y.z" was not started: Google Drive access for "rTo: a@b.c" has ended or was refused.');
  });
});

describe("utc", () => {
  it("formats a time as YYYY-MM-DD HH:MM UTC", () => {
    expect(utc(Date.UTC(2026, 10, 24, 2, 5))).toBe("2026-11-24 02:05 UTC");
    expect(utc(Date.UTC(2026, 0, 1, 23, 59, 59, 999))).toBe("2026-01-01 23:59 UTC");
  });
});

// Gate B of the Dropbox plan, FINDING 11 (owner, 2026-12-01): the footer says notifications are on
// in Settings → Notifications; it now links there, on the same origin as the email's other links.
describe("the footer links to Settings → Notifications", () => {
  const HOUR = 3_600_000;
  const EXPIRES = Date.UTC(2026, 11, 1, 2, 0);

  it("footer(origin), exact: the reason line, then the link to the notification card", () => {
    expect(footer(ORIGIN)).toBe(
      [
        "You get this email because notifications are on in StorageRelay (Settings → Notifications).",
        "Change them: https://app.example.com/settings#notifications",
      ].join("\n"),
    );
  });

  it("every kind of email ends with it, on the saved origin", () => {
    const other = "https://relay.example.org";
    const texts = [
      renderRun(facts(), other).text,
      renderRun(facts({ status: "succeeded" }), other).text,
      renderRun(facts({ kind: "verify", status: "succeeded_with_errors" }), other).text,
      renderExpiry({ remoteName: "Photos", type: "gdrive", expiresAt: EXPIRES, now: EXPIRES - HOUR, jobs: ["A"] }, other).text,
      renderExpiry({ remoteName: "Photos", type: "gdrive", expiresAt: EXPIRES, now: EXPIRES + HOUR, jobs: [] }, other).text,
      renderReconnect({ remoteName: "Photos", type: "gdrive", jobs: [] }, other).text,
      renderSkipped({ jobName: "Photos", skips: 3, runStartedAt: EXPIRES, runId: "run-1", jobId: "job-1" }, other).text,
      renderReconnectSkip({ jobName: "Photos", remoteName: "Drive", type: "gdrive", jobId: "job-1" }, other).text,
    ];
    for (const text of texts) {
      expect(text.endsWith(`\n\n${footer(other)}`), text).toBe(true);
      expect(text).toContain("\nChange them: https://relay.example.org/settings#notifications");
      expect(text).not.toContain(ORIGIN);
    }
  });
});
