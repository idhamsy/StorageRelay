/**
 * Run progress (spec §9.4, Run mockup) at /runs/:id, and the recent runs at /runs.
 *
 * The run page polls `GET /api/runs/:id` every 2 s while the run is active, stops once it is
 * terminal, pauses while the tab is hidden and catches up when it is shown again; a reload
 * picks the run up from the URL. It shows the phases (scan → plan → transfer → finalize), the
 * percent and ETA, files and bytes, skipped and failed counts, the failed files with the
 * server's fixed messages (paths exactly as the API returns them; nothing is derived here)
 * and a link to the Limits guide's section that explains those messages, and Cancel behind an inline confirmation. A run's warning (e.g. mirror deletions skipped) is
 * shown under its status, and files deleted by mirror deletions beside the files count.
 *
 * Plan 3D:
 * - "Retry failed" (owner's decision 2) on a finished transfer run with failed files that is still
 *   the job's latest transfer run, while no run of the job is active: one confirmation, then an
 *   ordinary run of the job and the page of the new run. On an older run a line points to the
 *   newer one instead.
 * - Deletions (a transfer run that deleted, reached the mirror phase, or has delete items): the
 *   deleted, skipped and failed deletions, each paged, with the item's fixed text.
 * - A verify run shows its own phases (check → finish), its counts (mode, objects checked,
 *   problems, not verified, and in full mode the data checked) and its findings: damaged copies
 *   and copies not verified apart, each with the fixed sentence of its code (text.ts).
 * - A verify run's page also shows what the job's last transfer run before it failed to copy, by
 *   the Jobs page's rule (attentionOf, transferBefore): an amber badge, a sentence with a link to
 *   that run at the top of the report, and a "Failed in last run" figure. A file that could not be
 *   copied has no backup to verify, so a clean verify must not read as a complete backup.
 * - A transferring run's time left also reads the longer window this page keeps of it (EtaWindow,
 *   nextEtaWindow; plan 2026-11-29-pcloud-api, 10.9); Speed reads the 30-second rate alone.
 * - A checking verify run's time left comes from the whole run so far (progressView with the mark
 *   of when the page last saw its count move; a full verify, from the batches of small objects
 *   the page watched land when small objects are left), and a line under its progress bar says the count
 *   moves a batch at a time (verifyPaceLine); not a live region, so it is not read out each batch.
 * - The status line for screen readers is always mounted; only its text changes.
 *
 * How long a run took (Ruling R16, runTimeLine): a plain line under the title, "Running for …",
 * "Waiting to start", "Finished <when> · took …" or "Ended <when> · ran for …", following the
 * page's refresh; not a live region. The grey lede says who started the run and when, and no
 * longer the end time, which that line gives. Each row of /runs adds "took …" (or "running…",
 * "waiting") after its start time (runTook).
 * History trim (2026-11-28): on a finished copy run older than the job's newest whole ones
 * (`itemsTrimmed` from GET /api/runs/:id) a muted line under the figures says its file list is
 * shortened (ITEMS_TRIMMED_NOTE); "Run not found" says how many runs a job keeps (RUN_GONE_REASON).
 * The page lists failed files and deletions only, never unchanged files: since plan 2026-12-02
 * ("fewer D1 writes") the scan stores no item for an unchanged file at all, and the figure
 * "Skipped (unchanged)" counts them (`filesUnchanged` is in the run, not shown apart).
 * Every path and server text is React text, never HTML.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ApiFailure,
  cancelRun,
  getJob,
  getRun,
  listJobs,
  listRemotes,
  listRunItems,
  listRuns,
  startRun,
  type ItemAction,
  type ItemStatus,
  type Job,
  type Run,
  type RunItem,
} from "../api.js";
import { formatVersionTime } from "../browse.js";
import { Chip, messageOf, ProgressBar, usePageTitle } from "../components/ui.js";
import {
  attentionOf,
  COPY_GAP_LINK,
  copyGapSentence,
  KIND_LABELS,
  LAST_RUNS_WINDOW,
  lastRunFigure,
  transferBefore,
  transformLabel,
} from "../job-form.js";
import { ITEM_MESSAGES_DOC } from "../links.js";
import {
  canRetryFailed,
  formatBytes,
  formatCount,
  hasCopyGap,
  nextEtaWindow,
  nextSamples,
  nextVerifyMark,
  phaseSteps,
  progressView,
  rateFromSamples,
  runErrorHint,
  runStatusView,
  runTimeLine,
  runTook,
  type CopyGap,
  type EtaWindow,
  type ProgressView,
  type Rate,
  type Sample,
  type Tone,
  type VerifyMark,
  verifyPaceLine,
} from "../progress.js";
import { visibleName } from "../listing.js";
import { Link, navigate } from "../router.js";
import { browserZone, formatWhen } from "../schedule.js";
import {
  cancelNote,
  decryptedRoot,
  DELETIONS_NOTE,
  deletionsHeading,
  deletionText,
  findingKind,
  findingText,
  ITEMS_TRIMMED_NOTE,
  itemNames,
  RUN_GONE_REASON,
  RUN_STOP_QUESTION,
  sentence,
  TRANSFER_FIGURES,
  VERIFY_EXPLAINER,
  VERIFY_MODES,
  VERIFY_REPAIR_NOTE,
} from "../text.js";
import { useFocusAfterRender } from "../use-focus.js";
import { usePolling } from "../use-polling.js";

const POLL_MS = 2_000;
/** How often the page looks again for the job's newest run while another run of the job is active. */
const LATEST_POLL_MS = 5_000;
/** A verify run's lookup of the last run before it: after a failure, tried again after each of these waits, then given up. */
const LAST_RUN_RETRY_MS = [2_000, 4_000, 8_000] as const;
/** The actor the Worker records for the localhost dev bypass (src/auth/access.ts). */
const DEV_ACTOR = "dev@localhost";

type Load = { state: "loading" } | { state: "not_found" } | { state: "error"; message: string } | { state: "ok"; run: Run };

export function RunPage({ id }: { id: string }) {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [job, setJob] = useState<Job | null>(null);
  /**
   * A verify run's "last run": the job's newest finished transfer run before it (transferBefore).
   * undefined: not known (a transfer run, not answered yet, or every lookup failed); null: no such run in the history.
   * A failed lookup keeps the previous answer.
   */
  const [lastRun, setLastRun] = useState<Run | null | undefined>(undefined);
  const [pollError, setPollError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  /** Transferring polls of this run, for the rate (the page is keyed by run id, so this is per run). */
  const samplesRef = useRef<Sample[]>([]);
  const [rate, setRate] = useState<Rate | null>(null);
  /** Transferring polls of this run for its time left, over a longer window (10.9). */
  const etaRef = useRef<EtaWindow | null>(null);
  const [eta, setEta] = useState<EtaWindow | null>(null);
  /** A verify run: when this page last saw its count move (the page is keyed by run id, so this is per run). */
  const markRef = useRef<VerifyMark | null>(null);
  const [mark, setMark] = useState<VerifyMark | null>(null);

  const fetchRun = useCallback(async () => {
    try {
      const run = await getRun(id);
      // One time for the poll: the rate, the long window and the mark all read it.
      const at = Date.now();
      samplesRef.current = nextSamples(samplesRef.current, run, at);
      setRate(rateFromSamples(samplesRef.current));
      etaRef.current = nextEtaWindow(etaRef.current, run, at);
      setEta(etaRef.current);
      markRef.current = nextVerifyMark(markRef.current, run, at);
      setMark(markRef.current);
      setLoad({ state: "ok", run });
      setPollError(null);
    } catch (err) {
      if (err instanceof ApiFailure && err.status === 404) setLoad({ state: "not_found" });
      else if (err instanceof ApiFailure && err.code === "access_denied") setLoad({ state: "error", message: err.message });
      else setPollError(`${messageOf(err)} (retrying)`);
    } finally {
      setNow(Date.now());
    }
  }, [id]);

  useEffect(() => {
    setLoad({ state: "loading" });
    setJob(null);
    setLastRun(undefined);
    void fetchRun();
  }, [fetchRun]);

  const run = load.state === "ok" ? load.run : null;
  const jobId = run?.jobId;
  useEffect(() => {
    if (jobId === undefined) return;
    let live = true;
    getJob(jobId).then(
      (j) => live && setJob(j),
      () => live && setJob(null),
    );
    return () => {
      live = false;
    };
  }, [jobId]);

  // A verify run only: the job's last transfer run before it. Not part of the 2 s poll; asked again
  // only when the status changes. A failed lookup keeps what is known (only a new run id resets
  // it, in fetchRun's effect) and is tried again after LAST_RUN_RETRY_MS, so a lookup that fails
  // as the verify ends neither drops a gap already shown nor leaves a finished verify without one.
  const runId = run?.id;
  const runKind = run?.kind;
  const runCreatedAt = run?.createdAt;
  const runStatus = run?.status;
  // biome-ignore lint/correctness/useExhaustiveDependencies: runStatus is the trigger: the last run is looked up again when this run's status changes
  useEffect(() => {
    if (runId === undefined || jobId === undefined || runKind !== "verify" || runCreatedAt === undefined) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lookUp = (retry: number) => {
      listRuns({ jobId, kind: "transfer", limit: LAST_RUNS_WINDOW }).then(
        (list) => {
          if (live) setLastRun(transferBefore(list, { createdAt: runCreatedAt }) ?? null);
        },
        () => {
          const wait = LAST_RUN_RETRY_MS[retry];
          if (live && wait !== undefined) timer = setTimeout(() => lookUp(retry + 1), wait);
        },
      );
    };
    lookUp(0);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [runId, jobId, runKind, runCreatedAt, runStatus]);

  const gap: CopyGap | null = lastRun ? attentionOf(lastRun, undefined) : null;
  const status = run === null ? null : runStatusView(run, gap);
  const active = status?.active === true;
  usePolling(fetchRun, POLL_MS, active);

  usePageTitle(job?.name ?? null);

  const zone = useMemo(browserZone, []);
  // How long the run has been running or took (Ruling R16); follows the page's `now`, so it moves
  // with each poll and adds no timer of its own.
  const timeLine = run === null ? null : runTimeLine(run, now, (at) => formatWhen(at, now, zone));

  // One heading element across loading, error and loaded: the shell focuses the page's h1 after
  // a navigation, and a heading swapped out from under focus would drop it to <body>.
  return (
    <section className="page">
      <div className="page-head">
        <BackLink />
        <div className="title-row">
          <h1 tabIndex={-1}>{load.state === "not_found" ? "Run not found" : (job?.name ?? "Run")}</h1>
          {run !== null && <RunChip run={run} gap={gap} />}
        </div>
        {/* Plain text, not a live region: it changes at every refresh. */}
        {timeLine !== null && <p>{timeLine}</p>}
        {run !== null && <RunLede run={run} job={job} now={now} />}
      </div>
      {/* Always mounted, so a status change is announced: only its text changes (3A minor). */}
      <p className="visually-hidden" role="status">
        {status === null ? "" : `Run status: ${status.label}`}
      </p>
      {load.state === "loading" && <p className="muted">Loading…</p>}
      {load.state === "not_found" && (
        <div className="empty">
          There is no run with this id — {RUN_GONE_REASON}. <Link to="/runs">See recent runs</Link>.
        </div>
      )}
      {load.state === "error" && (
        <p className="alert alert-error" role="alert">
          {load.message}
        </p>
      )}
      {run !== null && (
        <RunView
          run={run}
          job={job}
          lastRun={lastRun}
          gap={gap}
          now={now}
          rate={rate}
          mark={mark}
          eta={eta}
          pollError={pollError}
          onUpdated={(r) => setLoad({ state: "ok", run: r })}
          refresh={fetchRun}
        />
      )}
    </section>
  );
}

function BackLink() {
  return (
    <Link to="/jobs" className="back-link">
      ← Jobs
    </Link>
  );
}

function RunChip({ run, gap }: { run: Run; gap: CopyGap | null }) {
  const status = runStatusView(run, gap);
  return (
    <Chip tone={status.tone} className="chip-status">
      {status.label}
    </Chip>
  );
}

function RunLede({ run, job, now }: { run: Run; job: Job | null; now: number }) {
  const zone = browserZone();
  // The dev bypass records a fixed internal actor; /api/settings hides it, so does this page.
  const by =
    run.triggeredBy === "schedule" ? "on its schedule" : run.createdBy === DEV_ACTOR ? "by you (development mode)" : `by ${run.createdBy}`;
  const started = run.startedAt ?? run.createdAt;
  const verify = run.kind === "verify";
  return (
    <p className="lede small-lede">
      {verify ? "Verify" : "Run"} {run.startedAt === null ? "created" : "started"} {formatWhen(started, now, zone)} {by}
      {job !== null && ` · ${transformLabel(job).toLowerCase()} · ${KIND_LABELS[job.kind].toLowerCase()}`}
      {verify && run.verifyMode !== null && ` · ${VERIFY_MODES[run.verifyMode].label.toLowerCase()} verify of the destination`}
    </p>
  );
}

/**
 * The run below its heading: progress, cancel, and the failed files and deletions, or a verify
 * run's report. `lastRun` and `gap`: a verify run's last run before it and what that run left
 * uncopied (RunPage); a transfer run passes undefined and null.
 */
function RunView(props: {
  run: Run;
  job: Job | null;
  lastRun: Run | null | undefined;
  gap: CopyGap | null;
  now: number;
  pollError: string | null;
  onUpdated: (run: Run) => void;
  refresh: () => Promise<void>;
  rate: Rate | null;
  mark: VerifyMark | null;
  eta: EtaWindow | null;
}) {
  const { run, now, lastRun, gap } = props;
  const status = runStatusView(run, gap);
  const v = progressView(run, now, props.rate, props.mark, props.eta);
  const pace = verifyPaceLine(run, now, props.mark);
  const phases = phaseSteps(run);
  // A verify run that ended on the reconnect or the host-key message gets the same hint as a transfer run.
  const errorHint = runErrorHint(run.error);
  const verify = run.kind === "verify";

  return (
    <>
      <div aria-live="polite" className="live">
        {run.warning !== null && <p className="alert alert-warn">{sentence(run.warning)}</p>}
      </div>

      <section aria-label="Progress" className="run-card">
        {phases !== null && (
          <ol aria-label="Phases" className="phases">
            {phases.map((p) => (
              <li key={p.key} className={`phase phase-${p.state}`} aria-current={p.state === "current" ? "step" : undefined}>
                {p.state === "done" && <span aria-hidden="true">✓ </span>}
                {p.label}
                {p.state === "done" && <span className="visually-hidden"> (done)</span>}
              </li>
            ))}
          </ol>
        )}

        <div className="run-progress">
          <div className="run-progress-head">
            <span className="run-percent">{v.percent}%</span>
            <span className="muted">{v.etaText ?? (status.active ? "" : status.label)}</span>
          </div>
          <ProgressBar value={v.percent} label={verify ? "Verify progress" : "Run progress"} large />
          {pace !== null && <p className="muted small run-pace">{pace}</p>}
        </div>

        {verify ? <VerifyStats run={run} v={v} lastRun={lastRun} gap={gap} /> : <TransferStats run={run} v={v} />}
        {/* Not a live region: a fixed note on a finished run, never news to announce. */}
        {!verify && run.itemsTrimmed === true && <p className="muted small">{ITEMS_TRIMMED_NOTE}</p>}

        {run.error !== null && (
          <p className={run.status === "failed" ? "alert alert-error" : "alert alert-warn"}>{sentence(run.error)}</p>
        )}
        {errorHint !== null && <p className="run-error-hint">{errorHint}</p>}

        <CancelArea run={run} onUpdated={props.onUpdated} refresh={props.refresh} />

        <div aria-live="polite" className="live status-slot">
          {props.pollError !== null && <p className="alert alert-warn">{props.pollError}</p>}
        </div>
      </section>

      {verify ? (
        <VerifyReport run={run} now={now} lastRun={lastRun} gap={gap} />
      ) : (
        <>
          <FailedItems run={run} job={props.job} />
          <Deletions run={run} job={props.job} />
        </>
      )}
    </>
  );
}

/**
 * A copy run's figures (Gate A of the Dropbox plan): the files processed of the total, then what
 * became of them (copied this run, skipped as unchanged, failed) beside it, then Data and Speed.
 */
function TransferStats({ run, v }: { run: Run; v: ProgressView }) {
  return (
    <dl className="run-stats">
      <div>
        <dt>{TRANSFER_FIGURES.files}</dt>
        <dd>
          {v.filesLine}
          {v.deleted !== null && <span className="muted"> · {v.deleted}</span>}
        </dd>
      </div>
      <div>
        <dt>{TRANSFER_FIGURES.copied}</dt>
        <dd>{formatCount(run.filesDone)}</dd>
      </div>
      <div>
        <dt>{TRANSFER_FIGURES.skipped}</dt>
        <dd>{formatCount(run.filesSkipped)}</dd>
      </div>
      <div>
        <dt>{TRANSFER_FIGURES.failed}</dt>
        <dd className={run.filesFailed > 0 ? "tone-warn" : undefined}>{formatCount(run.filesFailed)}</dd>
      </div>
      <div>
        <dt>Data</dt>
        <dd>{v.bytesLine}</dd>
      </div>
      <div>
        <dt>Speed</dt>
        <dd>
          {v.speedText ?? "—"}
          {v.speedHint !== null && <span className="run-speed-hint muted small">{v.speedHint}</span>}
        </dd>
      </div>
    </dl>
  );
}

/**
 * A verify run's counts: problems are damaged copies; "not verified" are the copies that could not
 * be checked, never counted as problems. Bytes are counted in full mode only, once per object
 * whatever its result: "checked", never "authenticated" or "verified". "Failed in last run": the
 * job's last transfer run before this verify, as lastRunFigure (job-form.ts) words it.
 */
function VerifyStats({ run, v, lastRun, gap }: { run: Run; v: ProgressView; lastRun: Run | null | undefined; gap: CopyGap | null }) {
  const lastFigure = lastRunFigure(lastRun, gap);
  return (
    <dl className="run-stats">
      <div>
        <dt>Mode</dt>
        <dd>{run.verifyMode === null ? "—" : VERIFY_MODES[run.verifyMode].label}</dd>
      </div>
      <div>
        <dt>Objects checked</dt>
        <dd>{v.filesLine}</dd>
      </div>
      <div>
        <dt>Problems</dt>
        <dd className={run.filesFailed > 0 ? "tone-danger" : undefined}>{formatCount(run.filesFailed)}</dd>
      </div>
      <div>
        <dt>Not verified</dt>
        <dd className={run.filesSkipped > 0 ? "tone-warn" : undefined}>{formatCount(run.filesSkipped)}</dd>
      </div>
      <div>
        <dt>{lastFigure.label}</dt>
        <dd>
          {lastFigure.linkTo === null ? (
            lastFigure.text
          ) : (
            <Link to={lastFigure.linkTo} className="tone-warn">
              {lastFigure.text}
              {lastFigure.hidden !== null && <span className="visually-hidden">{lastFigure.hidden}</span>}
            </Link>
          )}
        </dd>
      </div>
      {run.verifyMode === "full" && (
        <div>
          <dt>Data checked</dt>
          <dd>{v.bytesLine}</dd>
        </div>
      )}
    </dl>
  );
}

/**
 * Cancel behind an inline confirmation. After a confirmed cancel, focus moves to one note that
 * stays in place while the run goes from cancelling to its end ("Stopping…", then what happened),
 * so neither the confirm panel closing nor the run ending drops focus to the page. A cancelled run
 * shows its note (text.ts cancelNote) on every visit, also after a reload.
 */
function CancelArea({ run, onUpdated, refresh }: { run: Run; onUpdated: (r: Run) => void; refresh: () => Promise<void> }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  /** A cancel this page sent was accepted: the note then follows the run to its end. */
  const [requested, setRequested] = useState(false);
  /** Why the cancel request failed. */
  const [message, setMessage] = useState<string | null>(null);
  /** Bumped to move focus to the note (or to the message) once it has rendered. */
  const [focusTarget, setFocusTarget] = useState<{ to: "note" | "message"; seq: number } | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const noteRef = useRef<HTMLParagraphElement>(null);
  const messageRef = useRef<HTMLParagraphElement>(null);
  const focusAfterRender = useFocusAfterRender();
  const status = runStatusView(run);
  const verify = run.kind === "verify";

  useEffect(() => {
    if (confirming) keepRef.current?.focus();
  }, [confirming]);

  useEffect(() => {
    if (focusTarget === null) return;
    (focusTarget.to === "note" ? (noteRef.current ?? messageRef.current) : messageRef.current)?.focus();
  }, [focusTarget]);

  const doCancel = async () => {
    setBusy(true);
    setMessage(null);
    try {
      onUpdated(await cancelRun(run.id));
      setConfirming(false);
      setRequested(true);
      setFocusTarget((f) => ({ to: "note", seq: (f?.seq ?? 0) + 1 }));
    } catch (err) {
      setConfirming(false);
      setMessage(err instanceof ApiFailure && err.code === "run_finished" ? "The run had already ended." : messageOf(err));
      setFocusTarget((f) => ({ to: "message", seq: (f?.seq ?? 0) + 1 }));
      void refresh();
    } finally {
      setBusy(false);
    }
  };

  const note = cancelNote(run, requested, status.label, status.active);
  const question = verify
    ? "Stop this verify? Nothing at the destination changes; the problems found so far stay listed."
    : RUN_STOP_QUESTION;

  if (!status.active && note === null && message === null) return null;

  return (
    <div className="cancel-area">
      {note !== null && (
        <p ref={noteRef} tabIndex={-1} className="muted">
          {note}
        </p>
      )}
      {status.active && run.status !== "cancelling" && confirming && (
        <div className="confirm-panel" role="group" aria-label="Confirm cancelling the run">
          <p>{question}</p>
          <div className="actions">
            <button type="button" className="button button-danger button-tall" onClick={() => void doCancel()} disabled={busy}>
              {busy ? "Cancelling…" : "Yes, cancel the run"}
            </button>
            <button
              ref={keepRef}
              type="button"
              className="button button-tall"
              onClick={() => {
                setConfirming(false);
                focusAfterRender(() => cancelRef.current);
              }}
            >
              Keep running
            </button>
          </div>
        </div>
      )}
      {status.active && run.status !== "cancelling" && !confirming && (
        <div className="actions">
          <button ref={cancelRef} type="button" className="button button-danger-outline" onClick={() => setConfirming(true)}>
            Cancel run
          </button>
          <span className="muted small cancel-note">Updates every 2 seconds · safe to close this tab, the run continues</span>
        </div>
      )}
      <div aria-live="polite" className="live">
        {message !== null && (
          <p ref={messageRef} tabIndex={-1} className="alert alert-warn">
            {message}
          </p>
        )}
      </div>
    </div>
  );
}

/** Under a list of item messages: where the Limits guide explains each one (same link attributes as Settings' doc links). */
function ItemMessagesLink() {
  return (
    <p className="muted small">
      What these messages mean:{" "}
      <a href={ITEM_MESSAGES_DOC} target="_blank" rel="noopener noreferrer">
        Limits guide → Names and files the app cannot copy
      </a>
    </p>
  );
}

/** The run's failed files, reloaded whenever the failed count changes, and "Retry failed" once it has ended. */
function FailedItems({ run, job }: { run: Run; job: Job | null }) {
  const [items, setItems] = useState<RunItem[]>([]);
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  /** True once "Load more" was used: a new failure then offers a refresh instead of resetting the list. */
  const [paged, setPaged] = useState(false);
  /** Only the latest request may update the list (two quick count changes can answer out of order). */
  const seq = useRef(0);

  const loadFirst = useCallback(async () => {
    const mine = ++seq.current;
    setLoading(true);
    try {
      const page = await listRunItems(run.id, { status: "failed" });
      if (mine !== seq.current) return;
      setItems(page.items);
      setCursor(page.cursor);
      setPaged(false);
      setError(null);
    } catch (err) {
      if (mine === seq.current) setError(messageOf(err));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [run.id]);

  const pagedRef = useRef(paged);
  pagedRef.current = paged;
  useEffect(() => {
    if (run.filesFailed > 0 && !pagedRef.current) void loadFirst();
  }, [run.filesFailed, loadFirst]);

  const loadMore = async () => {
    if (cursor === undefined) return;
    const mine = ++seq.current;
    setLoading(true);
    try {
      const page = await listRunItems(run.id, { status: "failed", cursor });
      if (mine !== seq.current) return;
      setItems((prev) => [...prev, ...page.items]);
      setCursor(page.cursor);
      setPaged(true);
    } catch (err) {
      if (mine === seq.current) setError(messageOf(err));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  };

  if (run.filesFailed === 0 && items.length === 0) return null;
  // A restore under decrypted names lists each file under the name it was being restored under.
  const root = decryptedRoot(run, job);

  return (
    <section aria-labelledby="h-failed" className="run-card">
      <h2 id="h-failed" className="editor-card-title">
        Files that need attention <span className="title-aside">({formatCount(run.filesFailed)})</span>
      </h2>
      <div aria-live="polite" className="live status-slot">
        {error !== null && <p className="alert alert-error">{error}</p>}
      </div>
      {items.length > 0 && (
        <div className="table-scroll" tabIndex={0} role="region" aria-label="Failed files">
          {/* Explicit roles: on phones the table is restyled with display: block (styles.css). */}
          <table className="failed-table" role="table">
            <thead role="rowgroup">
              <tr role="row">
                <th scope="col" role="columnheader">
                  File
                </th>
                <th scope="col" role="columnheader">
                  Problem
                </th>
                <th scope="col" role="columnheader">
                  Size
                </th>
              </tr>
            </thead>
            <tbody role="rowgroup">
              {items.map((item) => {
                const names = itemNames(item, root);
                return (
                  <tr key={item.path} role="row">
                    <td className="mono failed-path" role="cell">
                      {visibleName(names.name)}
                      {names.stored !== null && <span className="failed-stored">Stored as {visibleName(names.stored)}</span>}
                    </td>
                    <td className="failed-problem" role="cell">
                      {item.error === null ? "Failed" : sentence(item.error)}
                    </td>
                    <td className="failed-size" role="cell">
                      {formatBytes(item.size)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {items.length > 0 && <ItemMessagesLink />}
      <div className="actions">
        {cursor !== undefined && (
          <button type="button" className="button button-small" onClick={() => void loadMore()} disabled={loading}>
            Load more
          </button>
        )}
        {/* After "Load more" the list is not reset under the reader; this brings it up to date. */}
        {paged && (
          <button type="button" className="button button-small" onClick={() => void loadFirst()} disabled={loading}>
            Refresh the list
          </button>
        )}
      </div>
      {items.length === 0 && loading && <p className="muted small">Loading…</p>}
      {!runStatusView(run).active && run.filesFailed > 0 && <RetryFailed run={run} job={job} />}
    </section>
  );
}

/** What the page knows of the job's runs: its latest transfer run, and its active run if any. */
type LatestRuns = { transferId: string | null; activeId: string | null };

/**
 * "Retry failed" on a finished transfer run: one confirmation (on a mirror job it says the run may
 * delete too), then an ordinary run of the job and its page. Offered only while this run is the
 * job's latest transfer run and no run of the job is active; otherwise a line says why and links
 * to the run that is newer or active. Focus moves to the confirmation's safe button, back to
 * "Retry failed" when it is cancelled, to the message when the start fails, and after "Check
 * again" to what the check found. A failed lookup is announced once.
 */
function RetryFailed({ run, job }: { run: Run; job: Job | null }) {
  const [latest, setLatest] = useState<LatestRuns | null>(null);
  /** The newest runs could not be looked up: "Check again" asks once more. */
  const [latestFailed, setLatestFailed] = useState(false);
  const [checking, setChecking] = useState(false);
  /** The job as read when the confirmation opened (its mirror switch may have changed since the page loaded); null until read. */
  const [fresh, setFresh] = useState<{ job: Job | null } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [focusTarget, setFocusTarget] = useState<{ to: "retry" | "message" | "checked"; seq: number } | null>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const messageRef = useRef<HTMLParagraphElement>(null);
  /** The line about a newer or an active run, the "Check again" button, and the area: where focus goes after a check. */
  const statusRef = useRef<HTMLParagraphElement>(null);
  const checkRef = useRef<HTMLButtonElement>(null);
  const areaRef = useRef<HTMLDivElement>(null);
  const jobId = run.jobId;

  const loadLatest = useCallback(async () => {
    setChecking(true);
    try {
      const [transfers, newest] = await Promise.all([
        listRuns({ jobId, kind: "transfer", limit: 1 }),
        listRuns({ jobId, limit: 1 }),
      ]);
      const top = newest[0];
      setLatest({ transferId: transfers[0]?.id ?? null, activeId: top !== undefined && runStatusView(top).active ? top.id : null });
      setLatestFailed(false);
    } catch {
      // Unknown: no button until a lookup answers ("Check again" asks once more).
      setLatest(null);
      setLatestFailed(true);
    } finally {
      setChecking(false);
    }
  }, [jobId]);

  const openConfirm = () => {
    setFresh(null);
    setConfirming(true);
    getJob(jobId).then(
      (j) => setFresh({ job: j }),
      // Not readable now: the job as the page loaded it.
      () => setFresh({ job }),
    );
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: run.status is the trigger: the latest runs are looked up again when this run's status changes
  useEffect(() => {
    void loadLatest();
  }, [loadLatest, run.status]);
  // While another run of the job is active, look again until it ends.
  usePolling(loadLatest, LATEST_POLL_MS, latest?.activeId != null);

  useEffect(() => {
    if (confirming) keepRef.current?.focus();
  }, [confirming]);

  useEffect(() => {
    if (focusTarget === null) return;
    if (focusTarget.to === "checked") {
      // "Check again" went away with a successful check (or was disabled while it ran): focus goes
      // to what the check found, the Retry button or the line naming the newer or active run.
      (retryRef.current ?? statusRef.current ?? checkRef.current ?? areaRef.current)?.focus();
      return;
    }
    (focusTarget.to === "retry" ? retryRef.current : messageRef.current)?.focus();
  }, [focusTarget]);

  const checkAgain = async () => {
    await loadLatest();
    setFocusTarget((f) => ({ to: "checked", seq: (f?.seq ?? 0) + 1 }));
  };

  const retry = async () => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const { runId } = await startRun(jobId);
      navigate(`/runs/${encodeURIComponent(runId)}`);
    } catch (err) {
      setConfirming(false);
      const runActive = err instanceof ApiFailure && err.code === "run_active";
      setMessage(runActive ? "A run of this job started meanwhile — the failed files are tried again by it." : messageOf(err));
      setFocusTarget((f) => ({ to: "message", seq: (f?.seq ?? 0) + 1 }));
      void loadLatest();
      setBusy(false);
    }
  };

  const can = job !== null && latest !== null && canRetryFailed(run, latest.transferId, latest.activeId !== null);
  const confirmJob = fresh?.job ?? job;
  const newer = latest !== null && latest.transferId !== null && latest.transferId !== run.id ? latest.transferId : null;
  const activeOther = latest !== null && latest.activeId !== null && latest.activeId !== run.id ? latest.activeId : null;

  return (
    <div ref={areaRef} tabIndex={-1} className="retry-area">
      {newer !== null && (
        <p ref={statusRef} tabIndex={-1} className="muted small">
          A newer run of this job exists: <Link to={`/runs/${encodeURIComponent(newer)}`}>see the newest run</Link>. Failed files
          are retried from there.
        </p>
      )}
      {newer === null && activeOther !== null && (
        <p ref={statusRef} tabIndex={-1} className="muted small">
          A run of this job is in progress: <Link to={`/runs/${encodeURIComponent(activeOther)}`}>view it</Link>.
        </p>
      )}
      {/* Announced once: the lookup of newer runs failed. The button stays outside the region, so its
          "Checking…" is not read out on each poll. */}
      <div aria-live="polite" className="live status-slot">
        {latestFailed && <p className="muted small">Could not check for newer runs.</p>}
      </div>
      {latestFailed && (
        <div className="actions">
          {/* aria-disabled, not disabled: the pressed button keeps the focus while the check runs. */}
          <button
            ref={checkRef}
            type="button"
            className="button button-small"
            aria-disabled={checking}
            onClick={() => {
              if (!checking) void checkAgain();
            }}
          >
            {checking ? "Checking…" : "Check again"}
          </button>
        </div>
      )}
      {can && confirmJob !== null && confirming && (
        <div className="confirm-panel" role="group" aria-label="Confirm retrying the failed files">
          <p>Runs the job again: finished files are skipped, failed files are tried again.</p>
          {fresh === null && <p className="muted small">Checking the job's settings…</p>}
          {fresh !== null && confirmJob.mirror && <p>This run may also delete files, as any run of this job.</p>}
          <div className="actions">
            <button
              type="button"
              className="button button-primary button-tall"
              onClick={() => void retry()}
              // Until the job is read again, the mirror line may be out of date.
              disabled={busy || fresh === null}
            >
              {busy ? "Starting…" : "Run the job again"}
            </button>
            <button
              ref={keepRef}
              type="button"
              className="button button-tall"
              onClick={() => {
                setConfirming(false);
                setFocusTarget((f) => ({ to: "retry", seq: (f?.seq ?? 0) + 1 }));
              }}
              disabled={busy}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {can && !confirming && (
        <div className="actions">
          <button ref={retryRef} type="button" className="button button-outline" onClick={openConfirm}>
            Retry failed
          </button>
        </div>
      )}
      <div aria-live="polite" className="live status-slot">
        {message !== null && (
          <p ref={messageRef} tabIndex={-1} className="alert alert-warn">
            {message}
          </p>
        )}
      </div>
    </div>
  );
}

/** One filter of an item list: a segment button and the query it sends. */
interface ItemTab {
  key: string;
  label: string;
  /** The run's own count for this filter, when it has one. */
  count: number | null;
  status: ItemStatus;
  action: ItemAction;
  /** Shown when the filter has no item. */
  empty: string;
}

/**
 * A run's items under one of a few filters (segment buttons, `aria-pressed`), paged with "Load
 * more". The first page reloads when `reloadKey` changes (the run's counts), unless "Load more"
 * was used: then "Refresh the list" does it, so the list never jumps under the reader. `root`
 * (decryptedRoot, the Deletions list only): each row under its restored name, the stored name
 * second (itemNames, as the failed list; review of 2a61807, M4).
 */
function ItemTabs(props: {
  run: Run;
  label: string;
  tabs: readonly ItemTab[];
  initial: string;
  reloadKey: string;
  problemHeader: string;
  text: (item: RunItem) => string;
  tone: (item: RunItem) => Tone;
  detail?: (item: RunItem) => string | null;
  root?: string | null;
}) {
  const { run, tabs } = props;
  const [tab, setTab] = useState(props.initial);
  const spec = tabs.find((t) => t.key === tab) ?? tabs[0]!;
  const [items, setItems] = useState<RunItem[]>([]);
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  /** This filter's first page has answered: a reload then keeps its text instead of "Loading…". */
  const [loaded, setLoaded] = useState(false);
  const [paged, setPaged] = useState(false);
  const pagedRef = useRef(false);
  const seq = useRef(0);
  const { status, action } = spec;

  const loadFirst = useCallback(async () => {
    const mine = ++seq.current;
    setLoading(true);
    try {
      const page = await listRunItems(run.id, { status, action });
      if (mine !== seq.current) return;
      setItems(page.items);
      setCursor(page.cursor);
      pagedRef.current = false;
      setPaged(false);
      setLoaded(true);
      setError(null);
    } catch (err) {
      if (mine === seq.current) setError(messageOf(err));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [run.id, status, action]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: props.reloadKey is the trigger: the first page reloads when the run's counts change
  useEffect(() => {
    if (!pagedRef.current) void loadFirst();
  }, [loadFirst, props.reloadKey]);

  const loadMore = async () => {
    if (cursor === undefined) return;
    const mine = ++seq.current;
    setLoading(true);
    try {
      const page = await listRunItems(run.id, { status, action, cursor });
      if (mine !== seq.current) return;
      setItems((prev) => [...prev, ...page.items]);
      setCursor(page.cursor);
      pagedRef.current = true;
      setPaged(true);
    } catch (err) {
      if (mine === seq.current) setError(messageOf(err));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  };

  const choose = (key: string) => {
    if (key === tab) return;
    seq.current += 1; // an answer for the previous filter is ignored
    pagedRef.current = false;
    setPaged(false);
    setItems([]);
    setCursor(undefined);
    setError(null);
    setLoading(true);
    setLoaded(false);
    setTab(key);
  };

  return (
    <>
      <div role="group" aria-label={`Show ${props.label}`} className="segmented">
        {tabs.map((t) => (
          <button key={t.key} type="button" className="segment" aria-pressed={t.key === spec.key} onClick={() => choose(t.key)}>
            {t.label}
            {t.count !== null && ` (${formatCount(t.count)})`}
          </button>
        ))}
      </div>
      <div aria-live="polite" className="live status-slot">
        {error !== null && <p className="alert alert-error">{error}</p>}
      </div>
      {items.length > 0 && (
        <div className="table-scroll" tabIndex={0} role="region" aria-label={`${spec.label}: ${props.label}`}>
          {/* Explicit roles: on phones the table is restyled with display: block (styles.css). */}
          <table className="failed-table" role="table">
            <thead role="rowgroup">
              <tr role="row">
                <th scope="col" role="columnheader">
                  File
                </th>
                <th scope="col" role="columnheader">
                  {props.problemHeader}
                </th>
                <th scope="col" role="columnheader">
                  Size
                </th>
              </tr>
            </thead>
            <tbody role="rowgroup">
              {items.map((item) => {
                const detail = props.detail?.(item) ?? null;
                const names = itemNames(item, props.root ?? null);
                return (
                  <tr key={`${item.path}\u0000${item.versionAt ?? 0}`} role="row">
                    <td className="mono failed-path" role="cell">
                      {visibleName(names.name)}
                      {names.stored !== null && <span className="failed-stored">Stored as {visibleName(names.stored)}</span>}
                      {detail !== null && <span className="item-detail">{detail}</span>}
                    </td>
                    <td className={`item-result tone-${props.tone(item)}`} role="cell">
                      {props.text(item)}
                    </td>
                    <td className="failed-size" role="cell">
                      {formatBytes(item.size)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {/* Announced: the list's state after a filter change, said once ("Loading…" only until this filter's first answer, not on each poll's reload). */}
      <div aria-live="polite" className="live status-slot">
        {items.length === 0 && error === null && <p className="muted small">{loaded ? spec.empty : "Loading…"}</p>}
      </div>
      <div className="actions">
        {cursor !== undefined && (
          <button type="button" className="button button-small" onClick={() => void loadMore()} disabled={loading}>
            Load more
          </button>
        )}
        {paged && (
          <button type="button" className="button button-small" onClick={() => void loadFirst()} disabled={loading}>
            Refresh the list
          </button>
        )}
      </div>
    </>
  );
}

/**
 * A transfer run's deletions (mirror): shown when it deleted files, reached the mirror phase (a
 * skip leaves its deletions listed as skipped), or, once it has ended, holds any delete item. The
 * heading names the job's destination remote (looked up once the card shows; "the destination"
 * until then, or when the lookup fails or the remote is gone), so deletions are never read as
 * source files deleted (Gate A of the Dropbox plan).
 */
function Deletions({ run, job }: { run: Run; job: Job | null }) {
  const terminal = !runStatusView(run).active;
  const known = run.filesDeleted > 0 || run.mirrorState !== null;
  const [found, setFound] = useState(false);
  const [destination, setDestination] = useState<string | null>(null);
  const shown = known || found;
  // A run does not record its destination: name the job's destination only when the job was not
  // edited after this run began (an edit may have moved it to another remote); else the heading
  // stays "Deletions at the destination".
  const dstRemoteId = job !== null && job.updatedAt <= run.createdAt ? job.dstRemoteId : undefined;

  useEffect(() => {
    setDestination(null);
    if (!shown || dstRemoteId === undefined) return;
    let live = true;
    listRemotes().then(
      (remotes) => live && setDestination(remotes.find((r) => r.id === dstRemoteId)?.name ?? null),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [shown, dstRemoteId]);

  useEffect(() => {
    if (known || !terminal) return;
    let live = true;
    listRunItems(run.id, { action: "delete", limit: 1 }).then(
      (page) => live && setFound(page.items.length > 0),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [run.id, known, terminal]);

  if (!known && !found) return null;

  const skippedAll = run.filesDeleted === 0 && run.mirrorState !== null && run.mirrorState.startsWith("skipped:");
  const tabs: ItemTab[] = [
    { key: "deleted", label: "Deleted", count: run.filesDeleted, status: "done", action: "delete", empty: "No file was deleted." },
    {
      key: "skipped",
      label: "Skipped",
      count: null,
      status: "skipped",
      action: "delete",
      empty: skippedAll ? "Mirror deletions did not run: nothing was planned for deletion." : "No deletion was skipped.",
    },
    { key: "failed", label: "Failed", count: null, status: "failed", action: "delete", empty: "No deletion failed." },
  ];
  return (
    <section aria-labelledby="h-deletions" className="run-card">
      <h2 id="h-deletions" className="editor-card-title">
        {deletionsHeading(destination)}
      </h2>
      <p className="muted small">{DELETIONS_NOTE}</p>
      <ItemTabs
        run={run}
        label="deletions"
        tabs={tabs}
        initial={skippedAll ? "skipped" : "deleted"}
        reloadKey={`${run.status}:${run.filesDeleted}:${run.filesFailed}:${run.mirrorState ?? ""}`}
        problemHeader="Result"
        text={deletionText}
        tone={(item) => (item.status === "done" ? "neutral" : "warn")}
        root={decryptedRoot(run, job)}
      />
    </section>
  );
}

/**
 * A verify run's findings: damaged copies ("Problems") and copies that could not be checked
 * ("Not verified") under separate filters, never mixed; each row the path, the previous version
 * it is about (when it is one), and the fixed sentence of its code. With damaged copies, a note
 * under the heading says the next run of the job copies them again from the source (VERIFY_REPAIR_NOTE).
 * When the job's last transfer run before this verify left failed files or failed, a warning
 * directly under the heading says so (copyGapSentence) and links to that run, while the verify
 * runs too. It is not in a live region: the status line already announces the badge.
 */
function VerifyReport({ run, now, lastRun, gap }: { run: Run; now: number; lastRun: Run | null | undefined; gap: CopyGap | null }) {
  const zone = useMemo(browserZone, []);
  const active = runStatusView(run).active;
  const tabs: ItemTab[] = [
    {
      key: "problems",
      label: "Problems",
      count: run.filesFailed,
      status: "failed",
      action: "verify",
      empty: active ? "No damaged copy found so far." : "No damaged copy was found.",
    },
    {
      key: "unverified",
      label: "Not verified",
      count: run.filesSkipped,
      status: "skipped",
      action: "verify",
      empty: active ? "Every copy checked so far could be verified." : "Every copy checked could be verified.",
    },
  ];
  return (
    <section aria-labelledby="h-verify" className="run-card">
      <h2 id="h-verify" className="editor-card-title">
        Verify report
      </h2>
      {lastRun !== undefined && lastRun !== null && hasCopyGap(gap) && (
        <p className="alert alert-warn">
          {copyGapSentence(gap, formatWhen(lastRun.endedAt ?? lastRun.createdAt, now, zone))}{" "}
          <Link to={`/runs/${encodeURIComponent(lastRun.id)}`}>{COPY_GAP_LINK}</Link>
        </p>
      )}
      {run.kind === "verify" && run.filesFailed > 0 && <p className="muted small">{VERIFY_REPAIR_NOTE}</p>}
      <ItemTabs
        run={run}
        label="findings"
        tabs={tabs}
        initial={run.filesFailed === 0 && run.filesSkipped > 0 ? "unverified" : "problems"}
        reloadKey={`${run.status}:${run.filesFailed}:${run.filesSkipped}`}
        problemHeader="Finding"
        text={findingText}
        tone={(item) => (findingKind(item) === "damaged" ? "danger" : "warn")}
        detail={(item) =>
          item.versionAt !== undefined && item.versionAt > 0 ? `previous version of ${formatVersionTime(item.versionAt, zone)}` : null
        }
      />
      <p className="muted small">{VERIFY_EXPLAINER}</p>
    </section>
  );
}

/**
 * /runs: the most recent runs of every job (both kinds, newest first). A verify row's chip reads
 * as on its run page: its gap is from the job's last transfer run before it (transferBefore,
 * attentionOf), found among the runs loaded; none is asked for, so when that run is not among
 * them the row reads as a plain verify.
 */
export function RunsList() {
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [jobs, setJobs] = useState<Map<string, Job>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const zone = useMemo(browserZone, []);

  const load = useCallback(async () => {
    try {
      const [rs, js] = await Promise.all([listRuns({ limit: 50 }), listJobs()]);
      setRuns(rs);
      setJobs(new Map(js.map((j) => [j.id, j])));
      setNow(Date.now());
      setError(null);
    } catch (err) {
      setError(messageOf(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);
  usePolling(load, 5_000, runs?.some((r) => runStatusView(r).active) ?? false);

  // Each verify row's gap, by run id: the runs grouped by job once (each group stays newest first).
  const gaps = useMemo(() => {
    const byJob = new Map<string, Run[]>();
    for (const r of runs ?? []) {
      const group = byJob.get(r.jobId);
      if (group === undefined) byJob.set(r.jobId, [r]);
      else group.push(r);
    }
    const out = new Map<string, CopyGap | null>();
    for (const r of runs ?? []) {
      if (r.kind !== "verify") continue;
      const before = transferBefore(byJob.get(r.jobId) ?? [], r);
      out.set(r.id, before ? attentionOf(before, undefined) : null);
    }
    return out;
  }, [runs]);

  return (
    <section className="page">
      <div className="page-head">
        <h1 tabIndex={-1}>Runs</h1>
        <p className="lede">The 50 most recent runs of all jobs.</p>
      </div>
      <div aria-live="polite" className="live">
        {error !== null && <p className="alert alert-error">{error}</p>}
      </div>
      {runs === null && error === null && <p className="muted">Loading…</p>}
      {runs !== null && runs.length === 0 && (
        <div className="empty">
          No runs yet. Start one with Run now on the <Link to="/jobs">Jobs</Link> page.
        </div>
      )}
      {runs !== null && runs.length > 0 && (
        <ul className="run-list">
          {runs.map((r) => {
            const s = runStatusView(r, gaps.get(r.id));
            const v = progressView(r, now);
            const what =
              r.kind === "verify"
                ? `${r.verifyMode === null ? "" : `${VERIFY_MODES[r.verifyMode].label.toLowerCase()} `}verify · ${v.filesLine} checked`
                : `${v.filesLine} files${v.deleted !== null ? ` · ${v.deleted}` : ""}`;
            // After the start: "took 4 min" once ended, "running…" or "waiting" while active, nothing for "—".
            const took = runTook(r);
            const tookText = took === "—" ? "" : s.active ? ` · ${took}` : ` · took ${took}`;
            return (
              <li key={r.id} className="run-row">
                <Link to={`/runs/${encodeURIComponent(r.id)}`} className="run-row-link">
                  {jobs.get(r.jobId)?.name ?? "Deleted job"}
                </Link>
                <Chip tone={s.tone}>{s.active ? `${s.label} · ${v.percent}%` : s.label}</Chip>
                <span className="muted small">
                  {formatWhen(r.startedAt ?? r.createdAt, now, zone)}
                  {tookText} · {what} · {r.triggeredBy === "schedule" ? "scheduled" : "manual"}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
