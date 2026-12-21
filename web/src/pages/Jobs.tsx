/**
 * Jobs (spec §9.3, Main mockup): summary cards (next scheduled run, running now, needs
 * attention), then one card per job with its route, schedule and next run, the last run, and
 * "Run now" (disabled while a run is active; a 409 says it is already running). While any run is
 * active the list refreshes every 5 s (paused while the tab is hidden). A finished last run's
 * detail line ends with how long it took ("· took 4 min", runTook; Ruling R16).
 *
 * Plan 3D: the last result, the large-deletion approval and "Needs attention" read the job's
 * transfer runs only; a second line gives the latest verify run ("Verified <when>: OK", "N
 * problems", "N not verified", "Never verified"), from one `kind=verify` list. While the job's
 * latest finished transfer run left failed files or failed, a clean verify reads "Verified <when>
 * · N failed files in last run" (or "· last run failed"; amber) instead of ": OK": a file that
 * could not be copied has no backup to verify. A later run that copies it clears this, as it
 * clears "Needs attention". "Verify…" opens a
 * small panel in the card (Quick or Full, also the previous versions, and for a scheduled backup
 * its next run and what a verify does to it), then starts the verify and opens its run.
 *
 * When a mirror job's latest run skipped its deletions as more than half of the backup, the card
 * also offers "Run now and allow large deletions", behind a second click that names the count
 * being approved ("Delete up to N files", the run's `mirrorPending`). The request carries that
 * same count (`approvedCount`): the server lets the new run delete at most that many, and answers
 * 409 nothing_to_approve if the latest finished run skipped another count meanwhile (an idle tab
 * does not poll); the list then reloads and shows the new count. A latest run's warning is shown under its status.
 * Each card links to Browse for the job's backup (versions, downloads, restore).
 *
 * Under the schedule line, one line per remote of the job whose access has ended or ends within
 * two days (access-warnings.ts, from the remotes list). "Run now" and "Verify" on such a remote
 * are refused by the server (409 reconnect_needed, "Reconnect <name> first"), shown as the card's
 * message like any other refusal, and the list reloads, so a remote flagged since the page loaded
 * gets its line at once.
 *
 * Directly under the schedule line (before those), a line when the job's last scheduled occurrence
 * was skipped, because its previous run was still running (Task 8) or because one of its remotes
 * needed a reconnect (Task 8b, "Skipped today 02:00: <remote> needed a reconnect."): "Skipped
 * today 02:00: …", or "Skipped 3 times, last yesterday 02:00: …", the time worded as the page's
 * other times, on the job's clock (access-warnings.ts skipLine, from the job's `lastSkip`). It
 * stays until the job's next transfer run is created, so it is still there after the run in the
 * way has ended or the remote was reconnected.
 *
 * The Running now tile's time left reads, per active run, the 30-second rate, a longer window of
 * this page's polls (nextEtaWindow) and, for a verify run, its mark (nextVerifyMark); progress.ts,
 * plan 2026-11-29-pcloud-api, 10.9.
 *
 * The list is newest first by default (when the job was made), or by name: the Sort select above
 * it (job-sort.ts; plan 2026-11-29-pcloud-api, 10.10). The choice is kept in `history.state`
 * (replaced, never pushed), so it holds while the page is open and across a reload.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import {
  ApiFailure,
  getSettings,
  listJobs,
  listRemotes,
  listRuns,
  startRun,
  startVerify,
  type Job,
  type PublicRemote,
  type Run,
  type VerifyMode,
} from "../api.js";
import { jobAccessWarnings, skipLine } from "../access-warnings.js";
import { Chip, messageOf, ProgressBar } from "../components/ui.js";
import {
  approveDeletionLabel,
  canApproveLargeDeletion,
  keyLine,
  KIND_LABELS,
  largeDeletionApproval,
  attentionOf,
  attentionValue,
  loadLatestAndFinishedRuns,
  transformLabel,
  verifyResultLine,
  verifyScheduleNote,
} from "../job-form.js";
import {
  formatBytes,
  formatCount,
  nextEtaWindow,
  nextSamples,
  nextVerifyMark,
  progressView,
  rateFromSamples,
  runStatusView,
  runTook,
  type CopyGap,
  type EtaWindow,
  type Rate,
  type Sample,
  type VerifyMark,
} from "../progress.js";
import { isJobSort, JOB_SORTS, jobSortOf, sortJobs, withJobSort, type JobSort } from "../job-sort.js";
import { visibleName } from "../listing.js";
import { Link, navigate } from "../router.js";
import { browserZone, cronToPreset, formatWhen, sameClock, scheduleSummary } from "../schedule.js";
import { sentence, VERIFY_MODES } from "../text.js";
import { useFocusAfterRender } from "../use-focus.js";
import { usePolling } from "../use-polling.js";

/** Runs fetched at once to find each job's latest of a kind; a job missing from them is asked for alone. */
const RUNS_WINDOW = 200;
const REFRESH_MS = 5_000;
const ALREADY_RUNNING = "Already running — the current run must finish first.";

interface Data {
  jobs: Job[];
  remotes: Map<string, PublicRemote>;
  /** The latest transfer run of each job: the last result, the large-deletion approval, the active run. */
  runs: Map<string, Run>;
  /** The latest finished transfer run of each job: "Needs attention" (its failures stay while a new run is active). */
  finishedRuns: Map<string, Run>;
  /** The latest verify run of each job. */
  verifies: Map<string, Run>;
  /** The latest finished verify run of each job: "Needs attention" (damage stays while a new verify runs). */
  finishedVerifies: Map<string, Run>;
  /** Per active run, the transfer rate measured between this page's polls (see progress.ts). */
  rates: Map<string, Rate>;
  /** Per active run, the longer window its time left reads (nextEtaWindow; 10.9). */
  windows: Map<string, EtaWindow>;
  /** When this page last saw each checking verify run's count move (see nextVerifyMark). */
  marks: Map<string, VerifyMark>;
}

const folderLabel = (path: string) => (path === "" ? "/" : visibleName(path));

/** Not a type guard: its false branch must not narrow a defined run away (to `never`). */
const isActive = (r: Run | undefined): boolean => r !== undefined && runStatusView(r).active;

/** The job's active run, of either kind (a job has at most one). */
function activeRunOf(data: Data, jobId: string): Run | undefined {
  const transfer = data.runs.get(jobId);
  if (transfer !== undefined && isActive(transfer)) return transfer;
  const verify = data.verifies.get(jobId);
  return verify !== undefined && isActive(verify) ? verify : undefined;
}

export function Jobs() {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fingerprint, setFingerprint] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [sort, setSort] = useState<JobSort>(() => jobSortOf(history.state));
  const sortId = useId();

  const samplesRef = useRef(new Map<string, Sample[]>());
  const windowsRef = useRef(new Map<string, EtaWindow>());
  const marksRef = useRef(new Map<string, VerifyMark>());

  const load = useCallback(async () => {
    try {
      const [jobs, remotes] = await Promise.all([listJobs(), listRemotes()]);
      const ids = jobs.map((j) => j.id);
      const [transferRuns, verifyRuns] = await Promise.all([
        loadLatestAndFinishedRuns(ids, (opts) => listRuns(opts), RUNS_WINDOW, "transfer"),
        loadLatestAndFinishedRuns(ids, (opts) => listRuns(opts), RUNS_WINDOW, "verify"),
      ]);
      const runs = transferRuns.latest;
      const verifies = verifyRuns.latest;
      const at = Date.now();
      const rates = new Map<string, Rate>();
      const kept = new Map<string, Sample[]>();
      const windows = new Map<string, EtaWindow>();
      const marks = new Map<string, VerifyMark>();
      for (const run of [...runs.values(), ...verifies.values()]) {
        const samples = nextSamples(samplesRef.current.get(run.id) ?? [], run, at);
        if (samples.length > 0) {
          kept.set(run.id, samples);
          rates.set(run.id, rateFromSamples(samples));
        }
        const etaWindow = nextEtaWindow(windowsRef.current.get(run.id) ?? null, run, at);
        if (etaWindow.samples.length > 0) windows.set(run.id, etaWindow);
        const mark = nextVerifyMark(marksRef.current.get(run.id) ?? null, run, at);
        if (mark !== null) marks.set(run.id, mark);
      }
      samplesRef.current = kept;
      windowsRef.current = windows;
      marksRef.current = marks;
      setData({
        jobs,
        remotes: new Map(remotes.map((r) => [r.id, r])),
        runs,
        finishedRuns: transferRuns.finished,
        verifies,
        finishedVerifies: verifyRuns.finished,
        rates,
        windows,
        marks,
      });
      setNow(Date.now());
      setError(null);
    } catch (err) {
      setError(messageOf(err));
    }
  }, []);

  useEffect(() => {
    void load();
    getSettings().then(
      (s) => setFingerprint(s.fingerprint),
      () => setFingerprint(null),
    );
  }, [load]);

  const anyActive = data?.jobs.some((j) => activeRunOf(data, j.id) !== undefined) ?? false;
  const sorted = useMemo(() => (data === null ? [] : sortJobs(data.jobs, sort)), [data, sort]);
  const chooseSort = (value: string) => {
    if (!isJobSort(value)) return;
    setSort(value);
    history.replaceState(withJobSort(history.state, value), "", `${location.pathname}${location.search}${location.hash}`);
  };
  usePolling(load, REFRESH_MS, anyActive);
  // Only what is true of these jobs: plain-copy and decrypt jobs store files in the clear.
  const line = keyLine(data?.jobs ?? null);

  return (
    <section className="page">
      <header className="page-head-row">
        <div className="page-head">
          <h1 tabIndex={-1}>Jobs</h1>
          <p className="lede">
            Backups and migrations between your remotes.
            {fingerprint !== null && (
              <>
                {" "}
                {line.lead} <code className="key-fp">{fingerprint}</code>.{line.note !== null && ` ${line.note}`}
              </>
            )}
          </p>
        </div>
        <Link to="/jobs/new" className="button button-primary">
          <PlusIcon />
          New job
        </Link>
      </header>

      <div aria-live="polite" className="live">
        {error !== null && <p className="alert alert-error">{error}</p>}
      </div>

      {data === null && error === null && <p className="muted">Loading…</p>}
      {data !== null && <Summary data={data} now={now} />}
      {data !== null && data.jobs.length === 0 && (
        <div className="empty">
          No jobs yet.{" "}
          {data.remotes.size < 2 ? (
            <>
              A job copies from one remote to another, so <Link to="/remotes">add two remotes</Link> first.
            </>
          ) : (
            <Link to="/jobs/new">Create your first job</Link>
          )}
        </div>
      )}
      {data !== null && data.jobs.length > 0 && (
        <>
          <div className="inline-field job-list-sort">
            <label htmlFor={sortId}>Sort</label>
            <select id={sortId} value={sort} onChange={(e) => chooseSort(e.target.value)}>
              {JOB_SORTS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>
          <section aria-label="Job list" className="job-list">
            {sorted.map((job) => (
              <JobCard key={job.id} job={job} data={data} now={now} onChanged={load} />
            ))}
          </section>
        </>
      )}
    </section>
  );
}

function Summary({ data, now }: { data: Data; now: number }) {
  const zone = browserZone();
  const scheduled = data.jobs
    .filter((j) => j.nextRun !== null)
    .sort((a, b) => Date.parse(a.nextRun!) - Date.parse(b.nextRun!));
  const next = scheduled[0];
  const running = data.jobs.filter((j) => activeRunOf(data, j.id) !== undefined);
  const firstRun = running[0] === undefined ? undefined : activeRunOf(data, running[0].id);
  // The latest finished transfer run's failures, and damaged copies the latest finished verify found.
  const flagged = data.jobs.flatMap((j) => {
    const a = attentionOf(data.finishedRuns.get(j.id), data.finishedVerifies.get(j.id));
    return a === null ? [] : [{ job: j, a }];
  });

  let runningDetail = "Nothing is running";
  if (firstRun !== undefined) {
    const v = progressView(
      firstRun,
      now,
      data.rates.get(firstRun.id) ?? null,
      data.marks.get(firstRun.id) ?? null,
      data.windows.get(firstRun.id) ?? null,
    );
    runningDetail = [firstRun.kind === "verify" ? "Verifying" : null, `${v.percent}%`, v.etaText].filter(Boolean).join(" · ");
  }

  const attention = attentionValue(flagged.map((f) => f.a));

  return (
    <div className="summary-cards">
      <div className="summary-card">
        <span className="summary-label">Next scheduled run</span>
        <span className="summary-value">{next === undefined ? "None" : formatWhen(Date.parse(next.nextRun!), now, zone)}</span>
        <span className="summary-detail">{next === undefined ? "No backup has a schedule" : next.name}</span>
      </div>
      <div className="summary-card">
        <span className="summary-label">Running now</span>
        <span className="summary-value">
          {running.length} {running.length === 1 ? "job" : "jobs"}
        </span>
        <span className="summary-detail">{runningDetail}</span>
      </div>
      <div className="summary-card">
        <span className="summary-label">Needs attention</span>
        <span className={flagged.length > 0 ? "summary-value summary-value-warn" : "summary-value"}>{attention}</span>
        <span className="summary-detail">
          {flagged.length > 0 ? flagged.map((f) => f.job.name).join(", ") : "No failed files or damaged copies in the latest runs"}
        </span>
      </div>
    </div>
  );
}

function JobCard({ job, data, now, onChanged }: { job: Job; data: Data; now: number; onChanged: () => Promise<void> }) {
  const [starting, setStarting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  /** The first click on "Run now and allow large deletions" asks again. */
  const [confirmLarge, setConfirmLarge] = useState(false);
  /** The Verify panel is open. */
  const [verifying, setVerifying] = useState(false);
  const allowRef = useRef<HTMLButtonElement>(null);
  const cancelLargeRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLSpanElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const messageRef = useRef<HTMLParagraphElement>(null);
  const verifyRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const focusAfterRender = useFocusAfterRender();
  /** Bumped to move focus to the message once it has rendered. */
  const [focusMessage, setFocusMessage] = useState(0);
  /** Bumped to move focus back to the Verify… button (or, without it, the heading) once the panel has closed. */
  const [focusVerify, setFocusVerify] = useState(0);
  /** The latest transfer run: the last result and the large-deletion approval read only this one. */
  const run = data.runs.get(job.id);
  const verifyRun = data.verifies.get(job.id);
  const current = activeRunOf(data, job.id);
  const active = current !== undefined;
  const transferActive = isActive(run);
  const status = run === undefined ? null : runStatusView(run);
  /** How long the last run took (Ruling R16), after its end time; "—" adds nothing. */
  const lastTook = run === undefined ? "—" : runTook(run);
  const src = data.remotes.get(job.srcRemoteId)?.name ?? "Unknown remote";
  const dst = data.remotes.get(job.dstRemoteId)?.name ?? "Unknown remote";
  /** A source's or destination's access that has ended or ends soon (access-warnings.ts). */
  const accessWarnings = jobAccessWarnings(job, data.remotes, now);
  const zone = browserZone();
  /** The last skipped scheduled occurrence (Task 8), on the job's clock (the viewer's without a schedule). */
  const skipped = skipLine(job.lastSkip, job.schedule?.tz ?? zone, now);

  // One value for both the confirmation's label and its request: the server approves only the
  // count the user saw (an idle tab's data can be stale; a mismatch is 409 nothing_to_approve).
  const approval = largeDeletionApproval(run);
  const approvable = !active && canApproveLargeDeletion(job, run) && approval !== null;

  useEffect(() => {
    if (confirmLarge) cancelLargeRef.current?.focus();
  }, [confirmLarge]);

  useEffect(() => {
    if (focusMessage > 0) messageRef.current?.focus();
  }, [focusMessage]);

  useEffect(() => {
    if (focusVerify > 0) (verifyRef.current ?? headingRef.current)?.focus();
  }, [focusVerify]);

  // A pending approval was given for the counts of one run: when polling brings a newer latest run,
  // it is withdrawn. Focus inside the confirmation moves to the approval button if the new run
  // offers it again, else to the job's heading.
  const runId = run?.id;
  const seenRunId = useRef(runId);
  useEffect(() => {
    if (seenRunId.current === runId) return;
    seenRunId.current = runId;
    const hadFocus = confirmRef.current?.contains(document.activeElement) === true;
    setConfirmLarge(false);
    if (hadFocus) focusAfterRender(() => allowRef.current ?? headingRef.current);
  }, [runId, focusAfterRender]);

  // A run that starts elsewhere while the Verify panel is open closes it; focus inside it goes to
  // the heading (the Verify… button is gone while a run is active).
  useEffect(() => {
    if (!active || !verifying) return;
    const hadFocus = panelRef.current?.contains(document.activeElement) === true;
    setVerifying(false);
    if (hadFocus) setFocusVerify((n) => n + 1);
  }, [active, verifying]);

  const closeVerify = () => {
    setVerifying(false);
    setFocusVerify((n) => n + 1);
  };

  const runNow = async (approve: { allowLargeDeletion: true; approvedCount: number } | null = null) => {
    const allowLargeDeletion = approve !== null;
    if (starting) return;
    setStarting(true);
    setMessage(null);
    try {
      const { runId } = await (approve !== null ? startRun(job.id, approve) : startRun(job.id));
      navigate(`/runs/${encodeURIComponent(runId)}`);
    } catch (err) {
      setConfirmLarge(false);
      const runActive = err instanceof ApiFailure && err.code === "run_active";
      // The count shown is no longer the one waiting (another run ended): the reload shows the new one.
      const nothingToApprove = err instanceof ApiFailure && err.code === "nothing_to_approve";
      // A remote flagged since the page loaded: the reload shows its "has ended" line with the message.
      const reconnectNeeded = err instanceof ApiFailure && err.code === "reconnect_needed";
      setMessage(runActive ? ALREADY_RUNNING : messageOf(err));
      // The button that was used goes away (the confirmation closes; with a run active, the card
      // shows "View run" instead): focus moves to the message that says why.
      if (allowLargeDeletion || runActive) setFocusMessage((n) => n + 1);
      if (runActive || nothingToApprove || reconnectNeeded) void onChanged();
      setStarting(false);
    }
  };

  const verifyNow = async (mode: VerifyMode, versions: boolean) => {
    if (starting) return;
    setStarting(true);
    setMessage(null);
    try {
      const { runId } = await startVerify(job.id, { mode, versions });
      navigate(`/runs/${encodeURIComponent(runId)}`);
    } catch (err) {
      const runActive = err instanceof ApiFailure && err.code === "run_active";
      // nothing_to_verify and the rest: the server's fixed sentence.
      setMessage(runActive ? ALREADY_RUNNING : messageOf(err));
      // The panel closes, so its button goes away: focus moves to the message that says why.
      setVerifying(false);
      setFocusMessage((n) => n + 1);
      // reconnect_needed: the reload shows the destination's "has ended" line with the message.
      if (runActive || (err instanceof ApiFailure && err.code === "reconnect_needed")) void onChanged();
      setStarting(false);
    }
  };

  const schedule = job.kind === "backup" ? job.schedule : null;
  const preset = cronToPreset(schedule?.cron ?? null);
  let scheduleText = "Manual";
  let scheduleDetail = "Runs when you click Run now";
  if (schedule !== null) {
    scheduleText = scheduleSummary(preset, schedule.tz);
    if (!job.enabled) scheduleDetail = "Paused — not running on its schedule";
    else if (job.nextRun === null) scheduleDetail = "No upcoming run";
    else {
      const at = Date.parse(job.nextRun);
      scheduleDetail = `Next: ${formatWhen(at, now, schedule.tz)}`;
      if (!sameClock(schedule.tz, zone)) scheduleDetail += ` (${formatWhen(at, now, zone)} your time)`;
    }
  }

  return (
    <article className="job-card" aria-labelledby={`job-${job.id}`}>
      <div className="job-main">
        <h2 id={`job-${job.id}`} ref={headingRef} tabIndex={-1} className="job-name">
          {job.name}
        </h2>
        <p className="job-route">
          {src} <span className="job-path">{folderLabel(job.srcPath)}</span> <span aria-hidden="true">→</span>
          <span className="visually-hidden">to</span> {dst}{" "}
          <span className="job-path">{folderLabel(job.dstPath)}</span>
        </p>
        <div className="chips">
          {job.transform === "plain" ? (
            <Chip tone="neutral">{transformLabel(job)}</Chip>
          ) : (
            <span className="chip chip-accent">{transformLabel(job)}</span>
          )}
          <Chip tone="neutral">{KIND_LABELS[job.kind]}</Chip>
        </div>
      </div>

      <div className="job-col">
        <span className="job-col-label">Schedule</span>
        <span className="job-col-value">{scheduleText}</span>
        <span className="job-col-detail">{scheduleDetail}</span>
        {skipped !== null && <p className="remote-note-failed">{skipped}</p>}
        {accessWarnings.map((line) => (
          <p key={line} className="remote-note-failed">
            {line}
          </p>
        ))}
      </div>

      <div className="job-col">
        <span className="job-col-label">{transferActive ? "Current run" : "Last run"}</span>
        {run === undefined || status === null ? (
          <>
            <span className="job-col-value">Never run</span>
            <span className="job-col-detail">No runs yet</span>
          </>
        ) : transferActive ? (
          <ActiveRun run={run} now={now} label={status.label} rate={data.rates.get(run.id) ?? null} />
        ) : (
          <>
            <span className={`job-col-value tone-${status.tone}`}>{status.label}</span>
            {run.filesFailed > 0 || run.status === "failed" ? (
              <Link to={`/runs/${encodeURIComponent(run.id)}`} className="job-col-detail">
                {run.filesFailed > 0 ? "See failed files" : "See what went wrong"}
              </Link>
            ) : (
              <span className="job-col-detail">
                {formatCount(run.filesTotal)} {run.filesTotal === 1 ? "file" : "files"} · {formatBytes(run.bytesTotal)}
                {run.endedAt !== null ? ` · ${formatWhen(run.endedAt, now, zone)}` : ""}
                {lastTook !== "—" ? ` · took ${lastTook}` : ""}
              </span>
            )}
          </>
        )}
        {run !== undefined && run.warning !== null && <span className="job-col-detail job-col-warning">{sentence(run.warning)}</span>}
        <VerifyLine
          job={job}
          run={verifyRun}
          now={now}
          zone={zone}
          rate={verifyRun === undefined ? null : (data.rates.get(verifyRun.id) ?? null)}
          gap={attentionOf(data.finishedRuns.get(job.id), undefined)}
        />
      </div>

      <div className="job-actions">
        {current !== undefined ? (
          <Link to={`/runs/${encodeURIComponent(current.id)}`} className="button button-primary">
            {current.kind === "verify" ? "View verify run" : "View run"}
            <span className="visually-hidden"> of {job.name}</span>
          </Link>
        ) : (
          <button type="button" className="button button-outline" onClick={() => void runNow()} disabled={starting}>
            {starting && !verifying ? "Starting…" : "Run now"}
          </button>
        )}
        {approvable && !confirmLarge && (
          <button ref={allowRef} type="button" className="button button-danger-outline" onClick={() => setConfirmLarge(true)} disabled={starting}>
            Run now and allow large deletions<span className="visually-hidden"> for {job.name}</span>
          </button>
        )}
        {approvable && confirmLarge && (
          <span ref={confirmRef} className="job-confirm" role="group" aria-label={`Confirm allowing large deletions for ${job.name}`}>
            <button type="button" className="button button-danger button-tall" onClick={() => void runNow(approval)} disabled={starting}>
              {starting ? "Starting…" : approveDeletionLabel(approval?.approvedCount ?? 0)}
            </button>
            <button
              ref={cancelLargeRef}
              type="button"
              className="button button-tall"
              onClick={() => {
                setConfirmLarge(false);
                focusAfterRender(() => allowRef.current);
              }}
            >
              Cancel
            </button>
          </span>
        )}
        {!active && (
          <button
            ref={verifyRef}
            type="button"
            className="button button-tall"
            aria-expanded={verifying}
            onClick={() => (verifying ? closeVerify() : setVerifying(true))}
            disabled={starting}
          >
            Verify…<span className="visually-hidden"> the backup of {job.name}</span>
          </button>
        )}
        <Link to={`/jobs/${encodeURIComponent(job.id)}`} className="button button-tall">
          Edit<span className="visually-hidden"> {job.name}</span>
        </Link>
        <Link to={`/browse/job/${encodeURIComponent(job.id)}`} className="button button-tall">
          Browse<span className="visually-hidden"> the backup of {job.name}</span>
        </Link>
      </div>

      {verifying && !active && (
        <VerifyPanel job={job} now={now} starting={starting} panelRef={panelRef} onStart={verifyNow} onClose={closeVerify} />
      )}

      <div aria-live="polite" className="live job-message">
        {message !== null && (
          <p ref={messageRef} tabIndex={-1} className="alert alert-warn">
            {message}
          </p>
        )}
      </div>
    </article>
  );
}

/**
 * The card's line about the job's latest verify run, linking to its report. `gap`: what the job's
 * latest finished transfer run left uncopied (attentionOf), named on a clean verify's line.
 */
function VerifyLine({
  job,
  run,
  now,
  zone,
  rate,
  gap,
}: { job: Job; run: Run | undefined; now: number; zone: string; rate: Rate | null; gap: CopyGap | null }) {
  if (run !== undefined && runStatusView(run).active) {
    const v = progressView(run, now, rate);
    return (
      <Link to={`/runs/${encodeURIComponent(run.id)}`} className="job-col-detail">
        Verifying · {v.percent}%<span className="visually-hidden"> — the verify run of {job.name}</span>
      </Link>
    );
  }
  const line = verifyResultLine(run, now, zone, gap);
  return (
    <span className="job-col-detail job-verify-line">
      <span className={line.tone === "neutral" ? undefined : `tone-${line.tone}`}>{line.text}</span>
      {run !== undefined && (
        <>
          {" · "}
          <Link to={`/runs/${encodeURIComponent(run.id)}`}>
            Report<span className="visually-hidden"> of the latest verify of {job.name}</span>
          </Link>
        </>
      )}
    </span>
  );
}

/**
 * The Verify panel, inside the job's card: the depth (Quick or Full), whether the previous
 * versions are checked too, and for a scheduled backup its next run and what a verify does to
 * it. Focus starts on the chosen depth; Escape or Cancel closes it (focus back on Verify…).
 */
function VerifyPanel(props: {
  job: Job;
  now: number;
  starting: boolean;
  panelRef: RefObject<HTMLDivElement | null>;
  onStart: (mode: VerifyMode, versions: boolean) => Promise<void>;
  onClose: () => void;
}) {
  const { job, now, starting } = props;
  const [mode, setMode] = useState<VerifyMode>("quick");
  const [versions, setVersions] = useState(true);
  const firstRef = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const name = useId();
  const versionsId = useId();
  const note = verifyScheduleNote(job, now, browserZone());

  useEffect(() => {
    firstRef.current?.focus();
  }, []);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" && !starting) {
      e.stopPropagation();
      props.onClose();
    }
  };

  return (
    <div ref={props.panelRef} className="confirm-panel verify-panel" role="group" aria-labelledby={titleId} onKeyDown={onKeyDown}>
      <h3 id={titleId} className="verify-title">
        Verify the backup of {job.name}
      </h3>
      <p className="hint">Reads the copies at the destination and changes nothing there.</p>
      <fieldset className="choice-group" disabled={starting}>
        <legend className="field-label">How thoroughly?</legend>
        {(["quick", "full"] as const).map((m) => (
          <label key={m} className={mode === m ? "choice choice-selected" : "choice"}>
            <input ref={m === "quick" ? firstRef : undefined} type="radio" name={name} value={m} checked={mode === m} onChange={() => setMode(m)} />
            <span>
              <strong>{VERIFY_MODES[m].label}</strong>
              <span className="choice-hint">{VERIFY_MODES[m].hint}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="field-check">
        <input id={versionsId} type="checkbox" checked={versions} disabled={starting} onChange={(e) => setVersions(e.target.checked)} />
        <label htmlFor={versionsId}>Also check previous versions</label>
      </div>
      {note !== null && <p className="hint">{note}</p>}
      <div className="actions">
        <button type="button" className="button button-primary button-tall" onClick={() => void props.onStart(mode, versions)} disabled={starting}>
          {starting ? "Starting…" : `Start ${VERIFY_MODES[mode].label.toLowerCase()} verify`}
        </button>
        <button type="button" className="button button-tall" onClick={props.onClose} disabled={starting}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function ActiveRun({ run, now, label, rate }: { run: Run; now: number; label: string; rate: Rate | null }) {
  const v = progressView(run, now, rate);
  return (
    <>
      <span className="job-col-value tone-info">
        {label} · {v.percent}%
      </span>
      <ProgressBar value={v.percent} label={`${label}, ${v.percent}%`} />
    </>
  );
}

function PlusIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true" focusable="false">
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}
