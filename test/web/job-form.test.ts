import { describe, expect, it } from "vitest";
import type { Job, Run } from "../../web/src/api.js";
import {
  approveDeletionLabel,
  attentionOf,
  attentionValue,
  CASE_INSENSITIVE_DESTINATIONS,
  CONCURRENCY_HINT,
  canApproveLargeDeletion,
  COPY_GAP_LINK,
  copyGapSentence,
  definingChanges,
  draftFromJob,
  emptyJobDraft,
  errorsAfterEdit,
  fieldOfJobError,
  jobRequest,
  keyLine,
  largeDeletionApproval,
  lastRunFigure,
  latestFinishedByJob,
  latestFinishedVerifyByJob,
  latestRunByJob,
  latestVerifyByJob,
  loadLatestAndFinishedRuns,
  loadLatestRuns,
  loadVerifyRuns,
  deletionNote,
  DRIVE_TRASH_NOTE,
  DROPBOX_DELETED_NOTE,
  PCLOUD_DELETED_NOTE,
  DST_ROOT_WARNING,
  dstRootWarning,
  dstSharedWarning,
  folderFromJobName,
  followJobName,
  jobsSharingDst,
  mayFoldCase,
  alwaysFoldsCase,
  mirrorBlockedReason,
  mirrorUnsupportedText,
  PART_SIZE_CAPPED_NOTE,
  PART_SIZES,
  partSizeDst,
  partSizeNote,
  WHOLE_FILES_PART_NOTE,
  scheduleChanged,
  scheduleRequest,
  transferBefore,
  transformLabel,
  updateRequest,
  validateJobDraft,
  verifyResultLine,
  verifyScheduleNote,
  VERIFY_SCHEDULE_RULE,
  type JobDraft,
} from "../../web/src/job-form.js";

const JOB: Job = {
  id: "j1",
  name: "Nightly",
  srcRemoteId: "r1",
  srcPath: "photos",
  dstRemoteId: "r2",
  dstPath: "backup/photos",
  transform: "encrypt",
  kind: "backup",
  encryptNames: true,
  includeGlob: null,
  excludeGlob: "**/*.tmp",
  concurrency: 2,
  partSizeMib: 256,
  strict: false,
  schedule: { cron: "0 2 * * *", tz: "Asia/Calcutta" },
  enabled: true,
  mirror: false,
  keepVersions: 0,
  keepVersionDays: null,
  notifyOnSuccess: false,
  createdBy: "a@b",
  createdAt: 1,
  updatedAt: 2,
  nextRun: null,
  lastSkip: null,
};

function draft(patch: Partial<JobDraft> = {}): JobDraft {
  return { ...draftFromJob(JOB), ...patch };
}

describe("drafts and requests", () => {
  it("a new job defaults to encrypt with names hidden, backup, manual, in the browser's zone", () => {
    const d = emptyJobDraft("Asia/Jakarta");
    expect(d).toMatchObject({
      name: "",
      srcRemoteId: "",
      dstRemoteId: "",
      transform: "encrypt",
      kind: "backup",
      encryptNames: true,
      concurrency: 2,
      partSizeMib: 256,
      strict: false,
      preset: { kind: "manual" },
      tz: "Asia/Jakarta",
      enabled: true,
    });
  });

  it("opens a stored job with its schedule as a preset and the stored zone name", () => {
    const d = draftFromJob(JOB);
    expect(d.preset).toEqual({ kind: "daily", time: "02:00" });
    expect(d.tz).toBe("Asia/Calcutta");
    expect(d.includeGlob).toBe("");
    expect(d.excludeGlob).toBe("**/*.tmp");
  });

  it("sends every field; empty globs as null; schedule only for a scheduled backup", () => {
    expect(jobRequest(draft())).toEqual({
      name: "Nightly",
      srcRemoteId: "r1",
      srcPath: "photos",
      dstRemoteId: "r2",
      dstPath: "backup/photos",
      transform: "encrypt",
      kind: "backup",
      encryptNames: true,
      includeGlob: null,
      excludeGlob: "**/*.tmp",
      concurrency: 2,
      partSizeMib: 256,
      strict: false,
      schedule: { cron: "0 2 * * *", tz: "Asia/Calcutta" },
      enabled: true,
      mirror: false,
      keepVersions: 0,
      keepVersionDays: null,
      notifyOnSuccess: false,
    });
    expect(jobRequest(draft({ preset: { kind: "manual" } })).schedule).toBeNull();
    expect(jobRequest(draft({ kind: "migrate" })).schedule).toBeNull();
    expect(jobRequest(draft({ name: "  Spaced  " })).name).toBe("Spaced");
  });

  it("a schedule-only request carries just schedule, enabled and notifyOnSuccess", () => {
    expect(scheduleRequest(draft({ preset: { kind: "hourly", minute: 5 }, enabled: false }))).toEqual({
      schedule: { cron: "5 * * * *", tz: "Asia/Calcutta" },
      enabled: false,
      notifyOnSuccess: false,
    });
    expect(scheduleRequest(draft({ notifyOnSuccess: true })).notifyOnSuccess).toBe(true);
  });

  it("notifyOnSuccess: off in a new draft, carried from the job to the draft and into every request", () => {
    expect(emptyJobDraft("UTC").notifyOnSuccess).toBe(false);
    expect(draftFromJob(JOB).notifyOnSuccess).toBe(false);
    const on = draftFromJob({ ...JOB, notifyOnSuccess: true });
    expect(on.notifyOnSuccess).toBe(true);
    expect(jobRequest(on).notifyOnSuccess).toBe(true);
    expect(jobRequest(draft({ notifyOnSuccess: false })).notifyOnSuccess).toBe(false);
    // While a run is active the switch is saved with the schedule, like `enabled`.
    expect(updateRequest(on, true, 5)).toEqual({
      schedule: { cron: "0 2 * * *", tz: "Asia/Calcutta" },
      enabled: true,
      notifyOnSuccess: true,
      ifUpdatedAt: 5,
    });
    expect(updateRequest(on, false, 5)).toMatchObject({ name: "Nightly", mirror: false, notifyOnSuccess: true, ifUpdatedAt: 5 });
  });
});

describe("change detection", () => {
  it("lists changes to the fields that clear the index", () => {
    expect(definingChanges(JOB, draft())).toEqual([]);
    expect(definingChanges(JOB, draft({ srcPath: "/photos/" }))).toEqual([]);
    expect(definingChanges(JOB, draft({ name: "Other", excludeGlob: "", concurrency: 3, preset: { kind: "manual" } }))).toEqual([]);
    expect(definingChanges(JOB, draft({ srcPath: "pics", dstRemoteId: "r3", encryptNames: false }))).toEqual([
      "source folder",
      "destination remote",
      "name encryption",
    ]);
    expect(definingChanges(JOB, draft({ transform: "plain" }))).toEqual(["transform"]);
  });

  it("a legacy zone alias is not a schedule change", () => {
    expect(scheduleChanged(JOB, draft())).toBe(false);
    expect(scheduleChanged(JOB, draft({ tz: "Asia/Kolkata" }))).toBe(false);
    expect(scheduleChanged(JOB, draft({ tz: "Asia/Jakarta" }))).toBe(true);
    expect(scheduleChanged(JOB, draft({ preset: { kind: "daily", time: "03:00" } }))).toBe(true);
    expect(scheduleChanged(JOB, draft({ enabled: false }))).toBe(true);
    expect(scheduleChanged({ ...JOB, schedule: null }, draft({ preset: { kind: "manual" }, tz: "UTC" }))).toBe(false);
  });

  it("a changed notifyOnSuccess is a change a locked job may save; it never clears the index", () => {
    expect(scheduleChanged(JOB, draft({ notifyOnSuccess: true }))).toBe(true);
    expect(scheduleChanged({ ...JOB, notifyOnSuccess: true }, draft({ notifyOnSuccess: true }))).toBe(false);
    expect(definingChanges(JOB, draft({ notifyOnSuccess: true }))).toEqual([]);
  });
});

describe("validateJobDraft", () => {
  it("accepts a complete draft", () => {
    expect(validateJobDraft(draft())).toEqual({});
  });

  it("names each missing or malformed field", () => {
    const errs = validateJobDraft(
      draft({ name: " ", srcRemoteId: "", dstRemoteId: "", srcPath: "a/../b", dstPath: "a//b", tz: "Not/AZone" }),
    );
    expect(Object.keys(errs)).toEqual(["name", "srcRemoteId", "srcPath", "dstRemoteId", "dstPath", "tz"]);
  });

  it("refuses globs anchored with / or ./, like the server", () => {
    expect(validateJobDraft(draft({ includeGlob: "/photos/**" })).includeGlob).toMatch(/remove the leading \/ or \.\//);
    expect(validateJobDraft(draft({ excludeGlob: "**/*.tmp, ./cache/**" })).excludeGlob).toMatch(/leading/);
    expect(validateJobDraft(draft({ includeGlob: "photos/**, **/*.pdf" }))).toEqual({});
  });

  it("checks the schedule inputs only for a backup", () => {
    expect(validateJobDraft(draft({ preset: { kind: "hourly", minute: 99 } }))).toEqual({ minute: "Enter a minute from 0 to 59" });
    expect(validateJobDraft(draft({ kind: "migrate", preset: { kind: "hourly", minute: 99 }, tz: "Not/AZone" }))).toEqual({});
  });
});

describe("fieldOfJobError", () => {
  it("maps the server's 400s to the field they name", () => {
    expect(fieldOfJobError("invalid_glob", "IncludeGlob: patterns are relative to the job's source folder — remove the leading / or ./")).toBe("includeGlob");
    expect(fieldOfJobError("invalid_glob", "ExcludeGlob: patterns are relative")).toBe("excludeGlob");
    expect(fieldOfJobError("invalid_job", "IncludeGlob must not contain control characters")).toBe("includeGlob");
    expect(fieldOfJobError("invalid_name", "Name is required")).toBe("name");
    expect(fieldOfJobError("invalid_path", "SrcPath: path must not contain empty segments")).toBe("srcPath");
    expect(fieldOfJobError("invalid_path", "DstPath: path is too long")).toBe("dstPath");
    expect(fieldOfJobError("invalid_remote", "Source remote not found")).toBe("srcRemoteId");
    expect(fieldOfJobError("invalid_remote", "Destination remote not found")).toBe("dstRemoteId");
    expect(fieldOfJobError("overlapping_paths", "Source and destination are on the same remote")).toBe("dstPath");
    expect(fieldOfJobError("invalid_cron", "Schedule.cron: minute: 61 is out of range")).toBe("cron");
    expect(fieldOfJobError("invalid_timezone", "Schedule.tz must be an IANA time zone")).toBe("tz");
    expect(fieldOfJobError("invalid_job", "Concurrency must be an integer from 1 to 3")).toBe("concurrency");
    expect(fieldOfJobError("invalid_job", "PartSizeMib must be an integer from 16 to 1024")).toBe("partSizeMib");
    expect(fieldOfJobError("run_active", "Job already has an active run")).toBeUndefined();
  });
});

describe("latestRunByJob", () => {
  it("keeps the newest run of each job from a newest-first list", () => {
    const r = (id: string, jobId: string) => ({ id, jobId }) as Run;
    const m = latestRunByJob([r("c", "j1"), r("b", "j2"), r("a", "j1")]);
    expect(m.get("j1")?.id).toBe("c");
    expect(m.get("j2")?.id).toBe("b");
    expect(m.get("j3")).toBeUndefined();
  });

  it("latestRunByJob ignores verify runs; latestVerifyByJob ignores transfer runs", () => {
    const r = (id: string, jobId: string, kind: Run["kind"]) => ({ id, jobId, kind }) as Run;
    const runs = [r("v2", "j1", "verify"), r("t2", "j1", "transfer"), r("v1", "j2", "verify"), r("t1", "j1", "transfer")];
    const transfers = latestRunByJob(runs);
    expect(transfers.get("j1")?.id).toBe("t2");
    expect(transfers.has("j2")).toBe(false);
    const verifies = latestVerifyByJob(runs);
    expect(verifies.get("j1")?.id).toBe("v2");
    expect(verifies.get("j2")?.id).toBe("v1");
  });
});

describe("transformLabel", () => {
  it("describes the transform and what happens to names", () => {
    expect(transformLabel({ transform: "encrypt", encryptNames: true })).toBe("Encrypt · names hidden");
    expect(transformLabel({ transform: "encrypt", encryptNames: false })).toBe("Encrypt · names visible");
    expect(transformLabel({ transform: "decrypt", encryptNames: true })).toBe("Decrypt · names encrypted at source");
    expect(transformLabel({ transform: "plain", encryptNames: true })).toBe("Plain copy");
  });
});

describe("a stored cron spelling is kept while its meaning is unchanged", () => {
  const stored = (cron: string): Job => ({ ...JOB, schedule: { cron, tz: "Asia/Calcutta" } });

  it("re-opening 0 2 * * 1-5 (Weekly Mon–Fri) is not a change, and saving sends it unchanged", () => {
    const job = stored("0 2 * * 1-5");
    const d = draftFromJob(job);
    expect(d.preset).toEqual({ kind: "weekly", days: [1, 2, 3, 4, 5], time: "02:00" });
    expect(scheduleChanged(job, d)).toBe(false);
    expect(jobRequest(d).schedule).toEqual({ cron: "0 2 * * 1-5", tz: "Asia/Calcutta" });
    expect(scheduleRequest(d).schedule?.cron).toBe("0 2 * * 1-5");
  });

  it("the same holds for 0-6, 7 and zero-padded fields", () => {
    for (const cron of ["0 3 * * 0-6", "0 3 * * 7", "00 2 * * *", "05 * * * *"]) {
      const job = stored(cron);
      const d = draftFromJob(job);
      expect(scheduleChanged(job, d), cron).toBe(false);
      expect(jobRequest(d).schedule?.cron, cron).toBe(cron);
    }
  });

  it("a real edit sends the preset's own expression", () => {
    const job = stored("0 2 * * 1-5");
    const d = { ...draftFromJob(job), preset: { kind: "weekly" as const, days: [1, 3], time: "02:00" } };
    expect(scheduleChanged(job, d)).toBe(true);
    expect(jobRequest(d).schedule?.cron).toBe("0 2 * * 1,3");
  });
});

describe("loadLatestRuns", () => {
  const r = (id: string, jobId: string) => ({ id, jobId }) as Run;

  it("asks per job only when the window was full (older runs may exist)", async () => {
    const calls: string[] = [];
    const fetchRuns = async (opts: { jobId?: string; limit: number }) => {
      calls.push(opts.jobId ?? `window:${opts.limit}`);
      if (opts.jobId === undefined) return [r("a", "j1"), r("b", "j2"), r("c", "j1")].slice(0, opts.limit);
      return opts.jobId === "j3" ? [r("old", "j3")] : [];
    };
    const short = await loadLatestRuns(["j1", "j2", "j3", "j4"], fetchRuns, 3);
    expect(calls).toEqual(["window:3", "j3", "j4"]);
    expect(short.get("j3")?.id).toBe("old");
    expect(short.has("j4")).toBe(false);

    calls.length = 0;
    // The window held fewer runs than its limit, so it is every run there is: no per-job calls.
    const all = await loadLatestRuns(["j1", "j2", "j3", "j4"], fetchRuns, 200);
    expect(calls).toEqual(["window:200"]);
    expect([...all.keys()].sort()).toEqual(["j1", "j2"]);
  });

  it("asks for one kind of run, transfer unless told otherwise, and keeps only that kind", async () => {
    const kinds: (string | undefined)[] = [];
    const rk = (id: string, jobId: string, kind: Run["kind"]) => ({ id, jobId, kind }) as Run;
    const fetchRuns = async (opts: { jobId?: string; limit: number; kind?: Run["kind"] }) => {
      kinds.push(opts.kind);
      // A server that ignored the filter: the client still keeps only the kind it asked for.
      return opts.jobId === undefined ? [rk("v1", "j1", "verify"), rk("t1", "j1", "transfer")] : [];
    };
    const transfers = await loadLatestRuns(["j1"], fetchRuns, 10);
    expect(transfers.get("j1")?.id).toBe("t1");
    const verifies = await loadLatestRuns(["j1"], fetchRuns, 10, "verify");
    expect(verifies.get("j1")?.id).toBe("v1");
    expect(kinds).toEqual(["transfer", "verify"]);
  });
});

describe("the Jobs page's Needs attention tile (Plan 3D)", () => {
  const run = (patch: Partial<Run>): Run =>
    ({ id: "r", jobId: "j1", kind: "transfer", status: "succeeded", filesFailed: 0, filesSkipped: 0, ...patch }) as Run;

  it("attentionOf counts a verify run's damaged copies, never its not-verified ones alone, and no active run", () => {
    expect(attentionOf(undefined, undefined)).toBeNull();
    expect(attentionOf(run({}), run({ kind: "verify" }))).toBeNull();
    expect(attentionOf(undefined, run({ kind: "verify", status: "succeeded_with_errors", filesFailed: 3, filesSkipped: 5 }))).toEqual({
      failedFiles: 0,
      failedRun: false,
      damagedCopies: 3,
    });
    // Not verified alone is not damage.
    expect(attentionOf(run({}), run({ kind: "verify", status: "succeeded_with_errors", filesSkipped: 5 }))).toBeNull();
    // A cancelled verify that found damage counts; one still running does not.
    expect(attentionOf(undefined, run({ kind: "verify", status: "cancelled", filesFailed: 1 }))?.damagedCopies).toBe(1);
    expect(attentionOf(undefined, run({ kind: "verify", status: "transferring", filesFailed: 1 }))).toBeNull();
    // Transfer runs as before: failed files, or a failed run; an active one does not count.
    expect(attentionOf(run({ status: "succeeded_with_errors", filesFailed: 2 }), undefined)).toEqual({
      failedFiles: 2,
      failedRun: false,
      damagedCopies: 0,
    });
    expect(attentionOf(run({ status: "failed" }), undefined)?.failedRun).toBe(true);
    expect(attentionOf(run({ status: "transferring", filesFailed: 2 }), undefined)).toBeNull();
    // A transfer run passed as the verify run is not read as one.
    expect(attentionOf(undefined, run({ status: "succeeded_with_errors", filesFailed: 2 }))).toBeNull();
  });

  it("damage found by the last finished verify stays in the tile while a new verify runs (latest FINISHED verify per job)", async () => {
    const v = (id: string, jobId: string, status: Run["status"], filesFailed = 0) => run({ id, jobId, kind: "verify", status, filesFailed });
    // Newest first: j1's new verify is running, its previous one found 2 damaged copies.
    const window = [v("v3", "j1", "transferring"), v("v2", "j2", "succeeded"), v("v1", "j1", "succeeded_with_errors", 2)];
    expect(latestFinishedVerifyByJob(window).get("j1")?.id).toBe("v1");
    expect(latestFinishedVerifyByJob(window).get("j2")?.id).toBe("v2");
    // Transfer runs are never taken as verify runs.
    expect(latestFinishedVerifyByJob([run({ id: "t", jobId: "j3", status: "failed" })]).has("j3")).toBe(false);

    const fetchRuns = async (opts: { jobId?: string; limit: number; kind?: Run["kind"] }) => (opts.jobId === undefined ? window : []);
    const { latest, finished } = await loadVerifyRuns(["j1", "j2"], fetchRuns, 200);
    // The verify line and the active run read the latest; the tile reads the latest finished.
    expect(latest.get("j1")?.id).toBe("v3");
    expect(finished.get("j1")?.id).toBe("v1");
    expect(attentionOf(undefined, finished.get("j1"))?.damagedCopies).toBe(2);
    // The old reading (the latest run, active) would hide it.
    expect(attentionOf(undefined, latest.get("j1"))).toBeNull();
    // A clean verify that finished after the damaged one clears the tile.
    const cleaned = await loadVerifyRuns(["j1"], async () => [v("v4", "j1", "succeeded"), ...window], 200);
    expect(attentionOf(undefined, cleaned.finished.get("j1"))).toBeNull();
  });

  it("loadVerifyRuns: a full window asks, per job without a finished verify in it, for its newest two", async () => {
    const v = (id: string, jobId: string, status: Run["status"], filesFailed = 0) => run({ id, jobId, kind: "verify", status, filesFailed });
    const calls: string[] = [];
    const fetchRuns = async (opts: { jobId?: string; limit: number; kind?: Run["kind"] }) => {
      calls.push(`${opts.jobId ?? "window"}:${opts.limit}:${opts.kind}`);
      if (opts.jobId === undefined) return [v("a", "j1", "transferring"), v("b", "j2", "succeeded")];
      if (opts.jobId === "j1") return [v("a", "j1", "transferring"), v("old", "j1", "failed", 4)];
      if (opts.jobId === "j3") return [v("c", "j3", "succeeded")];
      return [];
    };
    const { latest, finished } = await loadVerifyRuns(["j1", "j2", "j3", "j4"], fetchRuns, 2);
    expect(calls).toEqual(["window:2:verify", "j1:2:verify", "j3:2:verify", "j4:2:verify"]);
    expect(latest.get("j1")?.id).toBe("a");
    expect(finished.get("j1")?.id).toBe("old");
    expect(attentionOf(undefined, finished.get("j1"))?.damagedCopies).toBe(4);
    expect(finished.get("j2")?.id).toBe("b");
    expect(latest.get("j3")?.id).toBe("c");
    expect(finished.get("j3")?.id).toBe("c");
    expect(latest.has("j4")).toBe(false);
    expect(finished.has("j4")).toBe(false);

    // A window that is not full is every verify run there is: no per-job call.
    calls.length = 0;
    await loadVerifyRuns(["j1", "j2", "j3"], fetchRuns, 200);
    expect(calls).toEqual(["window:200:verify"]);
  });

  it("a failed previous transfer's files stay counted while a new transfer runs (latest FINISHED transfer per job)", async () => {
    const t = (id: string, jobId: string, status: Run["status"], filesFailed = 0) => run({ id, jobId, kind: "transfer", status, filesFailed });
    // Newest first: j1's new run is transferring; its previous run ended with 3 failed files. A verify is ignored.
    const window = [t("t3", "j1", "transferring"), run({ id: "v", jobId: "j1", kind: "verify", status: "succeeded" }), t("t2", "j2", "failed"), t("t1", "j1", "succeeded_with_errors", 3)];
    expect(latestFinishedByJob(window, "transfer").get("j1")?.id).toBe("t1");
    expect(latestFinishedByJob(window, "transfer").get("j2")?.id).toBe("t2");
    expect(latestFinishedByJob(window, "verify").get("j1")?.id).toBe("v");

    const calls: string[] = [];
    const fetchRuns = async (opts: { jobId?: string; limit: number; kind?: Run["kind"] }) => {
      calls.push(`${opts.jobId ?? "window"}:${opts.limit}:${opts.kind}`);
      return opts.jobId === undefined ? window : [];
    };
    const { latest, finished } = await loadLatestAndFinishedRuns(["j1", "j2"], fetchRuns, 200, "transfer");
    expect(calls).toEqual(["window:200:transfer"]);
    // The last result, the approval and the active run read the latest; the tile reads the latest finished.
    expect(latest.get("j1")?.id).toBe("t3");
    expect(finished.get("j1")?.id).toBe("t1");
    expect(attentionOf(finished.get("j1"), undefined)).toEqual({ failedFiles: 3, failedRun: false, damagedCopies: 0 });
    expect(attentionOf(finished.get("j2"), undefined)?.failedRun).toBe(true);
    // The old reading (the latest run, active) would hide them.
    expect(attentionOf(latest.get("j1"), undefined)).toBeNull();
    // A clean run that finished after the failed one clears the tile.
    const cleaned = await loadLatestAndFinishedRuns(["j1"], async () => [t("t4", "j1", "succeeded"), ...window], 200, "transfer");
    expect(attentionOf(cleaned.finished.get("j1"), undefined)).toBeNull();

    // A full window: the newest two of a job whose only listed run is active.
    calls.length = 0;
    const full = async (opts: { jobId?: string; limit: number; kind?: Run["kind"] }) => {
      calls.push(`${opts.jobId ?? "window"}:${opts.limit}:${opts.kind}`);
      if (opts.jobId === undefined) return [t("a", "j1", "transferring")];
      return [t("a", "j1", "transferring"), t("old", "j1", "succeeded_with_errors", 5)];
    };
    const paged = await loadLatestAndFinishedRuns(["j1"], full, 1, "transfer");
    expect(calls).toEqual(["window:1:transfer", "j1:2:transfer"]);
    expect(paged.latest.get("j1")?.id).toBe("a");
    expect(attentionOf(paged.finished.get("j1"), undefined)?.failedFiles).toBe(5);
  });

  it("attentionValue names failed files (or runs) and damaged copies, else All good", () => {
    const a = (failedFiles: number, failedRun: boolean, damagedCopies: number) => ({ failedFiles, failedRun, damagedCopies });
    expect(attentionValue([])).toBe("All good");
    expect(attentionValue([a(2, false, 0), a(1, true, 0)])).toBe("3 failed files");
    expect(attentionValue([a(0, true, 0), a(0, true, 0)])).toBe("2 failed runs");
    expect(attentionValue([a(0, false, 1)])).toBe("1 damaged copy");
    expect(attentionValue([a(1, false, 0), a(0, false, 1234)])).toBe("1 failed file · 1,234 damaged copies");
  });
});

describe("the Jobs page's verify line and the Verify dialog's schedule note (Plan 3D)", () => {
  const NOW = Date.UTC(2026, 10, 14, 9, 0, 0);
  const TZ = "UTC";
  const verifyRun = (patch: Partial<Run> = {}): Run =>
    ({
      id: "v1",
      jobId: "j1",
      kind: "verify",
      verifyMode: "quick",
      status: "succeeded",
      filesTotal: 10,
      filesDone: 10,
      filesFailed: 0,
      filesSkipped: 0,
      createdAt: NOW - 3_600_000,
      startedAt: NOW - 3_600_000,
      endedAt: NOW - 1_800_000,
      ...patch,
    }) as Run;

  it("verifyResultLine: Verified <when>: OK, N problems, N not verified, never verified", () => {
    expect(verifyResultLine(undefined, NOW, TZ)).toEqual({ text: "Never verified", tone: "neutral" });
    expect(verifyResultLine(verifyRun(), NOW, TZ)).toEqual({ text: "Verified today 08:30: OK", tone: "ok" });
    expect(verifyResultLine(verifyRun({ status: "succeeded_with_errors", filesFailed: 3, filesSkipped: 1 }), NOW, TZ)).toEqual({
      text: "Verified today 08:30: 3 problems",
      tone: "danger",
    });
    expect(verifyResultLine(verifyRun({ status: "succeeded_with_errors", filesFailed: 1 }), NOW, TZ).text).toBe("Verified today 08:30: 1 problem");
    // Not verified is not a problem: its own words, never "problems".
    expect(verifyResultLine(verifyRun({ status: "succeeded_with_errors", filesSkipped: 2 }), NOW, TZ)).toEqual({
      text: "Verified today 08:30: 2 not verified",
      tone: "warn",
    });
    expect(verifyResultLine(verifyRun({ status: "failed" }), NOW, TZ)).toEqual({ text: "Verify failed today 08:30", tone: "danger" });
    expect(verifyResultLine(verifyRun({ status: "cancelled" }), NOW, TZ)).toEqual({ text: "Verify cancelled today 08:30", tone: "neutral" });
    // A verify that stopped early still names the damaged copies it found (not the unverified ones).
    expect(verifyResultLine(verifyRun({ status: "cancelled", filesFailed: 2 }), NOW, TZ)).toEqual({
      text: "Verify cancelled today 08:30: 2 problems",
      tone: "danger",
    });
    expect(verifyResultLine(verifyRun({ status: "cancelled", filesSkipped: 4 }), NOW, TZ)).toEqual({
      text: "Verify cancelled today 08:30",
      tone: "neutral",
    });
    expect(verifyResultLine(verifyRun({ status: "failed", filesFailed: 1 }), NOW, TZ).text).toBe("Verify failed today 08:30: 1 problem");
    expect(verifyResultLine(verifyRun({ status: "transferring", endedAt: null }), NOW, TZ)).toEqual({ text: "Verifying now", tone: "info" });
  });

  it("verifyScheduleNote names the next run for a scheduled, enabled job and is null without a schedule or when disabled", () => {
    const next = new Date(NOW + 17 * 3_600_000).toISOString(); // tomorrow 02:00 UTC
    const scheduled: Job = { ...JOB, schedule: { cron: "0 2 * * *", tz: "UTC" }, enabled: true, nextRun: next };
    const note = verifyScheduleNote(scheduled, NOW);
    expect(note).toBe(`Next scheduled backup: tomorrow 02:00. ${VERIFY_SCHEDULE_RULE}`);
    // The scheduler's rule as built: the first check after the verify, under an hour late, else skipped.
    // It never says that backups are skipped outright while the verify runs (final review B M-8).
    expect(VERIFY_SCHEDULE_RULE).toBe(
      "Scheduled backups wait while this runs: one that comes due during the verify starts at the next schedule check after it " +
        "ends, if that is less than an hour after its time; otherwise that one is skipped.",
    );
    expect(VERIFY_SCHEDULE_RULE).not.toMatch(/skipped while this runs/);
    // On another clock the viewer's time is added, as on the job card's "Next:" line.
    expect(verifyScheduleNote(scheduled, NOW, "Asia/Jakarta")).toBe(
      `Next scheduled backup: tomorrow 02:00 (tomorrow 09:00 your time). ${VERIFY_SCHEDULE_RULE}`,
    );
    expect(verifyScheduleNote(scheduled, NOW, "UTC")).toBe(note);
    expect(verifyScheduleNote({ ...scheduled, enabled: false, nextRun: null }, NOW)).toBeNull();
    expect(verifyScheduleNote({ ...scheduled, enabled: false }, NOW)).toBeNull();
    expect(verifyScheduleNote({ ...scheduled, schedule: null, nextRun: null }, NOW)).toBeNull();
    expect(verifyScheduleNote({ ...scheduled, kind: "migrate", schedule: null, nextRun: null }, NOW)).toBeNull();
    // No upcoming occurrence: nothing to name.
    expect(verifyScheduleNote({ ...scheduled, nextRun: null }, NOW)).toBeNull();
  });

  describe("the run before a verify, and what it left uncopied", () => {
    const t = (id: string, createdAt: number, patch: Partial<Run> = {}): Run =>
      ({ id, jobId: "j1", kind: "transfer", status: "succeeded", filesFailed: 0, filesSkipped: 0, createdAt, ...patch }) as Run;

    it("transferBefore: the newest finished transfer run not newer than the verify", () => {
      const v = { createdAt: 500 };
      expect(transferBefore([t("c", 400), t("b", 300), t("a", 100)], v)?.id).toBe("c");
      // ignores a transfer run newer than the verify
      expect(transferBefore([t("d", 600, { status: "succeeded_with_errors", filesFailed: 9 }), t("c", 400)], v)?.id).toBe("c");
      // skips an active run
      expect(transferBefore([t("c", 400, { status: "transferring" }), t("b", 300)], v)?.id).toBe("b");
      // a cancelled or failed run is a finished run
      expect(transferBefore([t("c", 400, { status: "cancelled" }), t("b", 300)], v)?.id).toBe("c");
      expect(transferBefore([t("c", 400, { status: "failed" })], v)?.id).toBe("c");
      // never a verify run; nothing in the list
      expect(transferBefore([t("x", 400, { kind: "verify" }), t("b", 300)], v)?.id).toBe("b");
      expect(transferBefore([], v)).toBeUndefined();
      expect(transferBefore([t("d", 600)], v)).toBeUndefined();
    });

    it("copyGapSentence and its link text", () => {
      expect(copyGapSentence({ failedFiles: 1, failedRun: false }, "today 17:41")).toBe(
        "1 file failed in the last run before this verify (today 17:41). A file that could not be copied has no backup to verify.",
      );
      expect(copyGapSentence({ failedFiles: 1234, failedRun: true }, "today 17:41")).toBe(
        "1,234 files failed in the last run before this verify (today 17:41). A file that could not be copied has no backup to verify.",
      );
      expect(copyGapSentence({ failedFiles: 0, failedRun: true }, "today 17:41")).toBe(
        "The last run before this verify failed (today 17:41). Files it did not copy have no backup to verify.",
      );
      expect(COPY_GAP_LINK).toBe("See the run for why and what to do.");
    });

    it("lastRunFigure: the verify run's 'Failed in last run' figure in each state", () => {
      const last = t("r1", 1);
      const label = "Failed in last run";
      // Not known yet (or every lookup failed), and no transfer run before the verify in the history.
      expect(lastRunFigure(undefined, null)).toEqual({ label, text: "—", hidden: null, linkTo: null });
      expect(lastRunFigure(null, null)).toEqual({ label, text: "—", hidden: null, linkTo: null });
      // No gap: null, and an empty gap.
      expect(lastRunFigure(last, null)).toEqual({ label, text: "0", hidden: null, linkTo: null });
      expect(lastRunFigure(last, { failedFiles: 0, failedRun: false })).toEqual({ label, text: "0", hidden: null, linkTo: null });
      // Failed files: a link to that run, the count, and a hidden suffix (singular for one).
      expect(lastRunFigure(last, { failedFiles: 1, failedRun: false })).toEqual({
        label,
        text: "1",
        hidden: " failed file in the last run: see that run",
        linkTo: "/runs/r1",
      });
      expect(lastRunFigure(last, { failedFiles: 1234, failedRun: true })).toEqual({
        label,
        text: "1,234",
        hidden: " failed files in the last run: see that run",
        linkTo: "/runs/r1",
      });
      // A failed run with no failed file.
      expect(lastRunFigure(last, { failedFiles: 0, failedRun: true })).toEqual({
        label,
        text: "Run failed",
        hidden: ": see that run",
        linkTo: "/runs/r1",
      });
      // The run id is encoded in the link.
      expect(lastRunFigure(t("a/b", 1), { failedFiles: 0, failedRun: true }).linkTo).toBe("/runs/a%2Fb");
    });

    it("verifyResultLine: no unqualified OK while the last run has failed files", () => {
      const gap = { failedFiles: 1, failedRun: false };
      expect(verifyResultLine(verifyRun(), NOW, TZ, gap)).toEqual({ text: "Verified today 08:30 · 1 failed file in last run", tone: "warn" });
      expect(verifyResultLine(verifyRun(), NOW, TZ, { failedFiles: 0, failedRun: true })).toEqual({
        text: "Verified today 08:30 · last run failed",
        tone: "warn",
      });
      expect(verifyResultLine(verifyRun(), NOW, TZ, null)).toEqual({ text: "Verified today 08:30: OK", tone: "ok" });
      // An empty gap is no gap (hasCopyGap).
      expect(verifyResultLine(verifyRun(), NOW, TZ, { failedFiles: 0, failedRun: false })).toEqual({
        text: "Verified today 08:30: OK",
        tone: "ok",
      });
      // Every other line is unchanged by a gap.
      for (const patch of [
        { status: "succeeded_with_errors", filesFailed: 3 },
        { status: "succeeded_with_errors", filesSkipped: 2 },
        { status: "failed" },
        { status: "cancelled" },
        { status: "transferring", endedAt: null },
      ] as Partial<Run>[]) {
        expect(verifyResultLine(verifyRun(patch), NOW, TZ, gap)).toEqual(verifyResultLine(verifyRun(patch), NOW, TZ));
      }
      expect(verifyResultLine(undefined, NOW, TZ, gap)).toEqual({ text: "Never verified", tone: "neutral" });
    });

    it("attentionOf gives the gap of a transfer run (the rule both pages share)", () => {
      expect(attentionOf(t("a", 1, { status: "succeeded_with_errors", filesFailed: 1 }), undefined)).toMatchObject({
        failedFiles: 1,
        failedRun: false,
      });
      expect(attentionOf(t("a", 1, { status: "cancelled" }), undefined)).toBeNull();
      // A cancelled run's failed files count; it is no failed run.
      expect(attentionOf(t("a", 1, { status: "cancelled", filesFailed: 2 }), undefined)).toMatchObject({
        failedFiles: 2,
        failedRun: false,
      });
      expect(attentionOf(t("a", 1), undefined)).toBeNull();
    });
  });
});

describe("keyLine (the Jobs page's sentence about the key)", () => {
  // Raw .tsx sources of the SPA, inlined by Vite at test time.
  const pages = import.meta.glob("../../web/src/**/*.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
  const job = (transform: Job["transform"]) => ({ transform });
  const text = (l: { lead: string; note: string | null }) => `${l.lead} <fp>.${l.note === null ? "" : ` ${l.note}`}`;

  it("claims encryption for every job only when every job encrypts", () => {
    expect(keyLine([job("encrypt")])).toEqual({ lead: "This job encrypts with key", note: null });
    expect(keyLine([job("encrypt"), job("encrypt")])).toEqual({ lead: "All jobs encrypt with key", note: null });
  });

  it("with a plain-copy or decrypt job, speaks only of encrypting jobs and counts the others", () => {
    expect(keyLine([job("encrypt"), job("plain")])).toEqual({
      lead: "Encrypting jobs use key",
      note: "1 job writes unencrypted files (plain copy or decrypt).",
    });
    expect(keyLine([job("decrypt")])).toEqual({
      lead: "Encrypting jobs use key",
      note: "1 job writes unencrypted files (plain copy or decrypt).",
    });
    expect(keyLine([job("encrypt"), job("plain"), job("decrypt")]).note).toBe("2 jobs write unencrypted files (plain copy or decrypt).");
    expect(keyLine([job("plain"), job("decrypt")]).note).toBe("All jobs write unencrypted files (plain copy or decrypt).");
  });

  it("while loading or with no jobs, makes no claim about jobs", () => {
    expect(keyLine(null)).toEqual({ lead: "Encrypting jobs use key", note: null });
    expect(keyLine([])).toEqual({ lead: "Encrypting jobs use key", note: null });
  });

  it("never says everything is encrypted (audit I2)", () => {
    const cases: Job["transform"][][] = [[], ["encrypt"], ["plain"], ["decrypt"], ["encrypt", "plain"], ["encrypt", "decrypt"], ["plain", "decrypt"]];
    for (const transforms of cases) {
      const line = text(keyLine(transforms.map(job)));
      expect(line, transforms.join(",")).not.toMatch(/everything/i);
      if (transforms.some((t) => t !== "encrypt")) expect(line, transforms.join(",")).not.toMatch(/^All jobs encrypt|^This job encrypts/);
    }
    // The page itself no longer carries the old sentence anywhere.
    expect(Object.keys(pages)).toContain("../../web/src/pages/Jobs.tsx");
    for (const [name, source] of Object.entries(pages)) expect(source, name).not.toMatch(/Everything is encrypted/i);
  });

  // The check above is negative (no old sentence): it would pass on an empty glob, or on one that
  // skipped a folder. test/node/repo-guards.test.ts pins the subfolders of web/src.
  it("(positive control) the web/src glob holds components/ and pages/ files, all with text", () => {
    const names = Object.keys(pages);
    for (const must of ["../../web/src/components/FolderPicker.tsx", "../../web/src/components/ui.tsx", "../../web/src/pages/Jobs.tsx"]) {
      expect(names, must).toContain(must);
    }
    for (const [name, source] of Object.entries(pages)) {
      expect(typeof source, name).toBe("string");
      expect(source.length, name).toBeGreaterThan(0);
    }
    expect(pages["../../web/src/components/FolderPicker.tsx"]).toContain("export");
  });
});

describe("mirror deletions and previous versions (Plan 3A)", () => {
  it("emptyJobDraft has mirror off, 0 versions and no age limit", () => {
    expect(emptyJobDraft("UTC")).toMatchObject({ mirror: false, keepVersions: "0", keepVersionDays: "" });
    expect(jobRequest(emptyJobDraft("UTC"))).toMatchObject({ mirror: false, keepVersions: 0, keepVersionDays: null });
  });

  it("draftFromJob reads the stored settings back as text inputs", () => {
    const d = draftFromJob({ ...JOB, mirror: true, keepVersions: 5, keepVersionDays: 30 });
    expect(d).toMatchObject({ mirror: true, keepVersions: "5", keepVersionDays: "30" });
    expect(draftFromJob(JOB)).toMatchObject({ mirror: false, keepVersions: "0", keepVersionDays: "" });
  });

  it("jobRequest sends keepVersions as a number and blank days as null", () => {
    const req = jobRequest(draft({ mirror: true, keepVersions: " 3 ", keepVersionDays: "  " }));
    expect(req.mirror).toBe(true);
    expect(req.keepVersions).toBe(3);
    expect(req.keepVersionDays).toBeNull();
    expect(jobRequest(draft({ keepVersions: "10", keepVersionDays: " 90 " }))).toMatchObject({ keepVersions: 10, keepVersionDays: 90 });
  });

  it("validateJobDraft refuses keepVersions 101, -1, 2.5 and 'x'; days 0 and 3651; accepts blank days", () => {
    for (const v of ["101", "-1", "2.5", "x", "", " "]) {
      expect(validateJobDraft(draft({ keepVersions: v })), v).toEqual({ keepVersions: "Enter a number from 0 to 100" });
    }
    for (const v of ["0", "1", "100", " 7 "]) expect(validateJobDraft(draft({ keepVersions: v })), v).toEqual({});
    for (const v of ["0", "3651", "-5", "1.5", "x"]) {
      expect(Object.keys(validateJobDraft(draft({ keepVersions: "3", keepVersionDays: v }))), v).toEqual(["keepVersionDays"]);
    }
    for (const v of ["", "  ", "1", "3650"]) expect(validateJobDraft(draft({ keepVersions: "3", keepVersionDays: v })), v).toEqual({});
  });

  it("clearing a number field after a badInput error returns no error for that field", () => {
    const daysError = "Enter a number of days from 1 to 3650, or leave it blank";
    // "1e" was typed: the input reported "" and flagged it; the save showed the error.
    const errors = validateJobDraft(draft({ keepVersions: "3", keepVersionDays: "", keepVersionDaysUnreadable: true }));
    expect(errors.keepVersionDays).toBe(daysError);
    // Clearing the field changes only the flag (the value stays ""): its error goes all the same.
    const after = errorsAfterEdit({ ...errors, name: "Give the job a name" }, { keepVersionDaysUnreadable: false });
    expect(after.keepVersionDays).toBeUndefined();
    // Other inputs keep their errors until they are edited or the form is saved again.
    expect(after.name).toBe("Give the job a name");
    // The versions count: an input event that leaves the value "" still clears its error.
    expect(errorsAfterEdit({ keepVersions: "Enter a number from 0 to 100" }, { keepVersions: "" }).keepVersions).toBeUndefined();
    // A new frequency clears the schedule inputs' errors but not the zone's.
    const sched = errorsAfterEdit({ time: "x", days: "y", cron: "z", minute: "m", tz: "t" }, { preset: { kind: "manual" } });
    expect(sched).toEqual({ tz: "t" });
  });

  it("days the input could not read are refused, not saved as no age limit", () => {
    expect(emptyJobDraft("UTC").keepVersionDaysUnreadable).toBe(false);
    expect(draftFromJob({ ...JOB, keepVersionDays: 30 }).keepVersionDaysUnreadable).toBe(false);
    for (const keepVersions of ["3", "0"]) {
      expect(Object.keys(validateJobDraft(draft({ keepVersions, keepVersionDays: "", keepVersionDaysUnreadable: true }))), keepVersions).toEqual([
        "keepVersionDays",
      ]);
    }
    expect(validateJobDraft(draft({ keepVersions: "3", keepVersionDays: "", keepVersionDaysUnreadable: false }))).toEqual({});
  });

  it("mirrorBlockedReason: webdav + plain copy → reason; webdav + encrypt without names → reason; webdav + encrypted names → null; s3 + plain → null", () => {
    expect(mirrorBlockedReason(draft({ transform: "plain" }), "webdav")).toMatch(/WebDAV/);
    expect(mirrorBlockedReason(draft({ transform: "encrypt", encryptNames: false }), "webdav")).toMatch(/WebDAV/);
    expect(mirrorBlockedReason(draft({ transform: "decrypt", encryptNames: true }), "webdav")).toMatch(/WebDAV/);
    expect(mirrorBlockedReason(draft({ transform: "encrypt", encryptNames: true }), "webdav")).toBeNull();
    expect(mirrorBlockedReason(draft({ transform: "plain" }), "s3")).toBeNull();
    expect(mirrorBlockedReason(draft({ transform: "plain" }), undefined)).toBeNull();
  });

  it("mirrorBlockedReason: SFTP is treated like WebDAV (plaintext names refused, encrypted names allowed)", () => {
    expect(mirrorBlockedReason(draft({ transform: "plain" }), "sftp")).toMatch(/^On an SFTP destination/);
    expect(mirrorBlockedReason(draft({ transform: "encrypt", encryptNames: false }), "sftp")).toMatch(/SFTP/);
    expect(mirrorBlockedReason(draft({ transform: "decrypt", encryptNames: true }), "sftp")).toMatch(/SFTP/);
    expect(mirrorBlockedReason(draft({ transform: "encrypt", encryptNames: true }), "sftp")).toBeNull();
  });

  it("mirrorBlockedReason: OneDrive is named like WebDAV (case-insensitive names); Google Drive is case-sensitive", () => {
    expect(mirrorBlockedReason(draft({ transform: "plain" }), "onedrive")).toBe(
      "On a OneDrive destination, mirror deletions need Encrypt with file and folder names encrypted: the server may treat A.txt and a.txt as one file.",
    );
    expect(mirrorBlockedReason(draft({ transform: "encrypt", encryptNames: false }), "onedrive")).toMatch(/OneDrive/);
    expect(mirrorBlockedReason(draft({ transform: "encrypt", encryptNames: true }), "onedrive")).toBeNull();
    expect(mirrorBlockedReason(draft({ transform: "plain" }), "gdrive")).toBeNull();
  });

  it("(Dropbox plan Task 8) mirrorBlockedReason: Dropbox ignores case like OneDrive; encrypted names are allowed", () => {
    expect(mirrorBlockedReason(draft({ transform: "plain" }), "dropbox")).toBe(
      "On a Dropbox destination, mirror deletions need Encrypt with file and folder names encrypted: the server may treat A.txt and a.txt as one file.",
    );
    expect(mirrorBlockedReason(draft({ transform: "encrypt", encryptNames: false }), "dropbox")).toMatch(/^On a Dropbox destination/);
    expect(mirrorBlockedReason(draft({ transform: "decrypt", encryptNames: true }), "dropbox")).toMatch(/Dropbox/);
    expect(mirrorBlockedReason(draft({ transform: "encrypt", encryptNames: true }), "dropbox")).toBeNull();
    expect(alwaysFoldsCase("dropbox")).toBe(true);
  });

  it("(pCloud plan Task 8) mirror with plain names is offered for a pCloud destination: pCloud tells A.txt and a.txt apart (measured, G8)", () => {
    for (const d of [draft({ transform: "plain" }), draft({ transform: "encrypt", encryptNames: false }), draft({ transform: "decrypt", encryptNames: true })]) {
      expect(mirrorBlockedReason(d, "pcloud"), d.transform).toBeNull();
    }
    expect(mayFoldCase("pcloud")).toBe(false);
    expect(alwaysFoldsCase("pcloud")).toBe(false);
    expect(Object.hasOwn(CASE_INSENSITIVE_DESTINATIONS, "pcloud")).toBe(false);
  });

  it("one list of destinations whose names may fold case serves the mirror rule (and the restore banner)", () => {
    expect(Object.keys(CASE_INSENSITIVE_DESTINATIONS).sort()).toEqual(["dropbox", "onedrive", "sftp", "webdav"]);
    for (const t of ["s3", "webdav", "sftp", "gdrive", "onedrive", "dropbox", "pcloud"] as const) {
      expect(mayFoldCase(t), t).toBe(mirrorBlockedReason(draft({ transform: "plain" }), t) !== null);
    }
    expect(mayFoldCase(undefined)).toBe(false);
  });

  it("mirrorUnsupportedText: the server's 400 is shown as the rule's one sentence, never a second wording", () => {
    const plain = draft({ transform: "plain" });
    expect(mirrorUnsupportedText(plain, "webdav")).toBe(mirrorBlockedReason(plain, "webdav"));
    expect(mirrorUnsupportedText(plain, "onedrive")).toBe(mirrorBlockedReason(plain, "onedrive"));
    // A destination the page does not know (e.g. the remotes list is stale): the rule in general words.
    expect(mirrorUnsupportedText(plain, undefined)).toBe(
      "On this destination, mirror deletions need Encrypt with file and folder names encrypted: the server may treat A.txt and a.txt as one file.",
    );
  });

  it("deletionNote: a Google Drive destination says deleted and pruned files go to the trash and still use storage", () => {
    expect(DRIVE_TRASH_NOTE).toBe("Deleted and pruned files go to the Drive trash and count against your storage until it is emptied.");
    expect(deletionNote("gdrive")).toBe(DRIVE_TRASH_NOTE);
    for (const t of ["s3", "webdav", "sftp", "onedrive", undefined] as const) expect(deletionNote(t)).toBeNull();
  });

  it("(Dropbox plan Task 8) deletionNote: a Dropbox destination says deleted and pruned files go to Dropbox's deleted files", () => {
    expect(DROPBOX_DELETED_NOTE).toBe(
      "Deleted and pruned files go to Dropbox's deleted files and can be restored there for as long as your plan keeps them.",
    );
    expect(deletionNote("dropbox")).toBe(DROPBOX_DELETED_NOTE);
  });

  it("(pCloud plan Task 8) deletionNote: a pCloud destination says deleted and pruned files go to pCloud's Trash", () => {
    expect(PCLOUD_DELETED_NOTE).toBe("Deleted and pruned files go to pCloud's Trash and can be restored there for as long as your plan keeps them.");
    expect(deletionNote("pcloud")).toBe(PCLOUD_DELETED_NOTE);
  });

  it("partSizeNote (plan 2026-11-22, R15): an S3-type destination with a part size over 96 MiB is told parts of 96 MiB are used; no other case", () => {
    expect(PART_SIZE_CAPPED_NOTE).toBe("The app sends this destination parts of at most 96 MiB, because Cloudflare limits a request to 100 MiB.");
    expect(partSizeNote({ type: "s3" }, 256)).toBe(PART_SIZE_CAPPED_NOTE);
    expect(partSizeNote({ type: "s3" }, 128)).toBe(PART_SIZE_CAPPED_NOTE);
    expect(partSizeNote({ type: "s3" }, 1024)).toBe(PART_SIZE_CAPPED_NOTE);
    expect(partSizeNote({ type: "s3" }, 97)).toBe(PART_SIZE_CAPPED_NOTE);
    for (const mib of [16, 32, 64, 96]) expect(partSizeNote({ type: "s3" }, mib), String(mib)).toBeNull();
    // Dropbox plan Task 8 (I6 of the first plan review): a Dropbox destination is capped as S3 is.
    for (const mib of [97, 128, 256, 1024]) expect(partSizeNote({ type: "dropbox" }, mib), `dropbox ${mib}`).toBe(PART_SIZE_CAPPED_NOTE);
    for (const mib of [16, 32, 64, 96]) expect(partSizeNote({ type: "dropbox" }, mib), `dropbox ${mib}`).toBeNull();
    // pCloud plan Task 8 (Task 6 built the parts): a pCloud destination is capped as Dropbox is.
    for (const mib of [97, 128, 256, 1024]) expect(partSizeNote({ type: "pcloud" }, mib), `pcloud ${mib}`).toBe(PART_SIZE_CAPPED_NOTE);
    for (const mib of [16, 32, 64, 96]) expect(partSizeNote({ type: "pcloud" }, mib), `pcloud ${mib}`).toBeNull();
    for (const t of ["webdav", "gdrive", "onedrive", "sftp"] as const) {
      for (const mib of [64, 256, 1024]) expect(partSizeNote({ type: t }, mib), `${t} ${mib}`).toBeNull();
    }
    for (const mib of [64, 256, 1024]) expect(partSizeNote(undefined, mib), `undefined ${mib}`).toBeNull();
    // The form's options and default are unchanged (R15): the note is all that changes.
    expect(PART_SIZES).toEqual([16, 32, 64, 128, 256, 512, 1024]);
    expect(emptyJobDraft("UTC").partSizeMib).toBe(256);
  });

  it("partSizeNote (plan 2026-12-04): an SFTP destination that takes whole files only is told the part size is not used; without the option, null", () => {
    expect(WHOLE_FILES_PART_NOTE).toBe("This destination takes whole files only: the part size is not used.");
    for (const mib of [16, 64, 96, 97, 256, 1024]) {
      expect(partSizeNote({ type: "sftp", wholeFiles: true }, mib), `on ${mib}`).toBe(WHOLE_FILES_PART_NOTE);
      expect(partSizeNote({ type: "sftp", wholeFiles: false }, mib), `off ${mib}`).toBeNull();
      expect(partSizeNote({ type: "sftp" }, mib), `absent ${mib}`).toBeNull();
    }
    // Only SFTP has the option: a stray flag on another type changes nothing.
    expect(partSizeNote({ type: "s3", wholeFiles: true }, 256)).toBe(PART_SIZE_CAPPED_NOTE);
    expect(partSizeNote({ type: "webdav", wholeFiles: true }, 256)).toBeNull();

    // From the remote list: `wholeFiles: true` in the config (stored only when true); anything else is off.
    const remote = (type: "sftp" | "s3", config: Record<string, unknown> | null) => ({ type, config });
    expect(partSizeDst(undefined)).toBeUndefined();
    expect(partSizeDst(remote("sftp", { host: "h", wholeFiles: true }))).toEqual({ type: "sftp", wholeFiles: true });
    expect(partSizeDst(remote("sftp", { host: "h" }))).toEqual({ type: "sftp", wholeFiles: false });
    expect(partSizeDst(remote("sftp", null))).toEqual({ type: "sftp", wholeFiles: false });
    expect(partSizeDst(remote("s3", { bucket: "b" }))).toEqual({ type: "s3", wholeFiles: false });
    expect(partSizeNote(partSizeDst(remote("sftp", { wholeFiles: true })), 256)).toBe(WHOLE_FILES_PART_NOTE);
    expect(partSizeNote(partSizeDst(remote("sftp", {})), 256)).toBeNull();
  });

  it("CONCURRENCY_HINT (plan 2026-11-23, R3 and R19; pCloud plan 10.4b; speed plan 2026-12-18 Q6): small files several at once whatever is set; fewer with pCloud as a source only (smallReads 4, smallWrites 6) and SFTP as a destination only (smallReads 6, smallWrites 4); only Dropbox as a destination follows the setting; 1 is one at a time", () => {
    expect(CONCURRENCY_HINT).toBe(
      "This number applies to files over 4 MiB. Smaller files are copied up to 6 at a time; fewer when the source or the destination is Google Drive, when the source is Dropbox or pCloud, or when the destination is SFTP or OneDrive, but never fewer than this number. To Dropbox, smaller files follow this number. With 1, everything is copied one file at a time.",
    );
  });

  it("canApproveLargeDeletion only for a mirror job whose latest run skipped for too_many with a count", () => {
    const tooMany = { mirrorState: "skipped:too_many", mirrorPending: 7 };
    expect(canApproveLargeDeletion({ mirror: true }, tooMany)).toBe(true);
    expect(canApproveLargeDeletion({ mirror: false }, tooMany)).toBe(false);
    expect(canApproveLargeDeletion({ mirror: true }, { mirrorState: "skipped:too_many", mirrorPending: null })).toBe(false);
    expect(canApproveLargeDeletion({ mirror: true }, { mirrorState: "skipped:too_many", mirrorPending: 0 })).toBe(false);
    expect(canApproveLargeDeletion({ mirror: true }, { mirrorState: "skipped:empty_scan", mirrorPending: null })).toBe(false);
    expect(canApproveLargeDeletion({ mirror: true }, { mirrorState: "go", mirrorPending: null })).toBe(false);
    expect(canApproveLargeDeletion({ mirror: true }, { mirrorState: null, mirrorPending: null })).toBe(false);
    expect(canApproveLargeDeletion({ mirror: true }, undefined)).toBe(false);
  });

  it("(review I-3) the approval request carries the count the confirmation shows", () => {
    const latest = { mirrorPending: 7 };
    const approval = largeDeletionApproval(latest);
    expect(approval).toEqual({ allowLargeDeletion: true, approvedCount: 7 });
    expect(approveDeletionLabel(approval!.approvedCount)).toBe("Delete up to 7 files");
    for (const mirrorPending of [null, 0, -1, 1.5]) expect(largeDeletionApproval({ mirrorPending }), String(mirrorPending)).toBeNull();
    expect(largeDeletionApproval(undefined)).toBeNull();
  });

  it("(review I-3) the large-deletion confirmation names the count being approved", () => {
    expect(approveDeletionLabel(7)).toBe("Delete up to 7 files");
    expect(approveDeletionLabel(1)).toBe("Delete up to 1 file");
    expect(approveDeletionLabel(12345)).toBe("Delete up to 12,345 files");
  });

  it("globError refuses ../x and a/./b, accepts a..b and **/*.jpg", () => {
    const SEGMENTS = "Patterns must not contain . or .. segments";
    expect(validateJobDraft(draft({ includeGlob: "../x" })).includeGlob).toBe(SEGMENTS);
    expect(validateJobDraft(draft({ excludeGlob: "a/./b" })).excludeGlob).toBe(SEGMENTS);
    expect(validateJobDraft(draft({ excludeGlob: "*.tmp, x/.." })).excludeGlob).toBe(SEGMENTS);
    // A leading ./ keeps its own, more helpful message.
    expect(validateJobDraft(draft({ includeGlob: "./a" })).includeGlob).toMatch(/leading/);
    expect(validateJobDraft(draft({ includeGlob: "a..b, **/*.jpg", excludeGlob: ".hidden/**, **/..cache/*" }))).toEqual({});
  });

  it("fieldOfJobError maps mirror_unsupported to the mirror input", () => {
    expect(
      fieldOfJobError("mirror_unsupported", "Mirror deletions on this destination need encrypted names (it may treat A.txt and a.txt as one file)"),
    ).toBe("mirror");
    expect(fieldOfJobError("invalid_job", "KeepVersions must be an integer from 0 to 100")).toBe("keepVersions");
    expect(fieldOfJobError("invalid_job", "KeepVersionDays must be an integer from 1 to 3650")).toBe("keepVersionDays");
    expect(fieldOfJobError("invalid_job", "Mirror must be true or false")).toBe("mirror");
    expect(fieldOfJobError("invalid_glob", "IncludeGlob: patterns must not contain . or .. segments")).toBe("includeGlob");
    expect(fieldOfJobError("job_changed", "The job was changed elsewhere — reload it")).toBeUndefined();
  });

  it("updateRequest always carries ifUpdatedAt: the full edit and the schedule-only edit", () => {
    const full = updateRequest(draft({ mirror: true }), false, 1234);
    expect(full).toEqual({ ...jobRequest(draft({ mirror: true })), ifUpdatedAt: 1234 });
    const locked = updateRequest(draft({ enabled: false }), true, 99);
    expect(locked).toEqual({ schedule: { cron: "0 2 * * *", tz: "Asia/Calcutta" }, enabled: false, notifyOnSuccess: false, ifUpdatedAt: 99 });
    expect(Object.hasOwn(updateRequest(draft(), false, 0), "ifUpdatedAt")).toBe(true);
    expect(updateRequest(draft(), true, 0).ifUpdatedAt).toBe(0);
  });
});

describe("a new job's destination folder", () => {
  /** A new job's draft with both remotes chosen and this destination folder. */
  const withDst = (dstPath: string): JobDraft => ({ ...emptyJobDraft("UTC"), name: "x", srcRemoteId: "a", dstRemoteId: "b", dstPath });
  const utf8Length = (s: string) => new TextEncoder().encode(s).length;

  it("folderFromJobName makes the job's name a folder name every storage type accepts (Ruling R12)", () => {
    const cases: [string, string][] = [
      ["Onedrive backup", "Onedrive backup"],
      ["  Photos  2024 ", "Photos 2024"],
      ['a/b\\c:d*e?f"g<h>i|j', "a-b-c-d-e-f-g-h-i-j"],
      ["tab\there", "tab-here"],
      ["line\nbreak", "line-break"],
      ["...", ""],
      [".", ""],
      ["..", ""],
      ["   ", ""],
      ["", ""],
      [" .hidden. ", "hidden"],
      [". . a . .", "a"],
      ["a".repeat(150), "a".repeat(100)],
      // 101 code points: the cut leaves a trailing space, which goes.
      [`${"a".repeat(99)} b`, "a".repeat(99)],
      [`${"a".repeat(98)}.. b`, "a".repeat(98)],
    ];
    for (const [name, folder] of cases) {
      expect(folderFromJobName(name), JSON.stringify(name)).toBe(folder);
    }
    // 100 emoji: at most 200 UTF-8 bytes, never half of a surrogate pair.
    const emoji = folderFromJobName("😀".repeat(100));
    expect(utf8Length(emoji)).toBeLessThanOrEqual(200);
    expect(emoji).toBe("😀".repeat(50));
    expect(new TextDecoder().decode(new TextEncoder().encode(emoji))).toBe(emoji);
    // Mixed widths: the byte cut drops whole code points from the end.
    const mixed = folderFromJobName(`${"é".repeat(99)}😀`);
    expect(utf8Length(mixed)).toBeLessThanOrEqual(200);
    expect(new TextDecoder().decode(new TextEncoder().encode(mixed))).toBe(mixed);
    expect(Array.from(mixed).length).toBeLessThanOrEqual(100);
    // Every result passes the form's own folder check.
    for (const name of [...cases.map(([n]) => n), "😀".repeat(100), `${"é".repeat(99)}😀`, "a/../b", "/./", "\u0000\u001f\u007f"]) {
      expect(validateJobDraft(withDst(folderFromJobName(name)))["dstPath"], JSON.stringify(name)).toBeUndefined();
    }
  });

  it("followJobName: the name moves the folder until the folder is changed in any way (Ruling R13)", () => {
    expect(followJobName({ name: "Photos" }, true)).toEqual({ patch: { name: "Photos", dstPath: "Photos" }, following: true });
    expect(followJobName({ name: "a/b" }, true)).toEqual({ patch: { name: "a/b", dstPath: "a-b" }, following: true });
    expect(followJobName({ name: "" }, true)).toEqual({ patch: { name: "", dstPath: "" }, following: true });
    // Typed, cleared or picked with Browse: following ends, the patch is the user's own.
    expect(followJobName({ dstPath: "x" }, true)).toEqual({ patch: { dstPath: "x" }, following: false });
    expect(followJobName({ dstPath: "" }, true)).toEqual({ patch: { dstPath: "" }, following: false });
    expect(followJobName({ name: "A", dstPath: "x" }, true)).toEqual({ patch: { name: "A", dstPath: "x" }, following: false });
    // Once ended, for good: a name no longer brings a folder.
    const after = followJobName({ name: "A" }, false);
    expect(after).toEqual({ patch: { name: "A" }, following: false });
    expect(Object.hasOwn(after.patch, "dstPath")).toBe(false);
    expect(followJobName({ dstPath: "" }, false)).toEqual({ patch: { dstPath: "" }, following: false });
    // Other fields neither move the folder nor end following.
    const other = followJobName({ kind: "backup" }, true);
    expect(other).toEqual({ patch: { kind: "backup" }, following: true });
    expect(Object.hasOwn(other.patch, "dstPath")).toBe(false);
    expect(followJobName({ srcPath: "photos" }, true)).toEqual({ patch: { srcPath: "photos" }, following: true });
  });

  it("the top of the remote is warned about, with the owner's text", () => {
    expect(DST_ROOT_WARNING).toBe(
      "This backs up into the top of the remote, next to everything already there. A folder of its own keeps this backup separate and easier to browse and restore.",
    );
    for (const dstPath of ["", "/", "  //  ", " "]) {
      expect(dstRootWarning({ dstRemoteId: "b", dstPath }), JSON.stringify(dstPath)).toBe(DST_ROOT_WARNING);
    }
    expect(dstRootWarning({ dstRemoteId: "", dstPath: "" })).toBeNull();
    expect(dstRootWarning({ dstRemoteId: "b", dstPath: "Photos" })).toBeNull();
    expect(dstRootWarning({ dstRemoteId: "b", dstPath: "/Photos/" })).toBeNull();
  });

  it("jobsSharingDst finds the other jobs that write to the same remote and folder (Ruling R15)", () => {
    const jobs = [
      { id: "j1", name: "Photos", dstRemoteId: "r2", dstPath: "Photos" },
      { id: "j2", name: "Elsewhere", dstRemoteId: "r3", dstPath: "Photos" },
      { id: "j3", name: "Nested", dstRemoteId: "r2", dstPath: "Photos/2024" },
      { id: "j4", name: "Top", dstRemoteId: "r2", dstPath: "" },
      { id: "j5", name: "Also photos", dstRemoteId: "r2", dstPath: "Photos" },
    ];
    expect(jobsSharingDst({ dstRemoteId: "r2", dstPath: "/Photos/" }, jobs, undefined, "s3")).toEqual(["Photos", "Also photos"]);
    expect(jobsSharingDst({ dstRemoteId: "r2", dstPath: " Photos " }, jobs, undefined, "s3")).toEqual(["Photos", "Also photos"]);
    // The job itself is left out.
    expect(jobsSharingDst({ dstRemoteId: "r2", dstPath: "Photos" }, jobs, "j1", "s3")).toEqual(["Also photos"]);
    // Another remote, or a folder inside another job's folder: nothing.
    expect(jobsSharingDst({ dstRemoteId: "r9", dstPath: "Photos" }, jobs, undefined, "s3")).toEqual([]);
    expect(jobsSharingDst({ dstRemoteId: "r2", dstPath: "Photos/2024/x" }, jobs, undefined, "s3")).toEqual([]);
    // Letter case: only where the destination may fold it.
    for (const type of ["s3", "gdrive"] as const) {
      expect(jobsSharingDst({ dstRemoteId: "r2", dstPath: "photos" }, jobs, undefined, type), type).toEqual([]);
    }
    for (const type of ["onedrive", "webdav", "sftp"] as const) {
      expect(jobsSharingDst({ dstRemoteId: "r2", dstPath: "photos" }, jobs, undefined, type), type).toEqual(["Photos", "Also photos"]);
    }
    expect(jobsSharingDst({ dstRemoteId: "r2", dstPath: "photos" }, jobs, undefined, undefined)).toEqual([]);
    // The top against the top.
    expect(jobsSharingDst({ dstRemoteId: "r2", dstPath: "/" }, jobs, undefined, "s3")).toEqual(["Top"]);
    // No remote chosen: nothing, also against a job whose remote id is somehow empty.
    expect(jobsSharingDst({ dstRemoteId: "", dstPath: "Photos" }, [...jobs, { id: "j6", name: "Blank", dstRemoteId: "", dstPath: "Photos" }], undefined, "s3")).toEqual([]);
    // The list's order.
    expect(jobsSharingDst({ dstRemoteId: "r2", dstPath: "Photos" }, [...jobs].reverse(), undefined, "s3")).toEqual(["Also photos", "Photos"]);
  });

  it("dstSharedWarning names the jobs, never a path", () => {
    expect(dstSharedWarning([])).toBeNull();
    expect(dstSharedWarning(["Photos"])).toBe("Another job, Photos, writes to this folder. Give each job its own folder.");
    expect(dstSharedWarning(["Photos", "Music"])).toBe("Other jobs, Photos and Music, write to this folder. Give each job its own folder.");
    expect(dstSharedWarning(["Photos", "Music", "Docs", "Mail"])).toBe(
      "Other jobs, Photos, Music and 2 more, write to this folder. Give each job its own folder.",
    );
    expect(dstSharedWarning(["Photos", "Music", "Docs"])).toBe(
      "Other jobs, Photos, Music and 1 more, write to this folder. Give each job its own folder.",
    );
  });

  it("the drafts are unchanged: the pre-fill lives in the editor's edits", () => {
    expect(emptyJobDraft("UTC").dstPath).toBe("");
    expect(draftFromJob(JOB).dstPath).toBe(JOB.dstPath);
    expect(draftFromJob({ ...JOB, name: "Something else", dstPath: "" }).dstPath).toBe("");
  });
});
