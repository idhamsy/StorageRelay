import { describe, expect, it } from "vitest";
import { HOST_KEY_CHANGED } from "../../shared/run-errors.js";
import type { Run } from "../../web/src/run-types.js";
import {
  canRetryFailed,
  copyGapLabel,
  ETA_MIN_SPAN_MS,
  ETA_WINDOW_MS,
  nextEtaWindow,
  RATE_WINDOW_MS,
  type EtaWindow,
  type Rate,
  formatBytes,
  formatDuration,
  percentOf,
  phaseSteps,
  nextSamples,
  nextVerifyMark,
  progressView,
  rateFromSamples,
  HOST_KEY_INTERCEPT_WARNING,
  runErrorHint,
  runStatusView,
  runTimeLine,
  runTook,
  SMALL_FILE_BYTES,
  SPEED_HINT,
  type RunProgress,
  type RunTimes,
  type Sample,
  type VerifyMark,
  VERIFY_MARK_MAX_GAP_MS,
  VERIFY_TIMED_MIN_BATCHES,
  verifyPaceLine,
} from "../../web/src/progress.js";
import { VERIFY_FULL_BYTES, VERIFY_FULL_FILES, VERIFY_QUICK_PAGE } from "../../shared/verify-limits.js";

/** The Run page's source, as text (inlined by Vite at test time). */
const runPage = Object.values(
  import.meta.glob("../../web/src/pages/Run.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>,
)[0];

/** The Jobs page's source, as text. */
const jobsPage = Object.values(
  import.meta.glob("../../web/src/pages/Jobs.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>,
)[0];

/** The verify engine's source, as text. */
const verifyEngine = Object.values(
  import.meta.glob("../../src/engine/verify.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>,
)[0];

const T0 = Date.UTC(2026, 10, 9, 12, 0, 0);

/** A mark's first three fields, which answer exactly what they answered before plan 2026-11-29-pcloud-api 10.9 added the watched batches. */
const core = (m: VerifyMark | null) => (m === null ? null : { amount: m.amount, at: m.at, seenAt: m.seenAt });

function run(patch: Partial<RunProgress> = {}): RunProgress {
  return {
    status: "transferring",
    filesTotal: 0,
    filesDone: 0,
    filesSkipped: 0,
    filesFailed: 0,
    filesDeleted: 0,
    bytesTotal: 0,
    bytesDone: 0,
    startedAt: T0,
    endedAt: null,
    ...patch,
  };
}

describe("progressView", () => {
  /** A measured rate, as rateFromSamples returns it. */
  const rate = (bytesPerSec: number | null, filesPerSec: number | null = null) => ({ bytesPerSec, filesPerSec });

  it("zero totals: 0 % and no ETA", () => {
    const v = progressView(run(), T0 + 60_000);
    expect(v.percent).toBe(0);
    expect(v.etaSeconds).toBeNull();
    expect(v.etaText).toBeNull();
    expect(v.speedText).toBeNull();
    expect(v.terminal).toBe(false);
    expect(v.filesLine).toBe("0 / 0");
    expect(v.bytesLine).toBe("0 B");
    expect(v.deleted).toBeNull();
  });

  it("progressView shows '3 deleted at the destination' only when files were deleted; percentOf ignores filesDeleted", () => {
    const base = { status: "finalizing" as const, filesTotal: 10, filesDone: 4, filesSkipped: 1, filesFailed: 1 };
    expect(progressView(run(base), T0).deleted).toBeNull();
    const v = progressView(run({ ...base, filesDeleted: 3 }), T0);
    // Gate A (Dropbox plan, FINDING 1): it says where, so it is never read as source files deleted.
    expect(v.deleted).toBe("3 deleted at the destination");
    // A successful deletion is only shown as "N deleted at the destination": not handled, not in the percent.
    expect(v.filesLine).toBe("6 / 10");
    expect(v.percent).toBe(60);
    expect(percentOf(run({ ...base, filesDeleted: 3 }))).toBe(percentOf(run(base)));
    expect(progressView(run({ ...base, filesDeleted: 1234 }), T0).deleted).toBe("1,234 deleted at the destination");
  });

  it("half the bytes at 100 MB/s: 50 % and about 10 s left", () => {
    const v = progressView(run({ filesTotal: 4, filesDone: 2, bytesTotal: 2_000_000_000, bytesDone: 1_000_000_000 }), T0, rate(100_000_000));
    expect(v.percent).toBe(50);
    expect(v.etaSeconds).toBeCloseTo(10, 5);
    expect(v.etaText).toBe("about 10 s left");
    expect(v.filesLine).toBe("2 / 4");
    expect(v.bytesLine).toBe("1.0 / 2.0 GB");
    expect(v.speedText).toBe("100 MB/s");
  });

  it("no speed or ETA without a measured rate, or outside the transfer phase", () => {
    const half = { bytesTotal: 100, bytesDone: 50 };
    expect(progressView(run(half), T0 + 60_000).etaText).toBeNull();
    expect(progressView(run(half), T0 + 60_000).speedText).toBeNull();
    expect(progressView(run(half), T0, null).etaText).toBeNull();
    expect(progressView(run(half), T0, rate(null)).etaText).toBeNull();
    expect(progressView(run({ ...half, status: "scanning" }), T0, rate(10)).etaText).toBeNull();
    expect(progressView(run({ ...half, status: "scanning" }), T0, rate(10)).speedText).toBeNull();
  });

  it("a terminal run: terminal, no speed or ETA, and 100 % when it succeeded", () => {
    const ok = progressView(run({ status: "succeeded", bytesTotal: 10, bytesDone: 10, endedAt: T0 + 20_000 }), T0 + 60_000, rate(5));
    expect(ok.terminal).toBe(true);
    expect(ok.etaText).toBeNull();
    expect(ok.speedText).toBeNull();
    expect(ok.percent).toBe(100);

    const withErrors = progressView(run({ status: "succeeded_with_errors", bytesTotal: 10, bytesDone: 4 }), T0 + 60_000);
    expect(withErrors.percent).toBe(100);
    expect(withErrors.terminal).toBe(true);

    for (const status of ["failed", "cancelled"] as const) {
      const v = progressView(run({ status, bytesTotal: 10, bytesDone: 4 }), T0 + 60_000, rate(1));
      expect(v.terminal, status).toBe(true);
      expect(v.etaText, status).toBeNull();
      expect(v.speedText, status).toBeNull();
      expect(v.percent, status).toBe(40);
    }
    expect(progressView(run({ status: "cancelling" }), T0).terminal).toBe(false);
  });

  it("files-only progress when bytesTotal is 0 (handled = done + skipped + failed)", () => {
    const v = progressView(run({ filesTotal: 8, filesDone: 2, filesSkipped: 1, filesFailed: 1 }), T0, rate(null, 0.2));
    expect(v.percent).toBe(50);
    expect(v.filesLine).toBe("4 / 8");
    expect(v.etaSeconds).toBeCloseTo(20, 5);
    expect(v.etaText).toBe("about 20 s left");
    // Files with no bytes: the file rate is the speed (0.2 files/s = 12 files/min).
    expect(v.speedText).toBe("12 files/min");
    expect(v.speedHint).toBe(SPEED_HINT);
  });

  it("rounds percent down and never past 100", () => {
    expect(progressView(run({ bytesTotal: 3, bytesDone: 2 }), T0).percent).toBe(66);
    expect(progressView(run({ bytesTotal: 3, bytesDone: 5 }), T0).percent).toBe(100);
  });

  it("formats longer ETAs in minutes and hours, and a large count with separators", () => {
    expect(progressView(run({ bytesTotal: 100_000, bytesDone: 1_000 }), T0, rate(1000 / 60)).etaText).toBe("about 1 h 39 min left");
    expect(progressView(run({ bytesTotal: 100, bytesDone: 25 }), T0, rate(25 / 60)).etaText).toBe("about 3 min left");
    expect(progressView(run({ bytesTotal: 1000, bytesDone: 999 }), T0, rate(999 / 60)).etaText).toBe("less than 5 s left");
    expect(progressView(run({ filesTotal: 1284, filesDone: 796 }), T0).filesLine).toBe("796 / 1,284");
  });
});

describe("progressView for many small files", () => {
  const transferring = (o: Partial<RunProgress>): RunProgress => run({ status: "transferring", ...o });

  it("the owner's run: 3,360 small files left at 31 files a minute reads about 1 h 48 min, whatever the byte rate", () => {
    const owners = transferring({ filesTotal: 5854, filesDone: 2320, filesSkipped: 173, filesFailed: 1, bytesTotal: 1_473_800_000, bytesDone: 1_340_800_000 });
    const v = progressView(owners, 0, { bytesPerSec: 3600, filesPerSec: 31 / 60 });
    expect(v.etaText).toBe("about 1 h 48 min left");
    expect(v.speedText).toBe("31 files/min · 3.6 kB/s");
    expect(v.speedHint).toBe(SPEED_HINT);
    expect(v.percent).toBe(90);
  });

  it("a large file still pending does not turn minutes into hours while small files finish", () => {
    // The same run with the 704 MB file pending: by bytes it would read about 64 h.
    const owners = transferring({ filesTotal: 5854, filesDone: 2320, filesSkipped: 173, filesFailed: 0, bytesTotal: 2_177_800_000, bytesDone: 1_340_800_000 });
    const v = progressView(owners, 0, { bytesPerSec: 3600, filesPerSec: 31 / 60 });
    expect(v.etaText).toBe("about 1 h 48 min left");
    expect(v.speedText).toBe("31 files/min · 3.6 kB/s");
  });

  it("small files finishing beside a large file in parts: the larger of the two estimates", () => {
    const mixed = transferring({ filesTotal: 4000, filesDone: 640, bytesTotal: 2_000_000_000, bytesDone: 1_367_000_000 });
    const v = progressView(mixed, 0, { bytesPerSec: 18_000_000, filesPerSec: 0.5 });
    expect(v.etaText).toBe("about 1 h 52 min left"); // 3360 / 0.5 s, not 633 MB / 18 MB/s
    expect(v.speedText).toBe("18 MB/s");
    expect(v.speedHint).toBeNull();
  });

  it("large files: both estimates agree and Speed shows bytes only", () => {
    const large = transferring({ filesTotal: 20, filesDone: 10, bytesTotal: 20e9, bytesDone: 10e9 });
    const v = progressView(large, 0, { bytesPerSec: 50e6, filesPerSec: 0.05 });
    expect(v.etaText).toBe("about 3 min left");
    expect(v.speedText).toBe("50 MB/s");
    expect(v.speedHint).toBeNull();
    // Files averaging exactly SMALL_FILE_BYTES are not small files.
    const atLimit = progressView(large, 0, { bytesPerSec: SMALL_FILE_BYTES, filesPerSec: 1 });
    expect(atLimit.speedText).toBe("1.0 MB/s");
    expect(atLimit.speedHint).toBeNull();
  });

  it("under 10 files a minute shows one decimal; zero-byte files show the file rate alone", () => {
    const some = transferring({ filesTotal: 1000, filesDone: 100, bytesTotal: 10_000_000, bytesDone: 1_000_000 });
    expect(progressView(some, 0, { bytesPerSec: 500, filesPerSec: 0.05 }).speedText).toBe("3.0 files/min · 500 B/s");
    const empty = progressView(transferring({ filesTotal: 1000, filesDone: 100 }), 0, { bytesPerSec: null, filesPerSec: 2 });
    expect(empty.speedText).toBe("120 files/min");
    expect(empty.speedHint).toBe(SPEED_HINT);
  });

  it("9.96 files a minute rounds to a whole 10, not “10.0”", () => {
    const some = transferring({ filesTotal: 1000, filesDone: 100 });
    expect(progressView(some, 0, { bytesPerSec: null, filesPerSec: 9.96 / 60 }).speedText).toBe("10 files/min");
    expect(progressView(some, 0, { bytesPerSec: null, filesPerSec: 9.94 / 60 }).speedText).toBe("9.9 files/min");
  });

  it("a file rate of 0 is no file rate: Speed shows the byte rate alone, with no hint", () => {
    const some = transferring({ filesTotal: 1000, filesDone: 100, bytesTotal: 10_000_000, bytesDone: 1_000_000 });
    const v = progressView(some, 0, { bytesPerSec: 500, filesPerSec: 0 });
    expect(v.speedText).toBe("500 B/s");
    expect(v.speedHint).toBeNull();
    expect(v.etaText).toBe("about 5 h left"); // 9 MB left at 500 B/s
    const none = progressView(some, 0, { bytesPerSec: null, filesPerSec: 0 });
    expect(none.speedText).toBeNull();
    expect(none.speedHint).toBeNull();
    expect(none.etaText).toBeNull();
  });

  it("the Run page shows the hint on its own line in plain weight", () => {
    const source = runPage ?? "";
    expect(source).toContain('<span className="run-speed-hint muted small">{v.speedHint}</span>');
    expect(source).not.toMatch(/<br \/>\s*<span className="[^"]*">\{v\.speedHint\}/);
    // The stylesheet half of this check is in test/node/run-css.test.ts: in this project every
    // .css import, `?raw` included, comes back empty.
  });

  it("38 files a minute of 3 kB files", () => {
    const some = transferring({ filesTotal: 1000, filesDone: 100, bytesTotal: 3_000_000, bytesDone: 300_000 });
    const v = progressView(some, 0, { bytesPerSec: 2200, filesPerSec: 38 / 60 });
    expect(v.speedText).toBe("38 files/min · 2.2 kB/s");
    expect(v.speedHint).toBe(SPEED_HINT);
  });
});

describe("rate from poll samples", () => {
  const GB = 1_000_000_000;
  const MB = 1_000_000;
  const transferring = (bytesDone: number, files = 0) =>
    run({ status: "transferring", bytesTotal: 100 * GB, bytesDone, filesTotal: 1000, filesDone: files });

  it("a run that skipped 90 % of its bytes up front reports the copy rate, not the skip credit", () => {
    // Plan time credited 90 GB of unchanged files to bytesDone before the transfer started.
    let samples: Sample[] = [];
    for (let s = 0; s <= 10; s += 2) samples = nextSamples(samples, transferring(90 * GB + s * 10 * MB), T0 + s * 1000);
    const r = rateFromSamples(samples);
    expect(r.bytesPerSec).toBeCloseTo(10 * MB, 0);
    const v = progressView(transferring(90 * GB + 100 * MB), T0 + 10_000, r);
    expect(v.speedText).toBe("10 MB/s");
    // (100 GB − 90.1 GB) at 10 MB/s = 990 s
    expect(v.etaSeconds).toBeCloseTo(990, 0);
    expect(v.etaText).toBe("about 17 min left");
  });

  it("no rate until the samples span 5 s, or when nothing moved", () => {
    let samples: Sample[] = [];
    samples = nextSamples(samples, transferring(GB), T0);
    samples = nextSamples(samples, transferring(GB + MB), T0 + 4_000);
    expect(rateFromSamples(samples)).toEqual({ bytesPerSec: null, filesPerSec: null });
    samples = nextSamples(samples, transferring(GB + MB), T0 + 6_000);
    expect(rateFromSamples(samples).bytesPerSec).toBeCloseTo(MB / 6, 3);
    const still = nextSamples(nextSamples([], transferring(GB), T0), transferring(GB), T0 + 10_000);
    expect(rateFromSamples(still)).toEqual({ bytesPerSec: null, filesPerSec: null });
  });

  it("only transferring samples count: any other status starts over", () => {
    let samples = nextSamples([], run({ status: "planning", bytesTotal: 10, bytesDone: 9 }), T0);
    expect(samples).toEqual([]);
    samples = nextSamples(samples, transferring(GB), T0 + 1_000);
    samples = nextSamples(samples, transferring(2 * GB), T0 + 7_000);
    expect(samples).toHaveLength(2);
    expect(nextSamples(samples, run({ status: "finalizing" }), T0 + 9_000)).toEqual([]);
    expect(nextSamples(samples, run({ status: "succeeded" }), T0 + 9_000)).toEqual([]);
  });

  it("starts over when bytes_done goes down (a multipart file restarted)", () => {
    let samples: Sample[] = [];
    for (let s = 0; s <= 10; s += 2) samples = nextSamples(samples, transferring(2 * GB + s * 10 * MB), T0 + s * 1000);
    expect(samples).toHaveLength(6);
    // The restart rolls 80 MB back: the old samples would read no speed for up to 30 s.
    samples = nextSamples(samples, transferring(2 * GB + 20 * MB), T0 + 12_000);
    expect(samples).toEqual([{ t: T0 + 12_000, bytes: 2 * GB + 20 * MB, files: 0 }]);
    expect(rateFromSamples(samples)).toEqual({ bytesPerSec: null, filesPerSec: null });
    for (let s = 14; s <= 18; s += 2) samples = nextSamples(samples, transferring(2 * GB + 20 * MB + (s - 12) * 10 * MB), T0 + s * 1000);
    expect(rateFromSamples(samples).bytesPerSec).toBeCloseTo(10 * MB, 0);
  });

  it("keeps a sliding window of about 30 s", () => {
    let samples: Sample[] = [];
    // 1 MB/s for a minute, then 5 MB/s for 40 s: the window only sees the recent rate.
    let bytes = GB;
    for (let s = 0; s <= 60; s += 2) {
      samples = nextSamples(samples, transferring(bytes), T0 + s * 1000);
      bytes += 2 * MB;
    }
    for (let s = 62; s <= 100; s += 2) {
      bytes += 10 * MB;
      samples = nextSamples(samples, transferring(bytes), T0 + s * 1000);
    }
    expect(samples[0]!.t).toBeGreaterThanOrEqual(T0 + 70_000);
    expect(rateFromSamples(samples).bytesPerSec).toBeCloseTo(5 * MB, -3);
  });

  it("measures files per second for the files-only ETA", () => {
    let samples: Sample[] = [];
    samples = nextSamples(samples, transferring(0, 10), T0);
    samples = nextSamples(samples, transferring(0, 20), T0 + 10_000);
    expect(rateFromSamples(samples)).toEqual({ bytesPerSec: null, filesPerSec: 1 });
  });
});

describe("formatBytes", () => {
  it("uses decimal units with one decimal under 10", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(999)).toBe("999 B");
    expect(formatBytes(1000)).toBe("1.0 kB");
    expect(formatBytes(1_500_000)).toBe("1.5 MB");
    expect(formatBytes(18_000_000)).toBe("18 MB");
    expect(formatBytes(3_200_000_000)).toBe("3.2 GB");
    expect(formatBytes(999_960)).toBe("1.0 MB");
    expect(formatBytes(2.5e15)).toBe("2.5 PB");
  });
});

describe("phaseSteps", () => {
  it("marks the phases done, current and to do", () => {
    expect(phaseSteps("queued")?.map((s) => s.state)).toEqual(["todo", "todo", "todo", "todo"]);
    expect(phaseSteps("scanning")?.map((s) => s.state)).toEqual(["current", "todo", "todo", "todo"]);
    expect(phaseSteps("planning")?.map((s) => s.state)).toEqual(["done", "current", "todo", "todo"]);
    expect(phaseSteps("transferring")?.map((s) => [s.label, s.state])).toEqual([
      ["Scan", "done"],
      ["Plan", "done"],
      ["Transfer", "current"],
      ["Finalize", "todo"],
    ]);
    expect(phaseSteps("finalizing")?.map((s) => s.state)).toEqual(["done", "done", "done", "current"]);
    expect(phaseSteps("succeeded")?.map((s) => s.state)).toEqual(["done", "done", "done", "done"]);
    expect(phaseSteps("succeeded_with_errors")?.map((s) => s.state)).toEqual(["done", "done", "done", "done"]);
  });

  it("is null when the phase reached is unknown (failed, cancelling, cancelled)", () => {
    expect(phaseSteps("failed")).toBeNull();
    expect(phaseSteps("cancelling")).toBeNull();
    expect(phaseSteps("cancelled")).toBeNull();
  });
});

describe("phaseSteps for a verify run", () => {
  it("phaseSteps for a verify run has two steps and never names Scan or Transfer", () => {
    const verify = (status: Run["status"]) => phaseSteps({ status, kind: "verify" });
    expect(verify("queued")?.map((s) => [s.label, s.state])).toEqual([
      ["Check", "todo"],
      ["Finish", "todo"],
    ]);
    expect(verify("transferring")?.map((s) => [s.label, s.state])).toEqual([
      ["Check", "current"],
      ["Finish", "todo"],
    ]);
    expect(verify("finalizing")?.map((s) => s.state)).toEqual(["done", "current"]);
    expect(verify("succeeded")?.map((s) => s.state)).toEqual(["done", "done"]);
    expect(verify("succeeded_with_errors")?.map((s) => s.state)).toEqual(["done", "done"]);
    for (const status of ["queued", "transferring", "finalizing", "succeeded"] as const) {
      const labels = (verify(status) ?? []).map((s) => s.label).join(" ");
      expect(labels, status).not.toMatch(/scan|plan|transfer/i);
    }
    expect(verify("failed")).toBeNull();
    expect(verify("cancelled")).toBeNull();
    // A transfer run (given as a run or as a status) keeps its four phases.
    expect(phaseSteps({ status: "transferring", kind: "transfer" })?.map((s) => s.label)).toEqual(["Scan", "Plan", "Transfer", "Finalize"]);
    expect(phaseSteps("transferring")?.map((s) => s.label)).toEqual(["Scan", "Plan", "Transfer", "Finalize"]);
  });
});

describe("runStatusView", () => {
  it("labels each status with a chip tone", () => {
    expect(runStatusView({ status: "transferring", filesFailed: 0 })).toEqual({ label: "Transferring", tone: "info", active: true });
    expect(runStatusView({ status: "queued", filesFailed: 0 })).toEqual({ label: "Queued", tone: "info", active: true });
    expect(runStatusView({ status: "cancelling", filesFailed: 0 })).toEqual({ label: "Cancelling", tone: "warn", active: true });
    expect(runStatusView({ status: "succeeded", filesFailed: 0 })).toEqual({ label: "Succeeded", tone: "ok", active: false });
    expect(runStatusView({ status: "succeeded_with_errors", filesFailed: 2 })).toEqual({
      label: "Succeeded with 2 errors",
      tone: "warn",
      active: false,
    });
    expect(runStatusView({ status: "succeeded_with_errors", filesFailed: 1 }).label).toBe("Succeeded with 1 error");
    expect(runStatusView({ status: "failed", filesFailed: 0 })).toEqual({ label: "Failed", tone: "danger", active: false });
    expect(runStatusView({ status: "cancelled", filesFailed: 0 })).toEqual({ label: "Cancelled", tone: "neutral", active: false });
  });

  const finished = (patch: { filesDone?: number; filesSkipped?: number; filesFailed: number }) =>
    runStatusView({ kind: "transfer", status: "succeeded_with_errors", ...patch });

  it("a transfer run where every file failed reads 'Nothing copied: 4 errors' in the danger tone, and '1 error' for one", () => {
    expect(finished({ filesDone: 0, filesSkipped: 0, filesFailed: 4 })).toEqual({ label: "Nothing copied: 4 errors", tone: "danger", active: false });
    expect(finished({ filesDone: 0, filesSkipped: 0, filesFailed: 1 })).toEqual({ label: "Nothing copied: 1 error", tone: "danger", active: false });
    expect(finished({ filesDone: 0, filesSkipped: 0, filesFailed: 1234 }).label).toBe("Nothing copied: 1,234 errors");
    // A run without a kind is a transfer run; no filesSkipped reads as none skipped.
    expect(runStatusView({ status: "succeeded_with_errors", filesDone: 0, filesFailed: 2 })).toEqual({
      label: "Nothing copied: 2 errors",
      tone: "danger",
      active: false,
    });
  });

  it("a run with failed files and at least one copied or unchanged file still reads 'Succeeded with N errors' (warn)", () => {
    expect(finished({ filesDone: 1, filesSkipped: 0, filesFailed: 3 })).toEqual({ label: "Succeeded with 3 errors", tone: "warn", active: false });
    expect(finished({ filesDone: 0, filesSkipped: 1, filesFailed: 3 })).toEqual({ label: "Succeeded with 3 errors", tone: "warn", active: false });
    // No failed file: the status's own label, as before.
    expect(finished({ filesDone: 0, filesSkipped: 0, filesFailed: 0 })).toEqual({ label: "Succeeded with errors", tone: "warn", active: false });
  });

  it("a status input without filesDone keeps the old label", () => {
    expect(runStatusView({ status: "succeeded_with_errors", filesFailed: 4 })).toEqual({ label: "Succeeded with 4 errors", tone: "warn", active: false });
    expect(runStatusView({ status: "succeeded_with_errors", filesFailed: 4, filesSkipped: 0 })).toEqual({
      label: "Succeeded with 4 errors",
      tone: "warn",
      active: false,
    });
  });

  it("a verify run's labels are unchanged by the rule", () => {
    expect(runStatusView({ kind: "verify", status: "succeeded_with_errors", filesDone: 0, filesSkipped: 0, filesFailed: 2 })).toEqual({
      label: "Problems found: 2",
      tone: "danger",
      active: false,
    });
    expect(runStatusView({ kind: "verify", status: "succeeded_with_errors", filesDone: 0, filesSkipped: 3, filesFailed: 0 })).toEqual({
      label: "3 not verified",
      tone: "warn",
      active: false,
    });
  });
});

describe("runStatusView for a verify run", () => {
  const verify = (patch: Partial<Pick<Run, "status" | "filesFailed" | "filesSkipped">>) =>
    runStatusView({ kind: "verify", status: "succeeded", filesFailed: 0, filesSkipped: 0, ...patch });

  it("runStatusView for a verify run: Verifying, Verified, 'Problems found: 3' (danger), and 'cancelled' unchanged", () => {
    expect(verify({ status: "transferring" })).toEqual({ label: "Verifying", tone: "info", active: true });
    expect(verify({ status: "finalizing" })).toEqual({ label: "Verifying", tone: "info", active: true });
    expect(verify({ status: "queued" })).toEqual({ label: "Queued", tone: "info", active: true });
    expect(verify({ status: "succeeded" })).toEqual({ label: "Verified", tone: "ok", active: false });
    expect(verify({ status: "succeeded_with_errors", filesFailed: 3, filesSkipped: 2 })).toEqual({
      label: "Problems found: 3",
      tone: "danger",
      active: false,
    });
    expect(verify({ status: "cancelled" })).toEqual(runStatusView({ status: "cancelled", filesFailed: 0 }));
    expect(verify({ status: "cancelling" })).toEqual(runStatusView({ status: "cancelling", filesFailed: 0 }));
    expect(verify({ status: "failed" })).toEqual({ label: "Failed", tone: "danger", active: false });
  });

  it("objects that could not be verified are 'N not verified', never a problem or damage", () => {
    const v = verify({ status: "succeeded_with_errors", filesFailed: 0, filesSkipped: 1234 });
    expect(v).toEqual({ label: "1,234 not verified", tone: "warn", active: false });
    expect(v.label).not.toMatch(/problem|damage/i);
  });

  it("a transfer run is labelled as before; a run without a kind is a transfer run", () => {
    expect(runStatusView({ kind: "transfer", status: "transferring", filesFailed: 0 }).label).toBe("Transferring");
    expect(runStatusView({ kind: "transfer", status: "succeeded_with_errors", filesFailed: 2 }).label).toBe("Succeeded with 2 errors");
    expect(runStatusView({ status: "succeeded", filesFailed: 0 }).label).toBe("Succeeded");
  });
});

describe("a verify run and the last run's failed files", () => {
  it("copyGapLabel: one file, many files, a failed run", () => {
    expect(copyGapLabel({ failedFiles: 1, failedRun: false })).toBe("1 failed file in last run");
    expect(copyGapLabel({ failedFiles: 1234, failedRun: true })).toBe("1,234 failed files in last run");
    expect(copyGapLabel({ failedFiles: 0, failedRun: true })).toBe("last run failed");
  });

  it("a clean verify with a gap is amber and says so in words", () => {
    const v = { kind: "verify", status: "succeeded", filesFailed: 0, filesSkipped: 0 } as const;
    expect(runStatusView(v, { failedFiles: 1, failedRun: false })).toEqual({
      label: "Verified · 1 failed file in last run",
      tone: "warn",
      active: false,
    });
    expect(runStatusView(v, { failedFiles: 0, failedRun: true })).toEqual({ label: "Verified · last run failed", tone: "warn", active: false });
    expect(runStatusView(v, null)).toEqual({ label: "Verified", tone: "ok", active: false });
    // An empty gap is no gap (hasCopyGap).
    expect(runStatusView(v, { failedFiles: 0, failedRun: false })).toEqual({ label: "Verified", tone: "ok", active: false });
    expect(runStatusView(v)).toEqual({ label: "Verified", tone: "ok", active: false });
  });

  it("only a clean verify changes label: problems, not verified, active, failed, cancelled and transfer runs keep theirs", () => {
    const gap = { failedFiles: 2, failedRun: false };
    for (const run of [
      { kind: "verify", status: "succeeded_with_errors", filesFailed: 3, filesSkipped: 0 },
      { kind: "verify", status: "succeeded_with_errors", filesFailed: 0, filesSkipped: 2 },
      { kind: "verify", status: "transferring", filesFailed: 0, filesSkipped: 0 },
      { kind: "verify", status: "failed", filesFailed: 0, filesSkipped: 0 },
      { kind: "verify", status: "cancelled", filesFailed: 0, filesSkipped: 0 },
      { kind: "transfer", status: "succeeded", filesFailed: 0, filesSkipped: 0 },
    ] as const) {
      expect(runStatusView(run, gap)).toEqual(runStatusView(run));
    }
  });
});

describe("canRetryFailed", () => {
  const run = (patch: Partial<Pick<Run, "id" | "kind" | "status" | "filesFailed">> = {}) => ({
    id: "r2",
    kind: "transfer" as const,
    status: "succeeded_with_errors" as const,
    filesFailed: 3,
    ...patch,
  });

  it("canRetryFailed: true only for a terminal transfer run with failures that is the job's latest transfer run and no active run", () => {
    expect(canRetryFailed(run(), "r2", false)).toBe(true);
    expect(canRetryFailed(run({ status: "failed" }), "r2", false)).toBe(true);
    expect(canRetryFailed(run({ status: "cancelled" }), "r2", false)).toBe(true);
    // Nothing failed: nothing to retry.
    expect(canRetryFailed(run({ status: "succeeded", filesFailed: 0 }), "r2", false)).toBe(false);
    expect(canRetryFailed(run({ status: "failed", filesFailed: 0 }), "r2", false)).toBe(false);
    // Still running, or another run of the job is active.
    for (const status of ["queued", "scanning", "planning", "transferring", "finalizing", "cancelling"] as const) {
      expect(canRetryFailed(run({ status }), "r2", false), status).toBe(false);
    }
    expect(canRetryFailed(run(), "r2", true)).toBe(false);
    // The job's latest transfer run is not known yet.
    expect(canRetryFailed(run(), null, false)).toBe(false);
  });

  it("canRetryFailed is false for a verify run and for a run with a newer transfer run", () => {
    expect(canRetryFailed(run({ kind: "verify" }), "r2", false)).toBe(false);
    expect(canRetryFailed(run(), "r3", false)).toBe(false);
  });
});

describe("runErrorHint", () => {
  // The Workflow's source, as text: the web tests cannot load Worker modules.
  const transferRun = Object.values(
    import.meta.glob("../../src/workflows/transfer-run.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>,
  )[0];

  it("the Workflow stores the shared HOST_KEY_CHANGED text, the one the hint recognises", () => {
    expect(transferRun).toBeDefined();
    expect(transferRun).toMatch(/import \{ HOST_KEY_CHANGED(, [A-Za-z_]+)* \} from "\.\.\/\.\.\/shared\/run-errors\.js";/);
    expect(transferRun).toMatch(/export \{ HOST_KEY_CHANGED \};/);
    // No second copy of the text that could drift from the shared one.
    expect(transferRun).not.toContain("host key changed —");
    expect(transferRun).toMatch(/r\.fatal === "HostKeyMismatch"\) return HOST_KEY_CHANGED;/);
  });

  it("explains a changed SFTP host key: re-fetch only after changing the key yourself, else it may be an interception", () => {
    const hint = runErrorHint(HOST_KEY_CHANGED);
    expect(hint).toMatch(/fetch the host key again/i);
    expect(hint).toMatch(/intercept/i);
    expect(hint).toContain(HOST_KEY_INTERCEPT_WARNING);
    // It never carries a fingerprint (the run error has none to give).
    expect(hint).not.toMatch(/SHA256:/);
  });

  it("has nothing to add to other run errors", () => {
    expect(runErrorHint("source folder not found")).toBeNull();
    // Only the exact shared text: another error mentioning host keys gets no hint.
    expect(runErrorHint(`${HOST_KEY_CHANGED} (again)`)).toBeNull();
    expect(runErrorHint(null)).toBeNull();
  });
});

/** A quick verify of the owner's 6,072 objects, checking. */
const quick = (patch: Partial<RunProgress> = {}): RunProgress =>
  run({ kind: "verify", verifyMode: "quick", filesTotal: 6072, ...patch });
const GIB = 1024 ** 3;

describe("the verify batch sizes (shared/verify-limits.ts)", () => {
  it("are 200 objects, and 50 files or 1 GiB, defined once and re-exported by the engine", () => {
    expect([VERIFY_QUICK_PAGE, VERIFY_FULL_FILES, VERIFY_FULL_BYTES]).toEqual([200, 50, GIB]);
    const source = verifyEngine ?? "";
    expect(source).toMatch(/from "\.\.\/\.\.\/shared\/verify-limits\.js"/);
    expect(source).not.toMatch(/VERIFY_(QUICK_PAGE|FULL_FILES|FULL_BYTES)\s*=/);
  });
});

describe("progressView for a verify run that is checking", () => {
  it("the owner's run: 200 of 6,072 after 106 s is about 52 min, whatever the last 30 seconds say", () => {
    const r = quick({ filesDone: 200 });
    const burst = { bytesPerSec: null, filesPerSec: 200 / 30 };
    for (const rate of [null, burst]) {
      const v = progressView(r, T0 + 106_000, rate);
      expect(v.etaSeconds).toBeCloseTo(3112.16, 1);
      expect(v.etaText).toBe("about 52 min left");
      expect(v.speedText).toBeNull();
      expect(v.speedHint).toBeNull();
      expect(v.percent).toBe(3);
      expect(v.filesLine).toBe("200 / 6,072");
    }
    // The same counters as a transfer run keep the 30-second window (unchanged).
    expect(progressView({ ...r, kind: "transfer", verifyMode: null }, T0 + 106_000, burst).etaText).toBe("about 15 min left");
    expect(progressView(run({ filesTotal: 6072, filesDone: 200 }), T0 + 106_000, burst).etaText).toBe("about 15 min left");
  });

  it("holds still between two batches once the page saw the count move; without that it uses the time now", () => {
    const r = quick({ filesDone: 200 });
    const mark: VerifyMark = { amount: 200, at: T0 + 106_000, seenAt: T0 + 106_000 };
    for (const now of [T0 + 106_000, T0 + 150_000, T0 + 200_000]) {
      expect(progressView(r, now, null, mark).etaText).toBe("about 52 min left");
    }
    // A page opened 200 s into the run has seen no change yet.
    expect(progressView(r, T0 + 200_000, null, { amount: 200, at: null, seenAt: T0 + 200_000 }).etaText).toBe("about 1 h 38 min left");
    expect(progressView(r, T0 + 200_000).etaText).toBe("about 1 h 38 min left");
  });

  it("a mark of another amount is not used", () => {
    const r = quick({ filesDone: 400 });
    const stale: VerifyMark = { amount: 200, at: T0 + 106_000, seenAt: T0 + 106_000 };
    // (6,072 − 400) × 212 s / 400 = 3,006 s
    expect(progressView(r, T0 + 212_000, null, stale).etaText).toBe("about 50 min left");
  });

  it("counts problems and not-verified objects as handled", () => {
    const r = quick({ filesDone: 150, filesFailed: 20, filesSkipped: 30 });
    expect(progressView(r, T0 + 106_000).etaText).toBe("about 52 min left");
  });

  it("no estimate before the first batch is counted", () => {
    const v = progressView(quick(), T0 + 90_000, { bytesPerSec: null, filesPerSec: 5 });
    expect(v.etaSeconds).toBeNull();
    expect(v.etaText).toBeNull();
    expect(v.filesLine).toBe("0 / 6,072");
  });

  it("a full verify estimates by bytes", () => {
    // A quarter of the bytes after 10 min: 30 min left (by files it would be 10).
    const r = quick({ verifyMode: "full", filesDone: 3036, bytesTotal: 40e9, bytesDone: 10e9 });
    const v = progressView(r, T0 + 600_000);
    expect(v.etaSeconds).toBeCloseTo(1800, 5);
    expect(v.etaText).toBe("about 30 min left");
    expect(v.percent).toBe(25);
    // Bytes of a large file's first ranges, before any file is counted.
    expect(progressView(quick({ verifyMode: "full", bytesTotal: 40e9, bytesDone: 10e9 }), T0 + 600_000).etaText).toBe("about 30 min left");
  });

  it("everything counted but not finished yet: less than 5 s", () => {
    expect(progressView(quick({ filesDone: 6072 }), T0 + 3_200_000).etaText).toBe("less than 5 s left");
  });

  it("no estimate when the run is not checking: queued, finishing, cancelling or ended", () => {
    const mark: VerifyMark = { amount: 200, at: T0 + 106_000, seenAt: T0 + 106_000 };
    for (const status of ["queued", "scanning", "planning", "finalizing", "cancelling", "succeeded", "succeeded_with_errors", "failed", "cancelled"] as const) {
      const v = progressView(quick({ status, filesDone: 200 }), T0 + 106_000, null, mark);
      expect(v.etaText, status).toBeNull();
      expect(v.speedText, status).toBeNull();
    }
    expect(progressView(quick({ status: "succeeded", filesDone: 6072 }), T0).percent).toBe(100);
  });

  it("no estimate without a start time, or when under a second has passed (a clock that is off)", () => {
    expect(progressView(quick({ filesDone: 200, startedAt: null }), T0 + 106_000).etaText).toBeNull();
    expect(progressView(quick({ filesDone: 200 }), T0 + 999).etaText).toBeNull();
    expect(progressView(quick({ filesDone: 200 }), T0 - 60_000).etaText).toBeNull();
    expect(progressView(quick({ filesDone: 200 }), T0 + 106_000, null, { amount: 200, at: T0 - 5_000, seenAt: T0 - 5_000 }).etaText).toBeNull();
  });

  it("a batch noticed after a gap in the polls is not timed: the estimate is measured to now until the next batch is seen", () => {
    // The page polled at 100 s (nothing counted yet), then the tab was hidden until 210 s; the
    // first batch landed at 106 s, unseen. Measured to 210 s, as a page just opened.
    const before = nextVerifyMark(null, quick(), T0 + 100_000);
    const late = nextVerifyMark(before, quick({ filesDone: 200 }), T0 + 210_000);
    expect(core(late)).toEqual({ amount: 200, at: null, seenAt: T0 + 210_000 });
    // (6,072 − 200) × 210 s / 200 = 6,165.6 s, not (6,072 − 200) × 106 s / 200 from a time it never saw.
    const v = progressView(quick({ filesDone: 200 }), T0 + 210_000, null, late);
    expect(v.etaSeconds).toBeCloseTo(6165.6, 1);
    expect(progressView(quick({ filesDone: 200 }), T0 + 230_000, null, late).etaSeconds).toBeCloseTo(((6072 - 200) * 230) / 200, 1);
  });
});

describe("nextVerifyMark", () => {
  it("is null for a transfer run and for a verify run that is not checking", () => {
    const prev: VerifyMark = { amount: 200, at: T0, seenAt: T0 };
    expect(nextVerifyMark(prev, run({ filesTotal: 10, filesDone: 5 }), T0)).toBeNull();
    expect(nextVerifyMark(prev, run({ kind: "transfer", filesDone: 5 }), T0)).toBeNull();
    for (const status of ["queued", "scanning", "planning", "finalizing", "cancelling", "succeeded", "failed"] as const) {
      expect(nextVerifyMark(prev, quick({ status, filesDone: 200 }), T0), status).toBeNull();
    }
  });

  // Each poll gives a new mark (seenAt moves): the pages keep marks in refs, so nothing relies on
  // an unchanged mark being the same object (it used to be, before seenAt).
  it("notes when the page sees the count move, and keeps that until it moves again", () => {
    const first = nextVerifyMark(null, quick(), T0 + 2_000);
    expect(core(first)).toEqual({ amount: 0, at: null, seenAt: T0 + 2_000 });
    const same = nextVerifyMark(first, quick(), T0 + 4_000);
    expect(core(same)).toEqual({ amount: 0, at: null, seenAt: T0 + 4_000 });
    const moved = nextVerifyMark(same, quick({ filesDone: 190, filesFailed: 4, filesSkipped: 6 }), T0 + 6_000);
    expect(core(moved)).toEqual({ amount: 200, at: T0 + 6_000, seenAt: T0 + 6_000 });
    const kept = nextVerifyMark(moved, quick({ filesDone: 190, filesFailed: 4, filesSkipped: 6 }), T0 + 8_000);
    expect(core(kept)).toEqual({ amount: 200, at: T0 + 6_000, seenAt: T0 + 8_000 });
    expect(core(nextVerifyMark(kept, quick({ filesDone: 400 }), T0 + 10_000))).toEqual({ amount: 400, at: T0 + 10_000, seenAt: T0 + 10_000 });
  });

  it("a page opened mid-run has no time for the amount it found", () => {
    const opened = nextVerifyMark(null, quick({ filesDone: 200 }), T0 + 150_000);
    expect(core(opened)).toEqual({ amount: 200, at: null, seenAt: T0 + 150_000 });
    const polled = nextVerifyMark(opened, quick({ filesDone: 200 }), T0 + 210_000);
    expect(core(polled)).toEqual({ amount: 200, at: null, seenAt: T0 + 210_000 });
    expect(core(nextVerifyMark(polled, quick({ filesDone: 400 }), T0 + 212_000))).toEqual({ amount: 400, at: T0 + 212_000, seenAt: T0 + 212_000 });
  });

  it("a change seen after more than 15 s without a poll gets no time; at exactly 15 s it does", () => {
    expect(VERIFY_MARK_MAX_GAP_MS).toBe(15_000);
    const seen: VerifyMark = { amount: 200, at: T0 + 106_000, seenAt: T0 + 110_000 };
    // The tab was hidden for 20 s: the batch landed somewhere in that gap.
    const late = nextVerifyMark(seen, quick({ filesDone: 400 }), T0 + 130_000);
    expect(core(late)).toEqual({ amount: 400, at: null, seenAt: T0 + 130_000 });
    // The boundary: a 15 s gap still times it.
    expect(core(nextVerifyMark(seen, quick({ filesDone: 400 }), T0 + 125_000))).toEqual({ amount: 400, at: T0 + 125_000, seenAt: T0 + 125_000 });
    // After the late mark, the next batch seen within the gap is timed again.
    const next = nextVerifyMark(late, quick({ filesDone: 600 }), T0 + 134_000);
    expect(core(next)).toEqual({ amount: 600, at: T0 + 134_000, seenAt: T0 + 134_000 });
  });

  it("an unchanged count after a long gap keeps its time", () => {
    const seen: VerifyMark = { amount: 200, at: T0 + 106_000, seenAt: T0 + 110_000 };
    expect(core(nextVerifyMark(seen, quick({ filesDone: 200 }), T0 + 400_000))).toEqual({ amount: 200, at: T0 + 106_000, seenAt: T0 + 400_000 });
  });

  it("marks bytes when the run has a byte total (a full verify)", () => {
    const full = quick({ verifyMode: "full", bytesTotal: 40e9, bytesDone: 2e9, filesDone: 7 });
    expect(core(nextVerifyMark(null, full, T0))).toEqual({ amount: 2e9, at: null, seenAt: T0 });
    expect(core(nextVerifyMark({ amount: 2e9, at: null, seenAt: T0 + 4_000 }, { ...full, bytesDone: 3e9 }, T0 + 9_000))).toEqual({
      amount: 3e9,
      at: T0 + 9_000,
      seenAt: T0 + 9_000,
    });
  });
});

describe("verifyPaceLine", () => {
  const FIRST = "Checking the first 200 files. The count appears when they are done; on a slow remote this can take a few minutes.";
  const FIRST_SMALL = "Checking the files. The count appears when they are done; on a slow remote this can take a few minutes.";
  const JUMPS = "Files are checked 200 at a time, so the count moves in jumps.";
  const paced = (batch: string, file: string) =>
    `Files are checked 200 at a time. On this remote a batch takes about ${batch} (about ${file} a file), so the count moves in jumps.`;
  const FULL_FIRST =
    "Checking the first batch (up to 50 files or 1.1 GB). The count appears when it is done; on a slow remote this can take several minutes.";
  const FULL_JUMPS = "Files are checked in batches of up to 50 files or 1.1 GB, so the count moves in jumps.";

  it("before the first batch: the first 200 files, and why nothing shows yet", () => {
    expect(verifyPaceLine(quick(), T0 + 5_000)).toBe(FIRST);
    expect(verifyPaceLine(quick(), T0 + 5_000, { amount: 0, at: null, seenAt: T0 + 5_000 })).toBe(FIRST);
    expect(verifyPaceLine(quick({ filesTotal: 201 }), T0)).toBe(FIRST);
    expect(verifyPaceLine(quick({ startedAt: null }), T0)).toBe(FIRST);
  });

  it("a job of 200 files or fewer is one batch: no 'first 200'", () => {
    expect(verifyPaceLine(quick({ filesTotal: 200 }), T0)).toBe(FIRST_SMALL);
    expect(verifyPaceLine(quick({ filesTotal: 1 }), T0)).toBe(FIRST_SMALL);
  });

  it("a job of 200 files or fewer, once counted: the plain line, never a batch time it did not measure", () => {
    // 120 files counted in 60 s would read "a batch takes about 1 min 40 s" (0.5 s × 200).
    const settled: VerifyMark = { amount: 120, at: T0 + 60_000, seenAt: T0 + 60_000 };
    expect(verifyPaceLine(quick({ filesTotal: 120, filesDone: 120 }), T0 + 62_000, settled)).toBe(JUMPS);
    expect(verifyPaceLine(quick({ filesTotal: 200, filesDone: 200 }), T0 + 62_000, { ...settled, amount: 200 })).toBe(JUMPS);
    // Fewer than 10 s a batch would otherwise give no line at all.
    expect(verifyPaceLine(quick({ filesTotal: 120, filesDone: 120 }), T0 + 2_000, { ...settled, at: T0 + 2_000 })).toBe(JUMPS);
    // 201 files is two batches: the first one is timed.
    expect(verifyPaceLine(quick({ filesTotal: 201, filesDone: 200 }), T0 + 110_000, { amount: 200, at: T0 + 106_000, seenAt: T0 + 110_000 })).toBe(
      paced("1 min 45 s", "0.5 s"),
    );
    // The estimate is unaffected: 80 files left at 0.5 s a file.
    expect(progressView(quick({ filesTotal: 200, filesDone: 120 }), T0 + 62_000, null, settled).etaSeconds).toBeCloseTo(40, 5);
  });

  it("the owner's run: a batch takes about 1 min 45 s, about 0.5 s a file", () => {
    const line = verifyPaceLine(quick({ filesDone: 200 }), T0 + 150_000, { amount: 200, at: T0 + 106_000, seenAt: T0 + 150_000 });
    expect(line).toBe(paced("1 min 45 s", "0.5 s"));
    expect(line).toBe(
      "Files are checked 200 at a time. On this remote a batch takes about 1 min 45 s (about 0.5 s a file), so the count moves in jumps.",
    );
  });

  it.each([
    [12, 200, "10 s", "0.1 s"],
    [58, 200, "1 min", "0.3 s"],
    [212, 400, "1 min 45 s", "0.5 s"],
    [600, 200, "10 min", "3.0 s"],
    [4000, 200, "1 h 7 min", "20 s"],
    [7200, 200, "2 h", "35 s"],
  ])("%i s for %i files reads a batch of %s, %s a file", (seconds, files, batch, file) => {
    const at = T0 + seconds * 1000;
    expect(verifyPaceLine(quick({ filesDone: files }), at + 30_000, { amount: files, at, seenAt: at + 30_000 })).toBe(paced(batch, file));
  });

  it("before five batches, no batch time until the page has seen the count move (just opened, or a mark of another amount)", () => {
    expect(verifyPaceLine(quick({ filesDone: 200 }), T0 + 150_000)).toBe(JUMPS);
    expect(verifyPaceLine(quick({ filesDone: 200 }), T0 + 150_000, { amount: 200, at: null, seenAt: T0 + 150_000 })).toBe(JUMPS);
    expect(verifyPaceLine(quick({ filesDone: 400 }), T0 + 212_000, { amount: 200, at: T0 + 106_000, seenAt: T0 + 210_000 })).toBe(JUMPS);
    expect(verifyPaceLine(quick({ filesDone: 200, startedAt: null }), T0, { amount: 200, at: T0, seenAt: T0 })).toBe(JUMPS);
    expect(verifyPaceLine(quick({ filesDone: 200 }), T0, { amount: 200, at: T0 - 5_000, seenAt: T0 })).toBe(JUMPS);
  });

  it("before five batches, no batch time when the page saw the batch only after a gap in its polls (a hidden tab)", () => {
    // Polled at 100 s, hidden until 210 s; the batch landed at 106 s. Timed at 210 s it would read
    // "about 3 min 30 s" a batch.
    const before = nextVerifyMark(null, quick(), T0 + 100_000);
    const late = nextVerifyMark(before, quick({ filesDone: 200 }), T0 + 210_000);
    expect(verifyPaceLine(quick({ filesDone: 200 }), T0 + 210_000, late)).toBe(JUMPS);
    expect(verifyPaceLine(quick({ filesDone: 200 }), T0 + 230_000, nextVerifyMark(late, quick({ filesDone: 200 }), T0 + 230_000))).toBe(JUMPS);
    // The next batch, seen within 15 s of the poll before it, is timed: 400 files in 212 s.
    const next = nextVerifyMark(late, quick({ filesDone: 400 }), T0 + 212_000);
    expect(verifyPaceLine(quick({ filesDone: 400 }), T0 + 214_000, next)).toBe(paced("1 min 45 s", "0.5 s"));
  });

  /** The owner's quick verify of 2026-11-21: 6,129 objects. */
  const koofr = (patch: Partial<RunProgress> = {}): RunProgress => quick({ filesTotal: 6129, ...patch });

  it("five batches counted and no batch watched: the batch time from the whole run so far", () => {
    // 1,000 files in 500 s: 0.5 s a file, 100 s a batch.
    const line = verifyPaceLine(koofr({ filesDone: 1000 }), T0 + 500_000);
    expect(line).toBe(paced("1 min 40 s", "0.5 s"));
    expect(line).toBe(
      "Files are checked 200 at a time. On this remote a batch takes about 1 min 40 s (about 0.5 s a file), so the count moves in jumps.",
    );
    // A mark without a time (the page was hidden when the batch landed), or of another amount, is no watched batch.
    expect(verifyPaceLine(koofr({ filesDone: 1000 }), T0 + 500_000, { amount: 1000, at: null, seenAt: T0 + 500_000 })).toBe(paced("1 min 40 s", "0.5 s"));
    expect(verifyPaceLine(koofr({ filesDone: 1000 }), T0 + 500_000, { amount: 800, at: T0 + 400_000, seenAt: T0 + 498_000 })).toBe(
      paced("1 min 40 s", "0.5 s"),
    );
    // Problems and not-verified objects are counted files too.
    expect(verifyPaceLine(koofr({ filesDone: 900, filesSkipped: 60, filesFailed: 40 }), T0 + 500_000)).toBe(paced("1 min 40 s", "0.5 s"));
  });

  it("fewer than five batches and no batch watched: the plain line, as before", () => {
    expect(VERIFY_TIMED_MIN_BATCHES).toBe(5);
    const least = VERIFY_TIMED_MIN_BATCHES * VERIFY_QUICK_PAGE;
    expect(verifyPaceLine(koofr({ filesDone: 800 }), T0 + 400_000)).toBe(JUMPS);
    expect(verifyPaceLine(koofr({ filesDone: 800 }), T0 + 400_000, { amount: 800, at: null, seenAt: T0 + 400_000 })).toBe(JUMPS);
    expect(verifyPaceLine(koofr({ filesDone: least - 1 }), T0 + 499_500)).toBe(JUMPS);
    expect(verifyPaceLine(koofr({ filesDone: least }), T0 + 500_000)).toBe(paced("1 min 40 s", "0.5 s"));
  });

  it("measured to now it reads at most (n+1)/n long: up to a fifth after five batches, about 4 % after 26", () => {
    // Batches of 100 s. The fifth landed at 500 s; just before the sixth lands the reading is 119.8 s.
    expect(verifyPaceLine(koofr({ filesDone: 1000 }), T0 + 500_000)).toBe(paced("1 min 40 s", "0.5 s"));
    expect(verifyPaceLine(koofr({ filesDone: 1000 }), T0 + 599_000)).toBe(paced("2 min", "0.6 s"));
    // The 26th landed at 2,600 s; just before the 27th the reading is 103.8 s.
    expect(verifyPaceLine(koofr({ filesDone: 5200 }), T0 + 2_600_000)).toBe(paced("1 min 40 s", "0.5 s"));
    expect(verifyPaceLine(koofr({ filesDone: 5200 }), T0 + 2_699_000)).toBe(paced("1 min 45 s", "0.5 s"));
  });

  it("a batch the page watched land is still preferred: measured to that moment, not to now", () => {
    const watched: VerifyMark = { amount: 1000, at: T0 + 500_000, seenAt: T0 + 590_000 };
    expect(verifyPaceLine(koofr({ filesDone: 1000 }), T0 + 590_000, watched)).toBe(paced("1 min 40 s", "0.5 s"));
    expect(verifyPaceLine(koofr({ filesDone: 1000 }), T0 + 590_000)).toBe(paced("2 min", "0.6 s"));
    // A window hidden from 410 s to 590 s: the fifth batch is seen late and gets no time, so the
    // line is the whole run's to now; the sixth, seen 2 s after a poll, is timed and holds still.
    const before = nextVerifyMark(null, koofr({ filesDone: 800 }), T0 + 410_000);
    const late = nextVerifyMark(before, koofr({ filesDone: 1000 }), T0 + 590_000);
    expect(core(late)).toEqual({ amount: 1000, at: null, seenAt: T0 + 590_000 });
    expect(verifyPaceLine(koofr({ filesDone: 1000 }), T0 + 590_000, late)).toBe(paced("2 min", "0.6 s"));
    const still = nextVerifyMark(late, koofr({ filesDone: 1000 }), T0 + 598_000);
    const next = nextVerifyMark(still, koofr({ filesDone: 1200 }), T0 + 600_000);
    expect(verifyPaceLine(koofr({ filesDone: 1200 }), T0 + 690_000, next)).toBe(paced("1 min 40 s", "0.5 s"));
  });

  it("the other rules stand after five batches: 200 files or fewer, a full verify, under 10 s, no pace, not checking", () => {
    expect(verifyPaceLine(quick({ filesTotal: 200, filesDone: 200 }), T0 + 500_000)).toBe(JUMPS);
    expect(verifyPaceLine(koofr({ verifyMode: "full", bytesTotal: 40e9, filesDone: 1000, bytesDone: 20e9 }), T0 + 500_000)).toBe(FULL_JUMPS);
    // 2,000 files in 99 s is 9.9 s a batch: no line. In 111 s, 11.1 s: the line.
    expect(verifyPaceLine(koofr({ filesDone: 2000 }), T0 + 99_000)).toBeNull();
    expect(verifyPaceLine(koofr({ filesDone: 2000 }), T0 + 111_000)).toBe(paced("10 s", "0.1 s"));
    // No start time, under a second in, or a clock behind the start: no pace, so the plain line.
    expect(verifyPaceLine(koofr({ filesDone: 1000, startedAt: null }), T0 + 500_000)).toBe(JUMPS);
    expect(verifyPaceLine(koofr({ filesDone: 1000 }), T0 + 500)).toBe(JUMPS);
    expect(verifyPaceLine(koofr({ filesDone: 1000 }), T0 - 5_000)).toBe(JUMPS);
    for (const status of ["queued", "finalizing", "cancelling", "succeeded", "succeeded_with_errors", "failed", "cancelled"] as const) {
      expect(verifyPaceLine(koofr({ status, filesDone: 1000 }), T0 + 500_000), status).toBeNull();
    }
    expect(verifyPaceLine(run({ kind: "transfer", verifyMode: null, filesTotal: 6129, filesDone: 1000 }), T0 + 500_000)).toBeNull();
  });

  it("the time left is as before: the rule changes the line only", () => {
    // 5,129 files left at 0.5 s a file.
    const atBatch = progressView(koofr({ filesDone: 1000 }), T0 + 500_000);
    expect(atBatch.etaSeconds).toBeCloseTo(2564.5, 5);
    expect(atBatch.etaText).toBe("about 43 min left");
    expect(atBatch.speedText).toBeNull();
    expect(progressView(koofr({ filesDone: 1000 }), T0 + 590_000).etaText).toBe("about 50 min left");
    expect(progressView(koofr({ filesDone: 1000 }), T0 + 590_000, null, { amount: 1000, at: T0 + 500_000, seenAt: T0 + 590_000 }).etaText).toBe(
      "about 43 min left",
    );
    // The owner's run at its average pace (40 min for 6,129 files, about 0.39 s a file): 5,200 counted after 2,036 s.
    const late = progressView(koofr({ filesDone: 5200 }), T0 + 2_036_000);
    expect(late.percent).toBe(84);
    expect(late.etaText).toBe("about 6 min left");
    expect(verifyPaceLine(koofr({ filesDone: 5200 }), T0 + 2_036_000)).toBe(paced("1 min 20 s", "0.4 s"));
  });

  it("no line when a batch takes under 10 s: the count moves at nearly every look", () => {
    expect(verifyPaceLine(quick({ filesDone: 200 }), T0 + 9_000, { amount: 200, at: T0 + 8_000, seenAt: T0 + 8_000 })).toBeNull();
    expect(verifyPaceLine(quick({ filesDone: 2000 }), T0 + 99_000, { amount: 2000, at: T0 + 99_000, seenAt: T0 + 99_000 })).toBeNull();
    expect(verifyPaceLine(quick({ filesDone: 2000 }), T0 + 111_000, { amount: 2000, at: T0 + 110_000, seenAt: T0 + 110_000 })).toBe(
      paced("10 s", "0.1 s"),
    );
  });

  it("a full verify: batches of up to 50 files or 1.1 GB, and no batch time", () => {
    const full = (patch: Partial<RunProgress> = {}) => quick({ verifyMode: "full", bytesTotal: 40e9, ...patch });
    expect(verifyPaceLine(full(), T0 + 5_000)).toBe(FULL_FIRST);
    expect(verifyPaceLine(full({ filesTotal: 3 }), T0 + 5_000)).toBe(FULL_FIRST);
    expect(verifyPaceLine(full({ filesDone: 50, bytesDone: 1e9 }), T0 + 60_000, { amount: 1e9, at: T0 + 21_000, seenAt: T0 + 59_000 })).toBe(FULL_JUMPS);
    // A large file's first range is counted in bytes before any file is.
    expect(verifyPaceLine(full({ bytesDone: GIB }), T0 + 60_000)).toBe(FULL_JUMPS);
  });

  it("no line for a transfer run, a run that is not checking, a run with nothing to check or no mode", () => {
    expect(verifyPaceLine(run({ filesTotal: 6072 }), T0)).toBeNull();
    expect(verifyPaceLine(run({ kind: "transfer", verifyMode: null, filesTotal: 6072, filesDone: 200 }), T0 + 106_000)).toBeNull();
    for (const status of ["queued", "scanning", "planning", "finalizing", "cancelling", "succeeded", "succeeded_with_errors", "failed", "cancelled"] as const) {
      expect(verifyPaceLine(quick({ status, filesDone: 200 }), T0 + 106_000), status).toBeNull();
      expect(verifyPaceLine(quick({ status }), T0 + 106_000), status).toBeNull();
    }
    expect(verifyPaceLine(quick({ filesTotal: 0 }), T0)).toBeNull();
    expect(verifyPaceLine(quick({ verifyMode: null }), T0)).toBeNull();
    expect(verifyPaceLine(run({ kind: "verify", filesTotal: 6072 }), T0)).toBeNull();
  });
});

describe("the pages and a verify run's pace", () => {
  it("the Run page keeps the mark, passes it to progressView and shows the line under the progress bar", () => {
    const source = runPage ?? "";
    expect(source).toContain("markRef.current = nextVerifyMark(markRef.current, run, at);");
    expect(source).toContain("etaRef.current = nextEtaWindow(etaRef.current, run, at);");
    expect(source).toContain("const v = progressView(run, now, props.rate, props.mark, props.eta);");
    expect(source).toContain("const pace = verifyPaceLine(run, now, props.mark);");
    expect(source).toContain('{pace !== null && <p className="muted small run-pace">{pace}</p>}');
    // Inside the progress block, after the bar, and not in a live region (it would be read out at every batch).
    expect(source).toMatch(/<ProgressBar value=\{v\.percent\}[^\n]*\n\s*\{pace !== null && <p className="muted small run-pace">\{pace\}<\/p>\}\n\s*<\/div>/);
    // The Runs list reads only the counts: no mark there.
    expect(source).toContain("const v = progressView(r, now);");
  });

  it("the Jobs page keeps a mark per verify run for its Running now tile", () => {
    const source = jobsPage ?? "";
    expect(source).toContain("nextVerifyMark(marksRef.current.get(run.id) ?? null, run, at)");
    expect(source).toMatch(
      /progressView\(\s*firstRun,\s*now,\s*data\.rates\.get\(firstRun\.id\) \?\? null,\s*data\.marks\.get\(firstRun\.id\) \?\? null,\s*data\.windows\.get\(firstRun\.id\) \?\? null,\s*\)/,
    );
    expect(source).not.toContain("verifyPaceLine");
  });
});

describe("how long a run took", () => {
  const MIN = 60_000;
  const H = 60 * MIN;
  const D = 24 * H;
  const when = () => "today 14:05";
  /** A run that started at T0 and, unless patched, succeeded 4 minutes later. */
  const times = (patch: Partial<RunTimes> = {}): RunTimes => ({ status: "succeeded", startedAt: T0, endedAt: T0 + 4 * MIN, ...patch });

  it("formatDuration: whole minutes rounded down, at most two units, hours and minutes up to 48 h, then days and hours (Ruling R16)", () => {
    expect(formatDuration(0)).toBe("under a minute");
    expect(formatDuration(59_999)).toBe("under a minute");
    expect(formatDuration(MIN)).toBe("1 min");
    expect(formatDuration(4 * MIN + 59_000)).toBe("4 min");
    expect(formatDuration(59 * MIN)).toBe("59 min");
    expect(formatDuration(H)).toBe("1 h");
    expect(formatDuration(3 * H + 12 * MIN)).toBe("3 h 12 min");
    expect(formatDuration(25 * H + 26 * MIN)).toBe("25 h 26 min");
    expect(formatDuration(47 * H + 59 * MIN)).toBe("47 h 59 min");
    expect(formatDuration(2 * D)).toBe("2 d");
    expect(formatDuration(2 * D + 30 * MIN)).toBe("2 d");
    expect(formatDuration(3 * D + 5 * H + 40 * MIN)).toBe("3 d 5 h");
  });

  it("formatDuration: a negative or non-finite length reads as a dash, never NaN or a negative", () => {
    for (const ms of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(formatDuration(ms)).toBe("—");
    }
  });

  it("runTimeLine: an active run counts from its start to now; cancelling is still running", () => {
    const now = T0 + 3 * H + 12 * MIN;
    expect(runTimeLine(times({ status: "transferring", endedAt: null }), now, when)).toBe("Running for 3 h 12 min");
    expect(runTimeLine(times({ status: "cancelling", endedAt: null }), now, when)).toBe("Running for 3 h 12 min");
    expect(runTimeLine(times({ status: "queued", startedAt: null, endedAt: null }), now, when)).toBe("Waiting to start");
    // The browser's clock behind the server's: no negative time.
    expect(runTimeLine(times({ status: "transferring", startedAt: now + MIN, endedAt: null }), now, when)).toBe("Running");
  });

  it("runTimeLine: a finished run says when it ended and how long it took; a failed or cancelled one how long it ran", () => {
    const now = T0 + D;
    expect(runTimeLine(times(), now, when)).toBe("Finished today 14:05 · took 4 min");
    expect(runTimeLine(times({ status: "succeeded_with_errors" }), now, when)).toBe("Finished today 14:05 · took 4 min");
    expect(runTimeLine(times({ status: "failed" }), now, when)).toBe("Ended today 14:05 · ran for 4 min");
    expect(runTimeLine(times({ status: "cancelled" }), now, when)).toBe("Ended today 14:05 · ran for 4 min");
    // The owner's example.
    expect(runTimeLine(times({ endedAt: T0 + 25 * H + 26 * MIN }), now, when)).toBe("Finished today 14:05 · took 25 h 26 min");
  });

  it("runTimeLine: no duration without a start, with an end before the start, or without an end", () => {
    const now = T0 + D;
    expect(runTimeLine(times({ status: "cancelled", startedAt: null }), now, when)).toBe("Ended today 14:05");
    expect(runTimeLine(times({ endedAt: T0 - MIN }), now, when)).toBe("Finished today 14:05");
    expect(runTimeLine(times({ endedAt: null }), now, when)).toBe("Finished");
    expect(runTimeLine(times({ status: "failed", endedAt: null }), now, when)).toBe("Ended");
  });

  it("runTimeLine: `when` gets the end exactly, and is not asked while the run is active", () => {
    const seen: number[] = [];
    const record = (at: number) => {
      seen.push(at);
      return "x";
    };
    runTimeLine(times({ endedAt: T0 + 4 * MIN + 123 }), T0 + D, record);
    expect(seen).toEqual([T0 + 4 * MIN + 123]);
    runTimeLine(times({ status: "transferring", endedAt: null }), T0 + D, record);
    expect(seen).toEqual([T0 + 4 * MIN + 123]);
  });

  it("runTook: the short value for the lists", () => {
    expect(runTook(times({ status: "transferring", endedAt: null }))).toBe("running…");
    expect(runTook(times({ status: "cancelling", endedAt: null }))).toBe("running…");
    expect(runTook(times({ status: "queued", startedAt: null, endedAt: null }))).toBe("waiting");
    expect(runTook(times())).toBe("4 min");
    expect(runTook(times({ status: "failed", endedAt: T0 + 30_000 }))).toBe("under a minute");
    expect(runTook(times({ endedAt: T0 + 25 * H + 26 * MIN }))).toBe("25 h 26 min");
    expect(runTook(times({ status: "cancelled", startedAt: null }))).toBe("—");
    expect(runTook(times({ endedAt: null }))).toBe("—");
    expect(runTook(times({ endedAt: T0 - MIN }))).toBe("—");
  });

  it("the Run page shows the line under the title, once, not as a live region, and the lede no longer repeats the end", () => {
    const source = runPage ?? "";
    expect(source).toContain("runTimeLine(run, now, (at) => formatWhen(at, now, zone))");
    // Directly above the lede, a plain <p> (no aria-live, no role, not the grey lede class).
    expect(source).toMatch(/\n\s*\{timeLine !== null && <p>\{timeLine\}<\/p>\}\n\s*\{run !== null && <RunLede /);
    expect(source).not.toMatch(/ended \$\{/);
    // The runs list: a finished run's "took", an active run's "running…" or "waiting", nothing for "—".
    expect(source).toContain("const took = runTook(r);");
  });

  it("the Jobs page's last run gives how long it took after its end time", () => {
    const source = jobsPage ?? "";
    // The page's own template literal, matched as text (split so it is not read as a placeholder here).
    expect(source).toContain(`{lastTook !== "—" ? \` · took $` + `{lastTook}\` : ""}`);
  });
});

/* ------------------------------------------------------------------ plan 2026-11-29-pcloud-api, 10.9 */

/** One poll of a page that keeps the 30-second samples and the long window, as Run.tsx and Jobs.tsx do. */
interface Poll {
  t: number;
  run: RunProgress;
  rate: Rate;
  eta: EtaWindow;
  /** progressView as before 10.9: the 30-second rate alone. */
  today: number | null;
  /** progressView with the long window. */
  shown: number | null;
}

/** A page that opens at `polls[0]` seconds and polls at each of `polls` (seconds after T0). */
function watch(polls: readonly number[], runAt: (t: number) => RunProgress): Poll[] {
  let samples: Sample[] = [];
  let eta: EtaWindow | null = null;
  const out: Poll[] = [];
  for (const t of polls) {
    const now = T0 + t * 1000;
    const r = runAt(t);
    samples = nextSamples(samples, r, now);
    const rate = rateFromSamples(samples);
    eta = nextEtaWindow(eta, r, now);
    const before = progressView(r, now, rate);
    const view = progressView(r, now, rate, null, eta);
    // The Speed line and its hint read what they read before, at every poll of every row.
    expect(view.speedText, `speed at ${t} s`).toBe(before.speedText);
    expect(view.speedHint, `hint at ${t} s`).toBe(before.speedHint);
    out.push({ t, run: r, rate, eta, today: before.etaSeconds, shown: view.etaSeconds });
  }
  return out;
}

const every = (step: number, from: number, to: number) => Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, i) => from + i * step);
const at = (polls: readonly Poll[], t: number) => polls.find((p) => p.t === t)!;
const filesLeft = (p: Poll) => p.run.filesTotal - (p.run.filesDone + p.run.filesSkipped + p.run.filesFailed);

describe("(10.9) the time left of a transfer run of many small files", () => {
  const SMALL = 10_000; // 10 kB a file
  const FILES = 2000;
  const OPENED = 527; // handled when the page opens at 0 s: 1,473 left
  /** Landings: [time in s, files]; a landing at L is seen by every poll at L or later. */
  const smallRun = (landings: readonly (readonly [number, number])[]) => (t: number) => {
    const handled = OPENED + landings.filter(([L]) => L <= t).reduce((n, [, f]) => n + f, 0);
    return run({ filesTotal: FILES, filesDone: handled, bytesTotal: FILES * SMALL, bytesDone: handled * SMALL });
  };
  /** Step 8's run: 50 files at 20 s and then every 137 s (21.9 a minute). */
  const EVEN = [20, 157, 294, 431, 568].map((L) => [L, 50] as const);
  const EVEN_PACE = 50 / 137;
  /** Every 90 s: 6 files at 4 s, 11 at 14 s, 4 at 20 s and 12 at 56 s (33 per 90 s, 22 a minute). */
  const UNEVEN = every(90, 0, 540).flatMap((c) =>
    [
      [4, 6],
      [14, 11],
      [20, 4],
      [56, 12],
    ].map(([o, n]) => [c + o!, n!] as const),
  );
  const UNEVEN_PACE = 22 / 60;
  const off = (p: Poll, pace: number) => Math.abs(p.shown! - filesLeft(p) / pace) / (filesLeft(p) / pace);

  it("the constants: a 10-minute window, a minute's span, the 30-second window as before", () => {
    expect([ETA_WINDOW_MS, ETA_MIN_SPAN_MS, RATE_WINDOW_MS]).toEqual([600_000, 60_000, 30_000]);
  });

  it("even batches, polled every 2 s: today's estimate before the second landing; from 158 s on within 5 % of the truth", () => {
    const polls = watch(every(2, 0, 600), smallRun(EVEN));
    for (const p of polls.filter((x) => x.t < 158)) expect(p.shown, `${p.t} s`).toBe(p.today);
    // Today's function, written down so that nobody takes it for the fix: 9 to 14 minutes while
    // one landing is inside the window (20 to 48 s), then nothing (50 to 156 s).
    for (const p of polls.filter((x) => x.t >= 20 && x.t <= 48)) {
      expect(p.today!, `${p.t} s`).toBeGreaterThanOrEqual(9 * 60);
      expect(p.today!, `${p.t} s`).toBeLessThanOrEqual(14.5 * 60);
    }
    for (const p of polls.filter((x) => x.t >= 50 && x.t <= 156)) expect(p.today, `${p.t} s`).toBeNull();
    for (const p of polls.filter((x) => x.t >= 158)) {
      expect(p.shown, `${p.t} s`).not.toBeNull();
      expect(off(p, EVEN_PACE), `${p.t} s`).toBeLessThanOrEqual(0.05);
    }
    // 63.2 minutes at 158 s (truth 62.7), 60.4 at 300 s, 55.9 at 600 s.
    expect(at(polls, 158).shown!).toBeCloseTo((1373 * 138) / 50, 6);
    expect(at(polls, 300).shown!).toBeCloseTo((1323 * 274) / 100, 6);
    expect(at(polls, 600).shown!).toBeCloseTo((1223 * 548) / 200, 6);
    // Most of those polls saw nothing land in their last 30 s.
    expect(at(polls, 400).today).toBeNull();
    expect(at(polls, 400).shown).not.toBeNull();
  });

  it("even batches, polled every 5 s (the Jobs page): within 5 % from 160 s on", () => {
    const polls = watch(every(5, 0, 600), smallRun(EVEN));
    for (const p of polls.filter((x) => x.t < 160)) expect(p.shown, `${p.t} s`).toBe(p.today);
    for (const p of polls.filter((x) => x.t >= 160)) expect(off(p, EVEN_PACE), `${p.t} s`).toBeLessThanOrEqual(0.05);
  });

  it("uneven landings: today's estimate before 94 s; within 25 % from 94 s (a minute from landing to landing), within 15 % from 300 s", () => {
    const polls = watch(every(2, 0, 600), smallRun(UNEVEN));
    for (const p of polls.filter((x) => x.t < 94)) expect(p.shown, `${p.t} s`).toBe(p.today);
    for (const p of polls.filter((x) => x.t >= 94)) {
      expect(p.shown, `${p.t} s`).not.toBeNull();
      expect(off(p, UNEVEN_PACE), `${p.t} s`).toBeLessThanOrEqual(p.t >= 300 ? 0.15 : 0.25);
    }
    // The polls at 142 and 144 s saw nothing land in their last 30 s.
    for (const t of [142, 144]) {
      expect(at(polls, t).today, `${t} s`).toBeNull();
      expect(at(polls, t).shown, `${t} s`).not.toBeNull();
    }
  });

  it("a run that stops landing: the estimate stands up to the longest gap seen (138 s) plus 30 s, then there is none", () => {
    const polls = watch(every(2, 0, 600), smallRun(EVEN.slice(0, 3)));
    const last = (1323 * 274) / 100; // 60.4 minutes, from the landings seen at 20 and 294 s
    for (const p of polls.filter((x) => x.t >= 294 && x.t <= 462)) expect(p.shown!, `${p.t} s`).toBeCloseTo(last, 6);
    for (const p of polls.filter((x) => x.t >= 464)) {
      expect(p.today, `${p.t} s`).toBeNull();
      expect(p.shown, `${p.t} s`).toBeNull();
    }
  });

  it("a page that has watched under a minute estimates exactly as before", () => {
    for (const landings of [EVEN, UNEVEN]) {
      for (const open of [100, 250, 400]) {
        const polls = watch(every(2, open, open + 58), smallRun(landings));
        for (const p of polls) expect(p.shown, `opened at ${open} s, ${p.t} s`).toBe(p.today);
      }
    }
  });

  it("small files, then a large one: from the first poll whose last 30 s hold its bytes, today's number by bytes; never the small files' minutes", () => {
    const BIG = 1_000_000_000;
    const small = smallRun(EVEN.slice(0, 4)); // nine minutes of small files, the last landing at 431 s
    const runAt = (t: number) => {
      const r = small(t);
      // From 540 s no file finishes and the large file's bytes arrive at 2 MB/s.
      return { ...r, filesTotal: FILES + 1, bytesTotal: FILES * SMALL + BIG, bytesDone: r.bytesDone + Math.max(0, t - 540) * 2_000_000 };
    };
    const polls = watch(every(2, 0, 900), runAt);
    const first = polls.find((p) => p.t > 540 && p.rate.bytesPerSec !== null && p.rate.filesPerSec === null)!;
    expect(first.t).toBe(542);
    // The byte rate of the nine small-file minutes: 200 files of 10 kB in 540 s.
    const smallMinutes = (200 * SMALL) / 540;
    for (const p of polls.filter((x) => x.t >= 542)) {
      const w = p.eta;
      expect(w.small, `${p.t} s`).toBe(false);
      // The small files' minutes are dropped: nothing older than 30 s before the first poll that
      // saw the bytes, and no landing, so never the files left at the small-file pace.
      expect(w.samples[0]!.t, `${p.t} s`).toBeGreaterThanOrEqual(T0 + (542 - 30) * 1000);
      expect(new Set(w.samples.map((s) => s.files)).size, `${p.t} s`).toBe(1);
      const bytesLeft = p.run.bytesTotal - p.run.bytesDone;
      expect(p.shown!, `${p.t} s`).toBeLessThan(bytesLeft / smallMinutes / 10);
      // Today's number, the bytes left at the 30-second byte rate: until a minute has passed since
      // the bytes first moved (598 s), and then the long byte rate, measured from that first move.
      expect(Math.abs(p.shown! - p.today!) / p.today!, `${p.t} s`).toBeLessThanOrEqual(0.01);
    }
    // From 600 s the long byte rate is exactly the large file's 2 MB/s.
    for (const p of polls.filter((x) => x.t >= 600)) {
      expect(p.shown!, `${p.t} s`).toBeCloseTo((p.run.bytesTotal - p.run.bytesDone) / 2_000_000, 6);
    }
  });

  it("a large file, then small ones: today's estimate until two landings a minute apart, then the small files' pace; never the large file's bytes", () => {
    const BIG = 600_000_000;
    const LANDINGS = every(137, 340, 340 + 5 * 137);
    const runAt = (t: number) => {
      const big = t >= 300 ? 1 : 0; // 600 MB at 2 MB/s, done at 300 s
      const smalls = LANDINGS.filter((L) => L <= t).length * 50;
      return run({
        filesTotal: FILES + 1,
        filesDone: big + smalls,
        bytesTotal: BIG + FILES * SMALL,
        bytesDone: Math.min(t, 300) * 2_000_000 + smalls * SMALL,
      });
    };
    const polls = watch(every(2, 0, 900), runAt);
    for (const p of polls.filter((x) => x.t >= 340)) {
      expect(p.eta.small, `${p.t} s`).toBe(true);
      // The bytes left at the large file's 2 MB/s would read seconds.
      if (p.shown !== null) expect(p.shown, `${p.t} s`).toBeGreaterThan(600);
    }
    for (const p of polls.filter((x) => x.t >= 340 && x.t < 478)) expect(p.shown, `${p.t} s`).toBe(p.today);
    for (const p of polls.filter((x) => x.t >= 478)) expect(off(p, 50 / 137), `${p.t} s`).toBeLessThanOrEqual(0.05);
  });

  it("nextEtaWindow: only transferring runs, the 10-minute window, the restarts of nextSamples, and the verdict", () => {
    const r = (files: number, bytes: number) => run({ filesTotal: 100, filesDone: files, bytesTotal: 1e9, bytesDone: bytes });
    expect(nextEtaWindow(null, run({ status: "planning" }), T0)).toEqual({ samples: [], small: null });
    let w = nextEtaWindow(null, r(0, 0), T0);
    expect(w).toEqual({ samples: [{ t: T0, bytes: 0, files: 0 }], small: null });
    w = nextEtaWindow(w, r(5, 50_000), T0 + 10_000);
    expect(w.small).toBe(true); // 10 kB a file
    // A window in which nothing moved keeps the verdict.
    for (let s = 12; s <= 60; s += 2) w = nextEtaWindow(w, r(5, 50_000), T0 + s * 1000);
    expect(w.small).toBe(true);
    expect(w.samples).toHaveLength(27);
    // Bytes and no finished file: not small, and all but the last 30 s are dropped.
    w = nextEtaWindow(w, r(5, 20_050_000), T0 + 62_000);
    expect(w.small).toBe(false);
    expect(w.samples[0]!.t).toBe(T0 + 32_000);
    // Samples older than ten minutes go.
    for (let s = 64; s <= 700; s += 2) w = nextEtaWindow(w, r(5, 20_050_000 + (s - 62) * 1_000_000), T0 + s * 1000);
    expect(w.samples[0]!.t).toBe(T0 + 100_000);
    // bytes_done going down starts over; so does any other status.
    expect(nextEtaWindow(w, r(5, 1_000), T0 + 702_000)).toEqual({ samples: [{ t: T0 + 702_000, bytes: 1_000, files: 5 }], small: null });
    expect(nextEtaWindow(w, run({ status: "finalizing" }), T0 + 702_000)).toEqual({ samples: [], small: null });
  });
});

describe("(10.9) the time left of a full verify: the pace of the kind of object that is left", () => {
  const MB = 1_000_000;
  /** A full verify that is checking, started at T0. */
  const full = (done: number, total: number, bytesDone: number, bytesTotal: number) =>
    run({ kind: "verify", verifyMode: "full", filesTotal: total, filesDone: done, bytesTotal, bytesDone });
  /** A mark of a page that watched `objects` small objects land in `ms`, and saw the amount now counted. */
  const watched = (r: RunProgress, now: number, objects: number, ms: number): VerifyMark => ({
    amount: r.bytesDone,
    at: now,
    seenAt: now,
    files: r.filesDone,
    objectBytes: r.bytesDone,
    batchStart: now,
    smallObjects: objects,
    smallMs: ms,
  });
  const eta = (r: RunProgress, s: number, mark: VerifyMark | null = null) => progressView(r, T0 + s * 1000, null, mark).etaSeconds;

  it("the rows: none reads hours", () => {
    // A: 50 of 608 objects, 0.1 of 316 MB, 60 s: by files, about 11 minutes (before: about 49 h).
    const a = full(50, 608, 0.1 * MB, 316 * MB);
    expect(eta(a, 60)).toBeCloseTo(558 * 1.2, 6);
    expect(eta(a, 60, watched(a, T0 + 60_000, 50, 60_000))).toBeCloseTo(558 * 1.2, 6);
    // B1: the one large object first: no batch of small objects timed, no estimate.
    expect(eta(full(1, 608, 300 * MB, 316 * MB), 60)).toBeNull();
    // B2: the page saw the second batch land (50 objects, 0.1 MB, 60 s): about 11 minutes; B2′ opened just now: none.
    const b2 = full(51, 608, 300.1 * MB, 316 * MB);
    expect(eta(b2, 120, watched(b2, T0 + 120_000, 50, 60_000))).toBeCloseTo(557 * 1.2, 6);
    expect(eta(b2, 120)).toBeNull();
    expect(eta(b2, 120, { amount: b2.bytesDone, at: null, seenAt: T0 + 120_000 })).toBeNull();
    // B3: five batches watched, 250 objects in 240 s.
    const b3 = full(251, 608, 300.5 * MB, 316 * MB);
    expect(eta(b3, 300, watched(b3, T0 + 300_000, 250, 240_000))).toBeCloseTo(357 * 0.96, 6);
    // B4: one object of 5 GB took 1,020 s, then 50 small objects in 60 s: about 11 minutes, under 30; B4′ none.
    const b4 = full(51, 608, 5000.1 * MB, 5016 * MB);
    expect(eta(b4, 1080, watched(b4, T0 + 1_080_000, 50, 60_000))).toBeCloseTo(557 * 1.2, 6);
    expect(eta(b4, 1080, watched(b4, T0 + 1_080_000, 50, 60_000))!).toBeLessThan(30 * 60);
    expect(eta(b4, 1080)).toBeNull();
    // B5: an object of 30 GB that took 6,120 s: about 11 minutes; opened just now: none.
    const b5 = full(51, 608, 30_000.1 * MB, 30_016 * MB);
    expect(eta(b5, 6180, watched(b5, T0 + 6_180_000, 50, 60_000))).toBeCloseTo(557 * 1.2, 6);
    expect(eta(b5, 6180)).toBeNull();
    // B6: 60 objects of 200 MB first, 1,000 small ones behind them: none. B7, one batch later: about 19 minutes.
    expect(eta(full(60, 1060, 12_000 * MB, 12_002 * MB), 2400)).toBeNull();
    const b7 = full(110, 1060, 12_000.1 * MB, 12_002 * MB);
    expect(eta(b7, 2460, watched(b7, T0 + 2_460_000, 50, 60_000))).toBeCloseTo(950 * 1.2, 6);
    // C: the large object last: none (no large object timed yet).
    expect(eta(full(607, 608, 16 * MB, 316 * MB), 600)).toBeNull();
    // D: large objects checked and left: by bytes, 10 minutes, as before.
    expect(eta(full(10, 20, 5000 * MB, 10_000 * MB), 600)).toBeCloseTo(600, 6);
    // The progress bar counts bytes in every row, as before.
    expect(progressView(b4, T0 + 1_080_000).percent).toBe(Math.floor((5000.1 / 5016) * 100));
    expect(progressView(a, T0 + 60_000).percent).toBe(0);
  });

  it("a page that watched from the start reads row A from the timed first batch; one opened later from the whole run", () => {
    let mark: VerifyMark | null = null;
    for (const s of every(2, 2, 58)) mark = nextVerifyMark(mark, full(0, 608, 0, 316 * MB), T0 + s * 1000);
    mark = nextVerifyMark(mark, full(50, 608, 0.1 * MB, 316 * MB), T0 + 60_000);
    expect(mark).toMatchObject({ smallObjects: 50, smallMs: 60_000 });
    expect(eta(full(50, 608, 0.1 * MB, 316 * MB), 60, mark)).toBeCloseTo(669.6, 6);
  });

  it("row B4 as a page watches it: the steps of the 5 GB object add nothing; the small batch after it is timed", () => {
    const GiB = 1024 ** 3;
    const big = 5000 * MB;
    const countsAt = (s: number) => {
      // Steps of 1 GiB land at 204, 408, 612 and 816 s (bytes only), the object at 1,020 s, 50 small objects at 1,080 s.
      const steps = [204, 408, 612, 816].filter((x) => x <= s).length;
      if (s >= 1080) return full(51, 608, big + 0.1 * MB, 5016 * MB);
      if (s >= 1020) return full(1, 608, big, 5016 * MB);
      return full(0, 608, steps * GiB, 5016 * MB);
    };
    let mark: VerifyMark | null = null;
    for (const s of every(2, 2, 1080)) mark = nextVerifyMark(mark, countsAt(s), T0 + s * 1000);
    expect(mark).toMatchObject({ smallObjects: 50, smallMs: 60_000, batchStart: T0 + 1_080_000 });
    expect(eta(countsAt(1080), 1080, mark)).toBeCloseTo(557 * 1.2, 6);
  });
});

describe("(10.9) nextVerifyMark: the batches of small objects the page watched", () => {
  const MB = 1_000_000;
  const full = (done: number, bytesDone: number) => run({ kind: "verify", verifyMode: "full", filesTotal: 608, filesDone: done, bytesTotal: 316 * MB, bytesDone });
  /** The mark after polls every 2 s from `from` to `to` (s) of the counts `at` gives. */
  const polled = (mark: VerifyMark | null, from: number, to: number, at: (s: number) => RunProgress) => {
    let m = mark;
    for (const s of every(2, from, to)) m = nextVerifyMark(m, at(s), T0 + s * 1000);
    return m;
  };

  it("a page that first sees the run with nothing counted times the first batch from the run's start", () => {
    const m = polled(null, 2, 60, (s) => (s < 60 ? full(0, 0) : full(50, 0.1 * MB)));
    expect(m).toMatchObject({ files: 50, smallObjects: 50, smallMs: 60_000, batchStart: T0 + 60_000 });
  });

  it("a page that opens later times nothing at the first landing it sees and times the batch after it", () => {
    const counts = (s: number) => (s < 120 ? full(50, 0.1 * MB) : s < 180 ? full(100, 0.2 * MB) : full(150, 0.3 * MB));
    const first = polled(null, 70, 120, counts);
    expect(first).toMatchObject({ smallObjects: 0, smallMs: 0, batchStart: T0 + 120_000 });
    expect(polled(first, 122, 180, counts)).toMatchObject({ smallObjects: 50, smallMs: 60_000 });
  });

  it("bytes with no object and a batch of 1 MiB or more an object add nothing and start the next batch's time; empty objects are small", () => {
    const counts = (s: number) => {
      if (s < 100) return full(0, 0);
      if (s < 160) return full(0, 100 * MB); // a step of a large object: bytes only
      if (s < 220) return full(5, 250 * MB); // five objects of 50 MB (the step's bytes count towards them)
      if (s < 280) return full(55, 250.1 * MB); // 50 small objects
      return full(105, 250.1 * MB); // 50 empty objects
    };
    expect(polled(null, 2, 100, counts)).toMatchObject({ smallObjects: 0, batchStart: T0 + 100_000 });
    expect(polled(null, 2, 160, counts)).toMatchObject({ smallObjects: 0, batchStart: T0 + 160_000 });
    expect(polled(null, 2, 220, counts)).toMatchObject({ smallObjects: 50, smallMs: 60_000 });
    expect(polled(null, 2, 280, counts)).toMatchObject({ smallObjects: 100, smallMs: 120_000 });
  });

  it("(m1) the bytes of the steps of a large object count towards the landing that counts it: an object of 5 GiB plus 300 KB is never a small batch", () => {
    const GiB = 1024 ** 3;
    const counts = (s: number) => {
      const steps = [60, 120, 180, 240, 300].filter((x) => x <= s).length;
      return s >= 360 ? run({ kind: "verify", verifyMode: "full", filesTotal: 608, filesDone: 1, bytesTotal: 6 * GiB, bytesDone: 5 * GiB + 300_000 }) : run({ kind: "verify", verifyMode: "full", filesTotal: 608, filesDone: 0, bytesTotal: 6 * GiB, bytesDone: steps * GiB });
    };
    const m = polled(null, 2, 360, counts);
    expect(m).toMatchObject({ files: 1, objectBytes: 5 * GiB + 300_000, smallObjects: 0, smallMs: 0, batchStart: T0 + 360_000 });
  });

  it("a change seen after a gap in the polls adds nothing, and neither does the batch after it", () => {
    const counts = (s: number) => (s < 250 ? full(50, 0.1 * MB) : s < 310 ? full(100, 0.2 * MB) : s < 370 ? full(150, 0.3 * MB) : full(200, 0.4 * MB));
    // Opened at 2 s with 50 already counted, hidden from 230 to 290 s: the landing at 250 s is seen late.
    let m = polled(null, 2, 230, counts);
    m = nextVerifyMark(m, counts(290), T0 + 290_000);
    expect(m).toMatchObject({ smallObjects: 0, batchStart: null });
    m = polled(m, 292, 310, counts);
    expect(m).toMatchObject({ smallObjects: 0, batchStart: T0 + 310_000 });
    m = polled(m, 312, 370, counts);
    expect(m).toMatchObject({ smallObjects: 50, smallMs: 60_000 });
  });

  it("counts that go down start the mark over; the first three fields answer as before", () => {
    const m = polled(null, 2, 60, (s) => (s < 60 ? full(0, 0) : full(50, 0.1 * MB)));
    expect(m).toMatchObject({ smallObjects: 50 });
    const down = nextVerifyMark(m, full(40, 0.08 * MB), T0 + 62_000);
    expect(down).toMatchObject({ files: 40, objectBytes: 0.08 * MB, smallObjects: 0, smallMs: 0, batchStart: null });
    expect(core(down)).toEqual({ amount: 0.08 * MB, at: T0 + 62_000, seenAt: T0 + 62_000 });
  });

  it("a mark written without the watched fields has watched nothing", () => {
    const r = full(51, 300.1 * MB);
    expect(progressView(r, T0 + 120_000, null, { amount: r.bytesDone, at: T0 + 120_000, seenAt: T0 + 120_000 }).etaSeconds).toBeNull();
    expect(nextVerifyMark({ amount: 0.1 * MB, at: null, seenAt: T0 }, r, T0 + 2_000)).toMatchObject({ smallObjects: 0, batchStart: null, files: 51 });
  });
});
