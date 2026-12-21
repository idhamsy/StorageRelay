/**
 * Run progress maths for the Run and Jobs screens (pure; tested in test/web/progress.test.ts and
 * used by the end-to-end API test). Percent mirrors the server's `percentOf`: by bytes once sizes
 * are known, else by files handled; 100 for a successful run. A failed file's bytes are not in a
 * transfer run's `bytesTotal`, so neither the percent nor what is left counts them. A verify run
 * (Plan 3D) reuses the statuses and counters; its labels and phases are its own (runStatusView,
 * phaseSteps), and so are its estimate and the line under its progress bar (verifyPace,
 * verifyPaceLine): it counts a batch at a time, so the transfer rate window does not fit it.
 * The time left of a transfer run also reads a longer window the pages keep (EtaWindow,
 * nextEtaWindow), and a full verify's the batches of small objects the page watched land (the
 * mark, nextVerifyMark); plan 2026-11-29-pcloud-api, 10.9.
 * How long a run took or has been running (formatDuration, runTimeLine, runTook; Ruling R16) is
 * counted from `startedAt`, never `createdAt`.
 */
import { HOST_KEY_CHANGED } from "../../shared/run-errors.js";
import { VERIFY_FULL_BYTES, VERIFY_FULL_FILES, VERIFY_QUICK_PAGE } from "../../shared/verify-limits.js";
import type { Run, RunKind, RunStatus, VerifyMode } from "./run-types.js";

/** The counters the progress maths reads; a run without a kind is a transfer run (as StatusInput). */
export type RunProgress = Pick<
  Run,
  "status" | "filesTotal" | "filesDone" | "filesSkipped" | "filesFailed" | "filesDeleted" | "bytesTotal" | "bytesDone" | "startedAt" | "endedAt"
> & { kind?: RunKind; verifyMode?: VerifyMode | null };

export interface ProgressView {
  percent: number;
  /** Files handled (copied, skipped or failed) of the total, e.g. "796 / 1,284". */
  filesLine: string;
  /** "2.0 / 3.2 GB", or the bytes done while the total is unknown. */
  bytesLine: string;
  /**
   * "3 deleted at the destination" when mirror deletions removed destination files, else null (it
   * says where, so it never reads as source files deleted). Shown beside the files
   * line, never in it or in the percent: a failed deletion is already in filesTotal and filesFailed.
   */
  deleted: string | null;
  /**
   * The measured rate: "18 MB/s", or for many small files the file rate, "38 files/min · 2.2 kB/s"
   * ("120 files/min" when the files hold no bytes); null without one (and for a finished run).
   * Always null for a verify run: a rate of batches landing is no speed.
   */
  speedText: string | null;
  /** SPEED_HINT exactly when speedText shows the file rate, else null. */
  speedHint: string | null;
  etaSeconds: number | null;
  /**
   * "about 3 min left"; null without a measured rate, outside the transfer phase, or when terminal.
   * For a verify run: from the whole run so far, see verifyPace; null while it is not checking.
   */
  etaText: string | null;
  terminal: boolean;
}

const TERMINAL: readonly RunStatus[] = ["succeeded", "succeeded_with_errors", "failed", "cancelled"];

export const isTerminalStatus = (s: RunStatus): boolean => TERMINAL.includes(s);

const counter = new Intl.NumberFormat("en-US");
export const formatCount = (n: number): string => counter.format(n);

const UNITS = ["B", "kB", "MB", "GB", "TB", "PB"] as const;

/** Decimal units (as the mockups and most storage providers count): "3.2 GB", "18 MB". */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 1000) return `${Math.max(0, Math.round(Number.isFinite(n) ? n : 0))} B`;
  let i = Math.min(UNITS.length - 1, Math.floor(Math.log10(n) / 3));
  let value = n / 1000 ** i;
  let text = value < 10 ? value.toFixed(1) : value.toFixed(0);
  // 999.96 kB rounds to "1000": move up a unit instead.
  if (Number(text) >= 1000 && i < UNITS.length - 1) {
    i += 1;
    value = n / 1000 ** i;
    text = value.toFixed(1);
  }
  return `${text} ${UNITS[i]}`;
}

/** The done amount in the total's unit: "1.0 / 2.0 GB". */
function bytesPair(done: number, total: number): string {
  if (total < 1000) return `${Math.round(done)} / ${Math.round(total)} B`;
  const [, unit] = formatBytes(total).split(" ");
  const i = UNITS.indexOf(unit as (typeof UNITS)[number]);
  const scaled = (x: number) => {
    const v = x / 1000 ** i;
    return v < 10 ? v.toFixed(1) : v.toFixed(0);
  };
  return `${scaled(done)} / ${formatBytes(total)}`;
}

export function percentOf(run: RunProgress): number {
  if (run.status === "succeeded" || run.status === "succeeded_with_errors") return 100;
  let p = 0;
  if (run.bytesTotal > 0) p = (run.bytesDone / run.bytesTotal) * 100;
  else if (run.filesTotal > 0) p = (handled(run) / run.filesTotal) * 100;
  return Math.min(100, Math.max(0, Math.floor(p)));
}

const handled = (run: RunProgress) => run.filesDone + run.filesSkipped + run.filesFailed;

function etaTextOf(seconds: number): string {
  if (seconds < 5) return "less than 5 s left";
  if (seconds < 60) return `about ${Math.max(5, Math.round(seconds / 5) * 5)} s left`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `about ${minutes} min left`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `about ${h} h left` : `about ${h} h ${m} min left`;
}

/**
 * One poll of a transferring run: when, and the bytes and files handled so far. The rate comes
 * from the change between samples, never from a total: the planner credits unchanged (skipped)
 * files to bytesDone before the transfer starts, and startedAt also covers scan and plan time.
 */
export interface Sample {
  t: number;
  bytes: number;
  files: number;
}

export interface Rate {
  bytesPerSec: number | null;
  filesPerSec: number | null;
}

/** How far back the rate looks, and the shortest span it is computed over. */
export const RATE_WINDOW_MS = 30_000;
export const RATE_MIN_SPAN_MS = 5_000;

/**
 * The samples after a poll at `now`: only transferring runs are sampled (any other status starts
 * over, so the plan-time skip credit and the scan are never part of a window), and only the last
 * RATE_WINDOW_MS are kept. When `bytes_done` goes down (a multipart file restarted from its first
 * part), the window starts over too: across the drop it would read no speed, or too low a one.
 */
export function nextSamples(prev: readonly Sample[], run: RunProgress, now: number): Sample[] {
  if (run.status !== "transferring") return [];
  const last = prev[prev.length - 1];
  if (last !== undefined && run.bytesDone < last.bytes) return [{ t: now, bytes: run.bytesDone, files: handled(run) }];
  const kept = prev.filter((s) => s.t >= now - RATE_WINDOW_MS && s.t < now);
  return [...kept, { t: now, bytes: run.bytesDone, files: handled(run) }];
}

/** Bytes and files per second across the window; null until it spans 5 s with progress. */
export function rateFromSamples(samples: readonly Sample[]): Rate {
  const first = samples[0];
  const last = samples[samples.length - 1];
  const none: Rate = { bytesPerSec: null, filesPerSec: null };
  if (first === undefined || last === undefined) return none;
  const span = last.t - first.t;
  if (span < RATE_MIN_SPAN_MS) return none;
  const per = (d: number) => (d > 0 ? (d * 1000) / span : null);
  return { bytesPerSec: per(last.bytes - first.bytes), filesPerSec: per(last.files - first.files) };
}

/** Files finished in the rate window averaging under this many bytes are small files (1 MiB). */
export const SMALL_FILE_BYTES = 1_048_576;

/** How long the pages keep the samples the time left of a transfer run reads (10.9). */
export const ETA_WINDOW_MS = 600_000;
/** The shortest span a long rate is measured over: two landings, or the bytes' first move to the list's end. */
export const ETA_MIN_SPAN_MS = 60_000;

/**
 * What the pages keep of a transferring run for its time left (10.9): the samples of the last
 * ETA_WINDOW_MS, and whether the files moving are small. `small` is the verdict of the last
 * 30-second window in which anything moved (a file finished, or bytes were counted), by the test
 * progressView applies to that window; null until anything moved. Whenever the verdict changes,
 * all but the last 30 s of samples are dropped, so the long window never mixes the minutes of small
 * files with the minutes of a large one.
 */
export interface EtaWindow {
  samples: Sample[];
  small: boolean | null;
}

/** Whether a rate is that of small files: files finished, averaging under SMALL_FILE_BYTES (or with no bytes). */
const smallRate = (filesPerSec: number | null, bytesPerSec: number | null): boolean =>
  filesPerSec !== null && (bytesPerSec === null || bytesPerSec / filesPerSec < SMALL_FILE_BYTES);

/**
 * The window after a poll at `now`; the rules that start nextSamples over start it over too (any
 * status but transferring, and `bytes_done` going down). A pure function of the previous window,
 * the run and the time.
 */
export function nextEtaWindow(prev: EtaWindow | null, run: RunProgress, now: number): EtaWindow {
  if (run.status !== "transferring") return { samples: [], small: null };
  const sample: Sample = { t: now, bytes: run.bytesDone, files: handled(run) };
  const before = prev?.samples ?? [];
  const last = before[before.length - 1];
  if (last !== undefined && run.bytesDone < last.bytes) return { samples: [sample], small: null };
  let samples = [...before.filter((s) => s.t >= now - ETA_WINDOW_MS && s.t < now), sample];
  // The same window nextSamples keeps: the samples of the last RATE_WINDOW_MS.
  const recent = samples.filter((s) => s.t >= now - RATE_WINDOW_MS);
  const r = rateFromSamples(recent);
  let small = prev?.small ?? null;
  if (r.filesPerSec !== null || r.bytesPerSec !== null) {
    const verdict = smallRate(r.filesPerSec, r.bytesPerSec);
    if (small !== null && verdict !== small) samples = recent;
    small = verdict;
  }
  return { samples, small };
}

/** A sample whose count of files handled is above that of the sample before it in the list. */
const landingsOf = (samples: readonly Sample[]): Sample[] => samples.filter((s, i) => i > 0 && s.files > samples[i - 1]!.files);

/**
 * The long file rate (files a second): from the first landing in the window to the last, the
 * files handled between them over the time between them. Files land in batches, so a rate taken
 * between a window's two ends would depend on where they fall between landings. Null unless the
 * two landings are at least ETA_MIN_SPAN_MS apart and the last is not older at `now` than the
 * longest gap between two successive landings plus RATE_WINDOW_MS (a run whose files stopped
 * landing would otherwise keep its last estimate for ten minutes).
 */
function longFileRate(samples: readonly Sample[], now: number): number | null {
  const landings = landingsOf(samples);
  const first = landings[0];
  const last = landings[landings.length - 1];
  if (first === undefined || last === undefined || last.t - first.t < ETA_MIN_SPAN_MS) return null;
  let longestGap = 0;
  for (let i = 1; i < landings.length; i++) longestGap = Math.max(longestGap, landings[i]!.t - landings[i - 1]!.t);
  if (now - last.t > longestGap + RATE_WINDOW_MS) return null;
  const files = last.files - first.files;
  return files > 0 ? (files * 1000) / (last.t - first.t) : null;
}

/**
 * The long byte rate (bytes a second): from the last sample before the bytes first moved in the
 * window to its last sample, once that spans ETA_MIN_SPAN_MS (landing to landing, for bytes). The
 * leading samples whose bytes did not move are left out: after the verdict changes, the 30 s kept
 * can hold mostly the wait before a large file's first bytes, which would read up to about twice
 * the time left.
 */
function longByteRate(samples: readonly Sample[]): number | null {
  let i = 0;
  while (i + 1 < samples.length && samples[i + 1]!.bytes === samples[i]!.bytes) i++;
  const first = samples[i];
  const last = samples[samples.length - 1];
  if (first === undefined || last === undefined || last.t - first.t < ETA_MIN_SPAN_MS) return null;
  return rateFromSamples(samples.slice(i)).bytesPerSec;
}

/**
 * The time left from the long window, or null for "today's computation from the 30-second
 * rates". Small, and a long file rate exists: the files left at it. Not small: the larger of the
 * two long estimates that exist (the file one only with a long file rate, the byte one only with a
 * long byte rate).
 */
function longEstimate(run: RunProgress, now: number, w: EtaWindow): number | null {
  const filesLeft = Math.max(0, run.filesTotal - handled(run));
  const bytesLeft = Math.max(0, run.bytesTotal - run.bytesDone);
  const filesPerSec = run.filesTotal > 0 ? longFileRate(w.samples, now) : null;
  const byFiles = filesPerSec === null ? null : filesLeft / filesPerSec;
  if (w.small === true) return byFiles;
  if (w.small !== false) return null;
  const bytesPerSec = run.bytesTotal > 0 ? longByteRate(w.samples) : null;
  const byBytes = bytesPerSec === null ? null : bytesLeft / bytesPerSec;
  return byFiles !== null && byBytes !== null ? Math.max(byFiles, byBytes) : (byFiles ?? byBytes);
}

/** Under the Speed value whenever it shows the file rate. */
export const SPEED_HINT =
  "Files finished in the last 30 seconds. With many small files the time goes to one request after another, so this is not your network speed.";

/** Files a minute: a whole number from 10 up ("1,240"), one decimal below ("3.0"). */
function filesPerMinText(filesPerSec: number): string {
  const perMin = filesPerSec * 60;
  const tenths = Math.round(perMin * 10) / 10;
  return tenths >= 10 ? formatCount(Math.round(perMin)) : tenths.toFixed(1);
}

/**
 * What the page last saw of a checking verify run: the amount counted (bytes when the run has a
 * byte total, else files handled) and when the page saw it become that; `at` is null while the
 * page has not seen it change (it was already that when the page opened), or when it changed
 * while the page was not polling (see VERIFY_MARK_MAX_GAP_MS). `seenAt`: the page's last
 * successful poll of the run.
 *
 * The batches of small objects the page watched land (10.9; a full verify reads them): `files`,
 * the files handled it last saw; `objectBytes`, the bytes counted at the last landing of objects
 * it saw (or when it first saw the run), so the bytes of the steps of a large object count towards
 * the landing that counts that object; `batchStart`, when the batch now being checked started, as
 * far as the page saw it (null when it did not); and two sums, the objects of the watched batches
 * whose bytes per object were under SMALL_FILE_BYTES and the time those batches took. A mark
 * without them (one written by hand) has watched nothing.
 */
export interface VerifyMark {
  amount: number;
  at: number | null;
  seenAt: number;
  files?: number;
  objectBytes?: number;
  batchStart?: number | null;
  smallObjects?: number;
  smallMs?: number;
}

/**
 * The longest time between two polls for which a change in the count is taken to have happened at
 * the second one. Above the Jobs page's 5 s poll plus request time (the Run page polls every 2 s).
 * Polling stops while the tab is hidden, and a poll can fail or the computer sleep: a batch noticed
 * after a longer gap landed at some unknown time in it, so its time is not a measured batch time.
 * (The pace line then waits for VERIFY_TIMED_MIN_BATCHES batches, or for the next batch the page
 * watches land.)
 */
export const VERIFY_MARK_MAX_GAP_MS = 15_000;

/** An elapsed time shorter than this gives no verify estimate (a clock a little off, a run just started). */
export const VERIFY_MIN_ELAPSED_MS = 1_000;
/** A measured batch shorter than this needs no line: the count moves at nearly every poll. */
export const VERIFY_PACE_MIN_BATCH_S = 10;
/**
 * Batches a quick verify must have counted before the pace line gives a batch time the page did
 * not watch land (no settled mark: a page just opened, or one whose window is hidden while the
 * batches land, which stops its polls). That time is the whole run's average measured to now,
 * which holds up to one batch too many: after n batches it reads at most (n+1)/n long, so under
 * 20 % at 5 and under 4 % at 26. Owner's decision, 2026-11-21.
 */
export const VERIFY_TIMED_MIN_BATCHES = 5;

/** A verify run that is checking: the only state with a verify estimate or a pace line. */
const isChecking = (run: RunProgress) => run.kind === "verify" && run.status === "transferring";
/** What a verify run counts, as percentOf chooses: bytes when it has a byte total (full), else files handled. */
const verifyAmount = (run: RunProgress) => (run.bytesTotal > 0 ? run.bytesDone : handled(run));
const verifyTotal = (run: RunProgress) => (run.bytesTotal > 0 ? run.bytesTotal : run.filesTotal);

/**
 * The mark after a successful poll at `now`; null for any run that is not a verify run in
 * `transferring`. An unchanged amount keeps its time. A changed one gets `now` only when the
 * previous poll was at most VERIFY_MARK_MAX_GAP_MS before; after a longer gap it gets no time, so
 * the page reads as just opened until it sees the next batch land.
 *
 * The watched batches (10.9): a landing is a poll at which the files handled or the amount
 * changed. A batch is timed from the landing before it to its own, both seen within
 * VERIFY_MARK_MAX_GAP_MS of the poll before; the first batch of a run is timed from the run's
 * start when the page first saw the run with nothing counted (a verify run has no phase before
 * its first batch). A full verify's steps run one after another (`pageOf`, src/engine/verify.ts),
 * so the time between two landings is one batch's. A landing of objects whose bytes per object
 * (the bytes since the last landing of objects, over the objects it adds) are under
 * SMALL_FILE_BYTES, empty objects included, adds its objects and its time to the sums. A landing
 * of bytes alone (a step of a large object), a batch of larger objects, and a batch whose start the
 * page did not see add nothing; each starts the next batch's time when it was seen in time (else
 * the batch after it is not timed either). Counts that go down start the watch over.
 */
export function nextVerifyMark(prev: VerifyMark | null, run: RunProgress, now: number): VerifyMark | null {
  if (!isChecking(run)) return null;
  const amount = verifyAmount(run);
  const files = handled(run);
  const bytes = run.bytesDone;
  const at = prev === null ? null : prev.amount === amount ? prev.at : now - prev.seenAt <= VERIFY_MARK_MAX_GAP_MS ? now : null;
  const mark = { amount, at, seenAt: now };
  // A page that sees the run for the first time (or a mark that watched nothing, or counts gone down).
  const fresh = (): VerifyMark => ({
    ...mark,
    files,
    objectBytes: bytes,
    batchStart: files === 0 && bytes === 0 ? run.startedAt : null,
    smallObjects: 0,
    smallMs: 0,
  });
  if (prev === null || prev.files === undefined || prev.objectBytes === undefined) return fresh();
  if (files < prev.files || amount < prev.amount || bytes < prev.objectBytes) return fresh();
  const watched = { batchStart: prev.batchStart ?? null, smallObjects: prev.smallObjects ?? 0, smallMs: prev.smallMs ?? 0 };
  if (files === prev.files && amount === prev.amount) return { ...mark, files, objectBytes: prev.objectBytes, ...watched };
  const seen = now - prev.seenAt <= VERIFY_MARK_MAX_GAP_MS;
  let { smallObjects, smallMs } = watched;
  let objectBytes = prev.objectBytes;
  if (files > prev.files) {
    const perObject = (bytes - prev.objectBytes) / (files - prev.files);
    if (seen && watched.batchStart !== null && now > watched.batchStart && perObject < SMALL_FILE_BYTES) {
      smallObjects += files - prev.files;
      smallMs += now - watched.batchStart;
    }
    objectBytes = bytes;
  }
  return { ...mark, files, objectBytes, batchStart: seen ? now : null, smallObjects, smallMs };
}

/**
 * Seconds one unit (a byte, or a file) has taken, averaged over the whole run so far. A verify
 * run has no scan or plan phase and no skip credit, so the whole run is the honest window; the
 * 30-second one reads several times too fast right after a batch lands and nothing between two.
 * `settled`: measured to the moment the page saw the last batch land (mark), so it does not
 * drift while the next batch is checked; otherwise measured to `now` (a page just opened, or back
 * after a gap in its polls, see nextVerifyMark), which reads up to one batch too slow. The pace
 * line uses that reading only from VERIFY_TIMED_MIN_BATCHES batches on. Null before
 * anything is counted, without a start time, or when less than VERIFY_MIN_ELAPSED_MS has passed.
 */
function verifyPace(run: RunProgress, now: number, mark: VerifyMark | null): { perUnit: number; elapsedS: number; settled: boolean } | null {
  if (!isChecking(run) || run.startedAt === null) return null;
  const amount = verifyAmount(run);
  if (amount <= 0) return null;
  const settled = mark !== null && mark.at !== null && mark.amount === amount;
  const elapsed = (settled ? (mark.at as number) : now) - run.startedAt;
  if (elapsed < VERIFY_MIN_ELAPSED_MS) return null;
  return { perUnit: elapsed / 1000 / amount, elapsedS: elapsed / 1000, settled };
}

/**
 * A full verify's time left (10.9): the pace of the kind of object that is left. "Small" is under
 * SMALL_FILE_BYTES, for the objects left (bytes left over objects left) and for those checked
 * (bytes counted over objects counted; bytes with no object counted yet are a large object's).
 * - Left small, and the page watched batches of small objects land: the objects left at that pace.
 * - Left small, checked small: the objects left at the whole run's pace per object.
 * - Left large, checked large: the bytes left at the whole run's pace per byte (as before).
 * - Otherwise none. Left small and checked large: the whole run's pace per object holds the large
 *   objects' time (one object of 5 GB would turn 11 minutes into hours). Left large and checked
 *   small: the bytes of small objects were timed by their requests, not by their size.
 * Nothing left to count by objects: the bytes left at the pace per byte, as before.
 */
function fullVerifyEta(run: RunProgress, now: number, mark: VerifyMark | null): number | null {
  const pace = verifyPace(run, now, mark);
  const objectsLeft = Math.max(0, run.filesTotal - handled(run));
  const bytesLeft = Math.max(0, run.bytesTotal - run.bytesDone);
  if (objectsLeft === 0) return pace === null ? null : bytesLeft * pace.perUnit;
  const checked = handled(run);
  const leftSmall = bytesLeft / objectsLeft < SMALL_FILE_BYTES;
  const checkedSmall = checked > 0 && run.bytesDone / checked < SMALL_FILE_BYTES;
  const smallObjects = mark?.smallObjects ?? 0;
  const watched = smallObjects > 0 ? (mark?.smallMs ?? 0) / 1000 / smallObjects : null;
  if (leftSmall) {
    if (watched !== null) return objectsLeft * watched;
    return checkedSmall && pace !== null ? (objectsLeft * pace.elapsedS) / checked : null;
  }
  return !checkedSmall && pace !== null ? bytesLeft * pace.perUnit : null;
}

/**
 * A span of time for the pace line: to the nearest 5 s under 10 min ("45 s", "1 min",
 * "1 min 45 s"), else to the nearest minute ("10 min", "1 h 7 min", "2 h").
 */
function spanText(seconds: number): string {
  const r = Math.round(seconds / 5) * 5;
  if (r < 60) return `${r} s`;
  if (r < 600) return r % 60 === 0 ? `${r / 60} min` : `${Math.floor(r / 60)} min ${r % 60} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}
/** Seconds a file: one decimal under 10 s ("0.5 s", "3.0 s"), else as spanText ("20 s"). */
const perFileText = (seconds: number) => (seconds < 9.95 ? `${seconds.toFixed(1)} s` : spanText(seconds));

/**
 * The line under a verify run's progress bar; null when there is none (not a verify run that is
 * checking, nothing to check, no mode, or a quick verify of more than VERIFY_QUICK_PAGE files whose
 * batches take under VERIFY_PACE_MIN_BATCH_S). Before the first batch is counted it says why nothing shows yet;
 * after, that the count moves a batch at a time, with the batch time once the page has seen a
 * batch land (`mark`, see nextVerifyMark) or, without that, once VERIFY_TIMED_MIN_BATCHES batches
 * are counted (then from the whole run measured to `now`). A full verify's batches vary, so it has
 * none, and a quick verify of VERIFY_QUICK_PAGE files or fewer has had no whole batch to time.
 */
export function verifyPaceLine(run: RunProgress, now: number, mark: VerifyMark | null = null): string | null {
  if (!isChecking(run) || run.filesTotal <= 0) return null;
  if (run.verifyMode !== "quick" && run.verifyMode !== "full") return null;
  const counted = handled(run) > 0 || run.bytesDone > 0;
  if (run.verifyMode === "full") {
    const batch = `up to ${formatCount(VERIFY_FULL_FILES)} files or ${formatBytes(VERIFY_FULL_BYTES)}`;
    return counted
      ? `Files are checked in batches of ${batch}, so the count moves in jumps.`
      : `Checking the first batch (${batch}). The count appears when it is done; on a slow remote this can take several minutes.`;
  }
  const page = formatCount(VERIFY_QUICK_PAGE);
  if (!counted) {
    const what = run.filesTotal > VERIFY_QUICK_PAGE ? `the first ${page} files` : "the files";
    return `Checking ${what}. The count appears when they are done; on a slow remote this can take a few minutes.`;
  }
  const jumps = `Files are checked ${page} at a time, so the count moves in jumps.`;
  // One batch or less: its time would be the per-file time × VERIFY_QUICK_PAGE, never measured.
  if (run.filesTotal <= VERIFY_QUICK_PAGE) return jumps;
  const pace = verifyPace(run, now, mark);
  if (pace === null) return jumps;
  // No batch watched: the whole run's average to now, once enough batches are counted for it to
  // read close (VERIFY_TIMED_MIN_BATCHES). A watched batch (settled) is exact at any count.
  if (!pace.settled && handled(run) < VERIFY_TIMED_MIN_BATCHES * VERIFY_QUICK_PAGE) return jumps;
  // Quick mode has no byte total, so perUnit is seconds a file.
  const batch = pace.perUnit * VERIFY_QUICK_PAGE;
  if (batch < VERIFY_PACE_MIN_BATCH_S) return null;
  return (
    `Files are checked ${page} at a time. On this remote a batch takes about ${spanText(batch)} ` +
    `(about ${perFileText(pace.perUnit)} a file), so the count moves in jumps.`
  );
}

/**
 * The run as the screens show it. Speed and ETA need a measured `rate` (see rateFromSamples) and
 * a transferring run; a finished run shows neither (the API has no transferred-only byte count).
 * `now` is read only by the long window (`eta`, the age of its last landing) and a verify run.
 *
 * A verify run that is checking never uses `rate` and never shows Speed: its estimate is what is
 * left at the whole run's average pace (verifyPace), measured to the moment the page saw the last
 * batch land when `mark` (see nextVerifyMark) holds the amount now counted, else to `now`. Null
 * before the first batch is counted, without a start time, or under VERIFY_MIN_ELAPSED_MS in. A
 * full verify (one with a byte total) estimates from the pace of the kind of object that is left
 * (fullVerifyEta), and shows none while that pace was not measured; a quick verify as before.
 *
 * Speed and its hint read the 30-second `rate` alone: when the files finished in it average under
 * SMALL_FILE_BYTES (or carry no bytes), Speed shows the file rate. Today's computation of the time
 * left reads the same window: for small files, the files left at the file rate (a byte rate
 * measured while small files move is request latency, not bandwidth, so it never extrapolates the
 * bytes left: a large pending file would turn minutes into hours); otherwise the larger of the
 * byte and file estimates that exist. Files land unevenly, so 30 s holds no landing or one, and
 * reads nothing or more than twice the pace (10.9: 9.6 files a minute where the run made 22). With
 * the long window (`eta`, nextEtaWindow) the time left is instead (longEstimate): small, and a
 * long file rate exists (two landings a minute apart, the last not stale), the files left at it;
 * not small, the larger of the long estimates that exist (the byte one once a minute has passed
 * since the bytes first moved in the window). In every
 * other case, exactly today's computation: a page open under a minute, the time before the second
 * landing, the minute after the verdict changed, and a run that has stopped landing.
 *
 * Known and left: until the page has seen two landings a minute apart, a run that lands in
 * batches reads as before: too short a time for up to 30 s after the first batch it sees, then
 * nothing (at 22 files a minute in batches of 50, the page's first two and a half minutes). Small
 * files landing in batches beside a large file that is moving gain nothing either: a window with
 * bytes and no finished file is not small, so the verdict flips at every landing, the long list is
 * dropped each time, and the page reads as before. A large file that finishes within the 30 s
 * before the first batch of small files lands is the first landing of the kept list, so the long
 * file rate reads fast until that landing leaves the window (ten minutes). A large file that
 * stalls keeps an estimate from the long byte rate, rising slowly, for up to ten minutes while
 * Speed is blank: the staleness rule applies to the file rate only. While only small files
 * finish, a large pending file adds nothing to the estimate until it starts moving; and a large
 * file already moving is ignored too, for as long as the small files finishing beside it keep the
 * window's average under SMALL_FILE_BYTES (its bytes then read as part of the small files' rate).
 */
export function progressView(
  run: RunProgress,
  now: number,
  rate: Rate | null = null,
  mark: VerifyMark | null = null,
  eta: EtaWindow | null = null,
): ProgressView {
  const terminal = isTerminalStatus(run.status);
  const live = !isChecking(run) && !terminal && run.status === "transferring" && rate !== null;

  let speedText: string | null = null;
  let speedHint: string | null = null;
  let etaSeconds: number | null = null;
  if (live) {
    // rateFromSamples never returns 0; a rate of 0 is treated as no rate, as before.
    const filesPerSec = rate.filesPerSec !== null && rate.filesPerSec > 0 ? rate.filesPerSec : null;
    const bytesPerSec = rate.bytesPerSec !== null && rate.bytesPerSec > 0 ? rate.bytesPerSec : null;
    const small = filesPerSec !== null && (bytesPerSec === null || bytesPerSec / filesPerSec < SMALL_FILE_BYTES);
    const filesLeft = Math.max(0, run.filesTotal - handled(run));
    const bytesLeft = Math.max(0, run.bytesTotal - run.bytesDone);
    const byFiles = filesPerSec !== null && run.filesTotal > 0 ? filesLeft / filesPerSec : null;
    const byBytes = bytesPerSec !== null && run.bytesTotal > 0 ? bytesLeft / bytesPerSec : null;

    if (small) {
      etaSeconds = byFiles;
      const files = `${filesPerMinText(filesPerSec)} files/min`;
      speedText = bytesPerSec === null ? files : `${files} · ${formatBytes(bytesPerSec)}/s`;
      speedHint = SPEED_HINT;
    } else {
      etaSeconds = byFiles !== null && byBytes !== null ? Math.max(byFiles, byBytes) : (byFiles ?? byBytes);
      if (bytesPerSec !== null) speedText = `${formatBytes(bytesPerSec)}/s`;
    }
    const long = eta === null ? null : longEstimate(run, now, eta);
    if (long !== null) etaSeconds = long;
  }
  if (isChecking(run)) {
    // Decision 1 (owner, 2026-11-20): the whole run's average, never the 30-second window; no Speed (R3).
    if (run.bytesTotal > 0) {
      etaSeconds = fullVerifyEta(run, now, mark);
    } else {
      const pace = verifyPace(run, now, mark);
      const total = verifyTotal(run);
      if (pace !== null && total > 0) etaSeconds = Math.max(0, total - verifyAmount(run)) * pace.perUnit;
    }
  }

  return {
    percent: percentOf(run),
    filesLine: `${formatCount(handled(run))} / ${formatCount(run.filesTotal)}`,
    bytesLine: run.bytesTotal > 0 ? bytesPair(run.bytesDone, run.bytesTotal) : formatBytes(run.bytesDone),
    deleted: run.filesDeleted > 0 ? `${formatCount(run.filesDeleted)} deleted at the destination` : null,
    speedText,
    speedHint,
    etaSeconds,
    etaText: etaSeconds === null ? null : etaTextOf(etaSeconds),
    terminal,
  };
}

const MINUTE_MS = 60_000;

/**
 * A length of time for people (Ruling R16): whole minutes rounded down, at most two units, a zero
 * second unit left out. "under a minute", "4 min", "3 h", "25 h 26 min" up to 48 hours, then
 * "2 d", "3 d 5 h" (days never show minutes). "—" for a negative or non-finite value.
 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const minutes = Math.floor(ms / MINUTE_MS);
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) {
    const m = minutes % 60;
    return m === 0 ? `${hours} h` : `${hours} h ${m} min`;
  }
  const days = formatCount(Math.floor(hours / 24));
  const h = hours % 24;
  return h === 0 ? `${days} d` : `${days} d ${h} h`;
}

/** The parts of a run the time texts read. */
export type RunTimes = Pick<Run, "status" | "startedAt" | "endedAt">;

const succeeded = (s: RunStatus): boolean => s === "succeeded" || s === "succeeded_with_errors";

/**
 * The Run page's line under the title, counted from `startedAt` (the wait in the queue is not the
 * run) to `endedAt`, or while the run is active to `now`. `when` formats an instant (the page
 * passes `(at) => formatWhen(at, now, zone)`), so this stays free of time zones.
 * Active (cancelling too): "Running for 3 h 12 min", "Waiting to start" before a start, "Running"
 * when the start is after `now` (the browser's clock behind the server's). Succeeded: "Finished
 * <when> · took 25 h 26 min"; failed or cancelled: "Ended <when> · ran for 4 min". Without a start,
 * or with an end before the start, no duration; without an end, "Finished" or "Ended" alone.
 */
export function runTimeLine(run: RunTimes, now: number, when: (at: number) => string): string {
  if (!isTerminalStatus(run.status)) {
    if (run.startedAt === null) return "Waiting to start";
    const running = formatDuration(now - run.startedAt);
    return running === "—" ? "Running" : `Running for ${running}`;
  }
  const done = succeeded(run.status);
  const lead = done ? "Finished" : "Ended";
  if (run.endedAt === null) return lead;
  const head = `${lead} ${when(run.endedAt)}`;
  if (run.startedAt === null) return head;
  const took = formatDuration(run.endedAt - run.startedAt);
  if (took === "—") return head;
  return `${head} · ${done ? "took" : "ran for"} ${took}`;
}

/**
 * The short value for a list of runs: "25 h 26 min", "4 min", "under a minute" for a run that has
 * ended (from `startedAt` to `endedAt`), "running…" or "waiting" for an active one, and "—" when
 * an ended run lacks either time or ended before it started. A list shows nothing for "—".
 */
export function runTook(run: RunTimes): string {
  if (!isTerminalStatus(run.status)) return run.startedAt === null ? "waiting" : "running…";
  if (run.startedAt === null || run.endedAt === null) return "—";
  return formatDuration(run.endedAt - run.startedAt);
}

export type StepState = "done" | "current" | "todo";

export interface PhaseStep {
  key: "scan" | "plan" | "transfer" | "finalize" | "check" | "finish";
  label: string;
  state: StepState;
}

const PHASES: readonly Omit<PhaseStep, "state">[] = [
  { key: "scan", label: "Scan" },
  { key: "plan", label: "Plan" },
  { key: "transfer", label: "Transfer" },
  { key: "finalize", label: "Finalize" },
];

/** A verify run never scans, plans or transfers: it checks the copies, then finishes. */
const VERIFY_PHASES: readonly Omit<PhaseStep, "state">[] = [
  { key: "check", label: "Check" },
  { key: "finish", label: "Finish" },
];

/** A run (or, for a transfer run, its status alone), for phaseSteps. A run without a kind is a transfer run. */
export type PhaseInput = RunStatus | { status: RunStatus; kind?: RunKind };

/**
 * How far along a run is: scan → plan → transfer → finalize, or for a verify run check → finish;
 * null when that is unknown (failed, cancelling, cancelled).
 */
export function phaseSteps(run: PhaseInput): PhaseStep[] | null {
  const status = typeof run === "string" ? run : run.status;
  const kind = typeof run === "string" ? "transfer" : (run.kind ?? "transfer");
  const position: Partial<Record<RunStatus, number>> =
    kind === "verify"
      ? { queued: -1, transferring: 0, finalizing: 1, succeeded: 2, succeeded_with_errors: 2 }
      : { queued: -1, scanning: 0, planning: 1, transferring: 2, finalizing: 3, succeeded: 4, succeeded_with_errors: 4 };
  const at = position[status];
  if (at === undefined) return null;
  return (kind === "verify" ? VERIFY_PHASES : PHASES).map((p, i) => ({ ...p, state: i < at ? "done" : i === at ? "current" : "todo" }));
}

export type Tone = "ok" | "warn" | "info" | "neutral" | "danger";

const STATUS_LABELS: Record<RunStatus, string> = {
  queued: "Queued",
  scanning: "Scanning",
  planning: "Planning",
  transferring: "Transferring",
  finalizing: "Finalizing",
  succeeded: "Succeeded",
  succeeded_with_errors: "Succeeded with errors",
  failed: "Failed",
  cancelling: "Cancelling",
  cancelled: "Cancelled",
};

/**
 * What runStatusView reads of a run; a run without a kind is a transfer run. Without `filesDone`
 * a transfer run that finished with errors reads "Succeeded with N errors", as before.
 */
export type StatusInput = Pick<Run, "status" | "filesFailed"> & { kind?: RunKind; filesSkipped?: number; filesDone?: number };

/**
 * What the job's last transfer run left uncopied, as attentionOf (job-form.ts) reports it: its
 * failed files, and whether it failed. An `Attention` is one. A file that could not be copied has
 * no backup for a verify to check, so a clean verify must not read as a complete backup.
 */
export interface CopyGap {
  failedFiles: number;
  failedRun: boolean;
}

/**
 * Whether there is a gap to name: failed files or a failed run (attentionOf's rule; it gives null,
 * never an empty gap, but an Attention with only damaged copies is no gap).
 */
export const hasCopyGap = (gap: CopyGap | null | undefined): gap is CopyGap =>
  gap !== null && gap !== undefined && (gap.failedFiles > 0 || gap.failedRun);

/**
 * "1 failed file in last run", "1,234 failed files in last run", or (no failed file) "last run failed".
 * Call only when hasCopyGap(gap): an empty gap would read "last run failed".
 */
export function copyGapLabel(gap: CopyGap): string {
  const n = gap.failedFiles;
  if (n > 0) return `${formatCount(n)} ${n === 1 ? "failed file" : "failed files"} in last run`;
  return "last run failed";
}

/**
 * The status as a chip: label, colour tone, and whether the run is still active. A verify run
 * reads "Verifying", "Verified", "Problems found: N" (danger: damaged copies) or "N not
 * verified" (copies that could not be checked, which are never called problems); queued,
 * cancelling, cancelled and failed read as for any run. A clean verify reads "Verified · N failed
 * files in last run" (or "Verified · last run failed"; warn) when `gap`, the job's last transfer
 * run before it, left failed files or failed; `gap` changes no other label.
 *
 * A transfer run that finished with errors but copied nothing and skipped nothing reads
 * "Nothing copied: N errors" (danger). Only the label: its status stays `succeeded_with_errors`
 * (`failed` is a run that stopped, with a run error).
 */
export function runStatusView(run: StatusInput, gap?: CopyGap | null): { label: string; tone: Tone; active: boolean } {
  const active = !isTerminalStatus(run.status);
  if (run.kind === "verify") {
    const verify = verifyStatusView(run, active, gap);
    if (verify !== null) return verify;
  }
  switch (run.status) {
    case "succeeded":
      return { label: STATUS_LABELS.succeeded, tone: "ok", active };
    case "succeeded_with_errors": {
      const n = run.filesFailed;
      if (n > 0 && run.filesDone === 0 && (run.filesSkipped ?? 0) === 0) {
        return { label: `Nothing copied: ${formatCount(n)} ${n === 1 ? "error" : "errors"}`, tone: "danger", active };
      }
      const label = n > 0 ? `Succeeded with ${formatCount(n)} ${n === 1 ? "error" : "errors"}` : STATUS_LABELS.succeeded_with_errors;
      return { label, tone: "warn", active };
    }
    case "failed":
      return { label: STATUS_LABELS.failed, tone: "danger", active };
    case "cancelled":
      return { label: STATUS_LABELS.cancelled, tone: "neutral", active };
    case "cancelling":
      return { label: STATUS_LABELS.cancelling, tone: "warn", active };
    default:
      return { label: STATUS_LABELS[run.status], tone: "info", active };
  }
}

/**
 * A verify run's own labels; null for the statuses every run shares (queued, cancelling, cancelled,
 * failed). Only `succeeded` reads `gap`.
 */
function verifyStatusView(run: StatusInput, active: boolean, gap?: CopyGap | null): { label: string; tone: Tone; active: boolean } | null {
  switch (run.status) {
    case "succeeded":
      if (hasCopyGap(gap)) return { label: `Verified · ${copyGapLabel(gap)}`, tone: "warn", active };
      return { label: "Verified", tone: "ok", active };
    case "succeeded_with_errors": {
      if (run.filesFailed > 0) return { label: `Problems found: ${formatCount(run.filesFailed)}`, tone: "danger", active };
      const skipped = run.filesSkipped ?? 0;
      return { label: skipped > 0 ? `${formatCount(skipped)} not verified` : "Not fully verified", tone: "warn", active };
    }
    case "scanning":
    case "planning":
    case "transferring":
    case "finalizing":
      return { label: "Verifying", tone: "info", active };
    default:
      return null;
  }
}

/**
 * Whether the Run page offers "Retry failed" (owner's decision 2): only on a finished transfer run
 * with failed files that is still the job's latest transfer run (`latestTransferRunId`, null while
 * unknown), while no run of the job is active. It starts an ordinary run of the job, which skips
 * the finished files and tries the failed ones again.
 */
export function canRetryFailed(
  run: Pick<Run, "id" | "kind" | "status" | "filesFailed">,
  latestTransferRunId: string | null,
  jobHasActiveRun: boolean,
): boolean {
  return (
    run.kind !== "verify" &&
    isTerminalStatus(run.status) &&
    run.filesFailed > 0 &&
    latestTransferRunId === run.id &&
    !jobHasActiveRun
  );
}

/** The one sentence the run page and the remote form both give about a host key that changed. */
export const HOST_KEY_INTERCEPT_WARNING = "If you did not change this server's key, do not confirm — someone may be intercepting the connection.";

/**
 * What to do about a run error, shown under it; null when the error says enough on its own.
 * HOST_KEY_CHANGED comes from shared/run-errors.ts, the text the Workflow stores.
 */
export function runErrorHint(error: string | null): string | null {
  if (error !== HOST_KEY_CHANGED) return null;
  return (
    "Only if you changed the server's key yourself (for example, reinstalled the server): edit the remote, fetch the host key again, " +
    `compare it with the fingerprint the server itself shows, and confirm it. ${HOST_KEY_INTERCEPT_WARNING}`
  );
}
