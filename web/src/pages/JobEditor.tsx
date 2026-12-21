/**
 * The job editor (spec §9.3, JobEditor mockup), for a new job (/jobs/new) or a saved one
 * (/jobs/:id): name; 1 · from and to (remote + folder, with the folder picker); 2 · encryption;
 * 3 · when it runs (migrate once, or a backup with Manual / Hourly / Daily / Weekly / Custom cron
 * in the job's time zone, a summary and the next 3 runs from `POST /api/schedule/preview`; and,
 * for either type, "Email me when this job finishes"); 4 · filters and advanced settings (parallel
 * transfers, part size, strict mode, previous versions, mirror deletions).
 *
 * - While the job has an active run only the schedule, its on/off switch and "Email me when this
 *   job finishes" can change (the server allows exactly that); every other input is disabled, with
 *   the reason.
 * - Changing where or how files are written clears the job's index on the server, so the editor
 *   warns that the next run copies everything again.
 * - Client checks mirror the server's; a server 400 is shown under the input it names.
 * - Every save of a stored job sends `ifUpdatedAt` (the `updatedAt` the draft was loaded from), so
 *   a stale tab cannot overwrite a newer edit (409 job_changed; the draft is kept).
 * - Mirror deletions turn on only through an explicit confirmation; turning them off needs none.
 * - A new job (not a restore) proposes a destination folder named after the job (folderFromJobName)
 *   and keeps it in step with the name until the folder field is changed in any way (typed,
 *   cleared, or chosen with Browse); a stored job's folder never moves. In every job form, new or
 *   stored, two warnings beside the destination folder (never errors, never blocking a save): the
 *   top of the remote, and a folder other jobs already write to (from `GET /api/jobs`, read once
 *   with the page; a failed listing shows no warning).
 * - Under each endpoint's remote, a line when that Google Drive or OneDrive remote's access has
 *   ended or ends within two days (access-warnings.ts, from the remotes list; once when both
 *   endpoints are the same remote). A warning only: Save stays enabled, focus does not move.
 * - At the top of the Schedule section of a stored job, a line when its last scheduled occurrence
 *   was skipped, because its previous run was still running (Task 8) or because one of its
 *   remotes needed a reconnect (Task 8b) (access-warnings.ts skipLine, from the job's `lastSkip`;
 *   on the job's clock). A note only, like the access lines.
 * - A new job may arrive pre-filled as a restore from Browse (`history.state`, restore.ts): a
 *   banner names where it restores from and that it writes into a new folder; it adds a line when
 *   the chosen destination's names are not case-sensitive, when the chosen folder lies inside what
 *   the backup job backs up, when the backup job decrypts (its files are plain; no destination
 *   remote is pre-filled), and (from a bare remote) how Decrypt or Plain copy was chosen. There
 *   is no in-place switch, and the editor never saves on its own; once saved, the pre-fill is
 *   cleared from the history entry, so Back does not offer it again.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ApiFailure,
  createJob,
  deleteJob,
  getJob,
  listJobs,
  listRemotes,
  listRuns,
  previewSchedule,
  startRun,
  updateJob,
  type Job,
  type PublicRemote,
  type RemoteType,
  type Run,
  type SchedulePreview,
  type Transform,
} from "../api.js";
import { endpointAccessWarnings, skipLine } from "../access-warnings.js";
import { useAppState } from "../app-context.js";
import { FolderPicker } from "../components/FolderPicker.js";
import { messageOf, usePageTitle } from "../components/ui.js";
import {
  CONCURRENCY_HINT,
  definingChanges,
  draftFromJob,
  draftSchedule,
  dstRootWarning,
  dstSharedWarning,
  emptyJobDraft,
  errorsAfterEdit,
  fieldOfJobError,
  followJobName,
  jobRequest,
  jobsSharingDst,
  messageForField,
  deletionNote,
  mirrorBlockedReason,
  mirrorUnsupportedText,
  PART_SIZES,
  partSizeDst,
  partSizeNote,
  type PartSizeDst,
  scheduleChanged,
  updateRequest,
  validateJobDraft,
  type JobDraft,
  type JobFieldErrors,
} from "../job-form.js";
import { runStatusView } from "../progress.js";
import {
  restoreCaseNote,
  restoreGuessNote,
  restoreInsideSourceNote,
  restorePrefillFromState,
  RESTORE_DECRYPT_JOB_NOTE,
  RESTORE_NEW_FOLDER_NOTE,
} from "../restore.js";
import { Link, navigate } from "../router.js";
import {
  browserZone,
  DAY_SHORT,
  firesEveryHour,
  knownZones,
  presetToCron,
  resolveZone,
  sameClock,
  nextRunLines,
  observesDst,
  previewForKey,
  scheduleSummary,
  switchPreset,
  validatePreset,
  WEEK_ORDER,
  zoneOffsetLabel,
  type PresetKind,
  type SchedulePreset,
} from "../schedule.js";
import { useFocusAfterRender } from "../use-focus.js";

const SCHEDULE_FIELDS = new Set(["minute", "time", "days", "cron", "tz"]);
const PREVIEW_DELAY_MS = 400;
const FIX_FIELDS = "Fix the highlighted";
const JOB_CHANGED = "This job was changed in another tab — reload the page to edit the current version";
/** The Advanced section's inputs: it opens while any of them has an error. */
const ADVANCED_FIELDS = ["concurrency", "partSizeMib", "keepVersions", "keepVersionDays", "mirror"] as const;

const FREQUENCIES: [PresetKind, string][] = [
  ["manual", "Manual"],
  ["hourly", "Hourly"],
  ["daily", "Daily"],
  ["weekly", "Weekly"],
  ["custom", "Custom (cron)"],
];

const TRANSFORMS: [Transform, string, string][] = [
  ["encrypt", "Encrypt", "Destination only sees ciphertext"],
  ["decrypt", "Decrypt / restore", "Turn a backup back into files"],
  ["plain", "Plain copy", "No encryption"],
];

type Load =
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "not_found" }
  /** `jobs`: every job, for the shared-folder warning; [] when the listing failed (no warning, no error). */
  | { state: "ok"; remotes: PublicRemote[]; job: Job | null; activeRun: Run | null; jobs: Job[] };

/** A finished preview request, tagged with the inputs (`cron\ntz`) it was computed for. */
type PreviewResult = { key: string; state: "ok"; value: SchedulePreview } | { key: string; state: "error"; code: string; message: string };

type Preview = { state: "idle" } | { state: "loading" } | PreviewResult;

/** ids and ARIA wiring for an input with an optional hint and error. */
function useField(name: string, errors: JobFieldErrors, hasHint = false) {
  const id = useId();
  const error = errors[name];
  const describedBy = [hasHint ? `${id}-hint` : "", error !== undefined ? `${id}-error` : ""].filter(Boolean).join(" ");
  return {
    id,
    error,
    hintId: `${id}-hint`,
    errorId: `${id}-error`,
    input: {
      id,
      "data-field": name,
      "aria-invalid": error !== undefined,
      "aria-describedby": describedBy === "" ? undefined : describedBy,
    },
  };
}

function FieldError(props: { id: string; error: string | undefined }) {
  if (props.error === undefined) return null;
  return (
    <p className="field-error" id={props.id}>
      {props.error}
    </p>
  );
}

export function JobEditor({ id }: { id?: string }) {
  const { refreshJobs } = useAppState();
  const zone = useMemo(browserZone, []);
  /** A restore pre-filled by Browse: read once, for a new job only. */
  const [restoreFrom] = useState(() => (id === undefined ? restorePrefillFromState(history.state, zone) : null));
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [draft, setDraft] = useState<JobDraft | null>(null);
  /** Set once a new job is saved, so a failed "run now" does not create it twice. */
  const [savedId, setSavedId] = useState<string | undefined>(id);
  /** The stored job's `updatedAt` the draft is based on: sent as `ifUpdatedAt` on every save. */
  const [baseUpdatedAt, setBaseUpdatedAt] = useState<number | undefined>(undefined);
  const [errors, setErrors] = useState<JobFieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState<null | "save" | "run" | "delete">(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  /**
   * A new job's destination folder follows its name (Rulings R12, R13): true only for a new job
   * that is not a restore, until the folder field is changed in any way or the job is saved.
   */
  const followRef = useRef(false);
  const focusAfterRender = useFocusAfterRender();

  const reload = useCallback(async () => {
    try {
      const [remotes, job, runs, jobs] = await Promise.all([
        listRemotes(),
        id === undefined ? Promise.resolve(null) : getJob(id),
        id === undefined ? Promise.resolve([] as Run[]) : listRuns({ jobId: id, limit: 1 }),
        // Only for the shared-folder warning: a failed listing shows no warning, never an error.
        listJobs().catch(() => [] as Job[]),
      ]);
      const latest = runs[0] ?? null;
      const activeRun = latest !== null && runStatusView(latest).active ? latest : null;
      setLoad({ state: "ok", remotes, job, activeRun, jobs });
      return { job };
    } catch (err) {
      if (err instanceof ApiFailure && err.status === 404) setLoad({ state: "not_found" });
      else setLoad({ state: "error", message: messageOf(err) });
      return null;
    }
  }, [id]);

  useEffect(() => {
    setDraft(null);
    setSavedId(id);
    setBaseUpdatedAt(undefined);
    // A restore keeps its own `-restored-<date>` folder; a stored job's folder never moves.
    followRef.current = id === undefined && restoreFrom === null;
    void reload().then((r) => {
      if (r === null) return;
      setDraft(r.job === null ? (restoreFrom?.draft ?? emptyJobDraft(zone)) : draftFromJob(r.job, zone));
      setBaseUpdatedAt(r.job?.updatedAt);
    });
  }, [id, reload, zone, restoreFrom]);

  const editing = id !== undefined || savedId !== undefined;
  const stored = load.state === "ok" ? load.job : null;
  const locked = load.state === "ok" && load.activeRun !== null;

  const update = (edit: Partial<JobDraft>) => {
    // First, so errorsAfterEdit below also sees a folder the name moved.
    const followed = followJobName(edit, followRef.current && !editing);
    followRef.current = followed.following;
    const patch = followed.patch;
    setDraft((d) => (d === null ? d : { ...d, ...patch }));
    setErrors((e) => {
      // The edited inputs' errors go (also the days error when only its "could not read" flag changed).
      const next = errorsAfterEdit(e, patch);
      // The summary goes with the last highlighted field; other form errors stay until the next save.
      if (Object.keys(next).length === 0) setFormError((f) => (f?.startsWith(FIX_FIELDS) ? null : f));
      return next;
    });
  };

  /**
   * The input to focus once the errors have rendered (a closed Advanced section has opened, the
   * error text is linked): focusing in the same tick as setErrors would land on stale markup.
   */
  const [focusRequest, setFocusRequest] = useState<{ name: string; seq: number } | null>(null);
  useEffect(() => {
    if (focusRequest === null) return;
    formRef.current?.querySelector<HTMLElement>(`[data-field="${CSS.escape(focusRequest.name)}"]`)?.focus();
  }, [focusRequest]);

  const showErrors = (errs: JobFieldErrors) => {
    setErrors(errs);
    const first = Object.keys(errs)[0];
    if (first !== undefined) {
      setFormError(Object.keys(errs).length === 1 ? `${FIX_FIELDS} field.` : `${FIX_FIELDS} fields.`);
      setFocusRequest((r) => ({ name: first, seq: (r?.seq ?? 0) + 1 }));
    }
  };

  const save = async (andRun: boolean) => {
    if (saving !== null || draft === null) return;
    setFormError(null);
    const all = validateJobDraft(draft);
    const errs = locked ? Object.fromEntries(Object.entries(all).filter(([k]) => SCHEDULE_FIELDS.has(k))) : all;
    if (Object.keys(errs).length > 0) {
      showErrors(errs);
      return;
    }
    setErrors({});
    setSaving(andRun ? "run" : "save");
    let saved: Job;
    try {
      if (savedId !== undefined) {
        // Never an unconditional PUT: without the token a stale tab would win.
        if (baseUpdatedAt === undefined) throw new Error("Something went wrong — reload the page");
        saved = await updateJob(savedId, updateRequest(draft, locked, baseUpdatedAt));
      } else saved = await createJob(jobRequest(draft));
    } catch (err) {
      setSaving(null);
      if (err instanceof ApiFailure && err.code === "job_changed") {
        // The draft stays as typed; saving again is refused the same way until the page is reloaded.
        setFormError(JOB_CHANGED);
        return;
      }
      if (err instanceof ApiFailure && err.code === "run_active") {
        setFormError("A run of this job started meanwhile. Until it ends, only the schedule and “Email me when this job finishes” can be changed.");
        void reload();
        return;
      }
      if (err instanceof ApiFailure && err.code === "mirror_unsupported") {
        // The rule's one sentence (job-form.ts), not a second wording of it from the server.
        const type = load.state === "ok" ? load.remotes.find((r) => r.id === draft.dstRemoteId)?.type : undefined;
        showErrors({ mirror: mirrorUnsupportedText(draft, type) });
        return;
      }
      if (err instanceof ApiFailure) {
        const field = fieldOfJobError(err.code, err.message);
        if (field !== undefined) {
          showErrors({ [field]: messageForField(err.message) });
          return;
        }
      }
      setFormError(messageOf(err));
      return;
    }
    setSavedId(saved.id);
    setBaseUpdatedAt(saved.updatedAt);
    // Saved: from now on it is an existing job, whose folder never follows its name.
    followRef.current = false;
    // The restore is saved: this history entry must not open the pre-filled form again.
    if (restoreFrom !== null) history.replaceState(null, "", `${location.pathname}${location.search}${location.hash}`);
    refreshJobs();
    if (!andRun) {
      navigate("/jobs");
      return;
    }
    try {
      const { runId } = await startRun(saved.id);
      navigate(`/runs/${encodeURIComponent(runId)}`);
    } catch (err) {
      setSaving(null);
      const why = err instanceof ApiFailure && err.code === "run_active" ? "a run of this job is already active" : messageOf(err);
      setFormError(`The job was saved, but the run did not start: ${why}.`);
    }
  };

  const remove = async () => {
    if (savedId === undefined || saving !== null) return;
    setSaving("delete");
    try {
      await deleteJob(savedId);
      refreshJobs();
      navigate("/jobs");
    } catch (err) {
      setSaving(null);
      setConfirmDelete(false);
      setFormError(messageOf(err));
      deleteRef.current?.focus();
    }
  };

  useEffect(() => {
    if (confirmDelete) keepRef.current?.focus();
  }, [confirmDelete]);

  // One heading element across loading, error and loaded: the shell focuses the page's h1 after
  // a navigation, and a heading swapped out from under focus would drop it to <body>.
  const title = load.state === "not_found" ? "Job not found" : editing ? "Edit job" : "New job";
  usePageTitle(load.state === "not_found" ? null : stored?.name ?? null);
  const head = (
    <div className="page-head">
      <BackLink />
      <h1 tabIndex={-1}>{title}</h1>
    </div>
  );

  if (load.state === "loading" || (load.state === "ok" && draft === null)) {
    return (
      <section className="page">
        {head}
        <p className="muted">Loading…</p>
      </section>
    );
  }
  if (load.state === "not_found") {
    return (
      <section className="page">
        {head}
        <div className="empty">This job does not exist (it may have been deleted). <Link to="/jobs">Back to the jobs</Link>.</div>
      </section>
    );
  }
  if (load.state === "error" || draft === null) {
    return (
      <section className="page">
        {head}
        <p className="alert alert-error" role="alert">
          {load.state === "error" ? load.message : "Something went wrong — reload the page"}
        </p>
      </section>
    );
  }

  const remotes = load.remotes;
  const dstRemote = remotes.find((r) => r.id === draft.dstRemoteId);
  const dstType = dstRemote?.type;
  // Beside the destination folder, in every job form (Ruling R14); they never block a save.
  const dstWarnings: DstWarnings = {
    root: dstRootWarning(draft),
    shared: dstSharedWarning(jobsSharingDst(draft, load.jobs, savedId, dstType)),
  };
  const defining = stored === null ? [] : definingChanges(stored, draft);
  const canSaveLocked = stored !== null && scheduleChanged(stored, draft);

  return (
    <section className="page">
      {head}

      {remotes.length < 2 && !editing && (
        <p className="alert alert-warn">
          A job copies from one remote to another. <Link to="/remotes">Add {remotes.length === 0 ? "two remotes" : "a second remote"}</Link>{" "}
          first (or pick the same remote with two separate folders).
        </p>
      )}

      {restoreFrom !== null && !editing && (
        <div className="alert alert-info restore-banner" role="note" aria-label="Restore">
          <p>
            <strong>
              Restoring from {remotes.find((r) => r.id === restoreFrom.draft.srcRemoteId)?.name ?? "the browsed remote"} — review the
              destination before saving.
            </strong>
          </p>
          <p>{RESTORE_NEW_FOLDER_NOTE}</p>
          {restoreFrom.context.decryptJob && <p>{RESTORE_DECRYPT_JOB_NOTE}</p>}
          {restoreGuessNote(restoreFrom.context.guess) !== null && <p>{restoreGuessNote(restoreFrom.context.guess)}</p>}
          {/* These follow the destination the user chooses: announced as they appear. */}
          <div aria-live="polite" className="live">
            {restoreInsideSourceNote(restoreFrom.context.backupJob, draft.dstRemoteId, draft.dstPath) !== null && (
              <p>{restoreInsideSourceNote(restoreFrom.context.backupJob, draft.dstRemoteId, draft.dstPath)}</p>
            )}
            {restoreCaseNote(dstType) !== null && <p>{restoreCaseNote(dstType)}</p>}
          </div>
        </div>
      )}

      {locked && load.activeRun !== null && (
        <p className="alert alert-info">
          A run of this job is in progress. Until it ends you can only change the schedule, switch it on or off, and choose whether
          to be emailed when the job finishes; the other settings are locked. <Link to={`/runs/${encodeURIComponent(load.activeRun.id)}`}>View the run</Link>
        </p>
      )}

      <form
        ref={formRef}
        className="editor"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void save(false);
        }}
      >
        <NameSection draft={draft} errors={errors} locked={locked} update={update} />
        <RouteSection draft={draft} errors={errors} locked={locked} remotes={remotes} update={update} dstWarnings={dstWarnings} />
        <EncryptionSection draft={draft} locked={locked} update={update} />
        <ScheduleSection
          draft={draft}
          errors={errors}
          locked={locked}
          zone={zone}
          update={update}
          skipped={skipLine(stored?.lastSkip, stored?.schedule?.tz ?? zone, Date.now())}
        />
        <FilterSection draft={draft} errors={errors} locked={locked} update={update} dstType={dstType} partDst={partSizeDst(dstRemote)} />

        {/* Always mounted, so the warning is announced when it appears (3A minor). */}
        <div role="status" className="live status-slot">
          {defining.length > 0 && (
            <p className="alert alert-warn">
              You changed the {listWords(defining)}. Saving clears this job's record of what it already copied, so the next run
              treats every file as new and copies everything again.
            </p>
          )}
        </div>

        <div aria-live="assertive" className="live">
          {formError !== null && <p className="alert alert-error">{formError}</p>}
        </div>

        <div className="editor-actions">
          {savedId !== undefined && !locked && !confirmDelete && (
            <button
              ref={deleteRef}
              type="button"
              className="button button-tall button-quiet-danger editor-delete"
              onClick={() => setConfirmDelete(true)}
              disabled={saving !== null}
            >
              Delete job
            </button>
          )}
          <div className="actions actions-end editor-main-actions">
            <Link to="/jobs" className="button button-tall">
              Cancel
            </Link>
            <button type="submit" className="button button-outline" disabled={saving !== null || (locked && !canSaveLocked)}>
              {saving === "save" ? "Saving…" : locked ? "Save changes" : "Save job"}
            </button>
            {!locked && (
              <button type="button" className="button button-primary" onClick={() => void save(true)} disabled={saving !== null}>
                {saving === "run" ? "Starting…" : "Save and run now"}
              </button>
            )}
          </div>
        </div>

        {confirmDelete && (
          <div className="confirm-panel" role="group" aria-label="Confirm deleting the job">
            <p>
              Delete “{stored?.name ?? draft.name}”? Its run history goes with it. Files already copied stay where they are.
            </p>
            <div className="actions">
              <button type="button" className="button button-danger" onClick={() => void remove()} disabled={saving !== null}>
                {saving === "delete" ? "Deleting…" : "Delete job"}
              </button>
              <button
                ref={keepRef}
                type="button"
                className="button"
                onClick={() => {
                  setConfirmDelete(false);
                  focusAfterRender(() => deleteRef.current);
                }}
              >
                Keep job
              </button>
            </div>
          </div>
        )}
      </form>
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

/** "a", "a and b", "a, b and c". */
function listWords(words: string[]): string {
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

interface SectionProps {
  draft: JobDraft;
  errors: JobFieldErrors;
  locked: boolean;
  update: (patch: Partial<JobDraft>) => void;
}

function Card(props: { titleId?: string; title?: ReactNode; className?: string; children: ReactNode }) {
  return (
    <section className={["editor-card", props.className ?? ""].filter(Boolean).join(" ")} aria-labelledby={props.titleId}>
      {props.title !== undefined && (
        <h2 id={props.titleId} className="editor-card-title">
          {props.title}
        </h2>
      )}
      {props.children}
    </section>
  );
}

function NameSection({ draft, errors, locked, update }: SectionProps) {
  const f = useField("name", errors);
  return (
    <section className="editor-card">
      <div className={f.error === undefined ? "field" : "field field-invalid"}>
        <label htmlFor={f.id} className="field-label-strong">
          Job name
        </label>
        <input
          {...f.input}
          type="text"
          value={draft.name}
          onChange={(e) => update({ name: e.target.value })}
          disabled={locked}
          autoComplete="off"
          placeholder="e.g. Photos → R2 nightly"
          maxLength={100}
        />
        <FieldError id={f.errorId} error={f.error} />
      </div>
    </section>
  );
}

/** The destination folder's two warnings (job-form.ts), null when not shown. */
interface DstWarnings {
  root: string | null;
  shared: string | null;
}

function RouteSection({ draft, errors, locked, update, remotes, dstWarnings }: SectionProps & { remotes: PublicRemote[]; dstWarnings: DstWarnings }) {
  const titleId = useId();
  // Each chosen remote's access that has ended or ends soon (access-warnings.ts), under its
  // endpoint; a job whose source and destination are the same remote gets the line once.
  const access = endpointAccessWarnings(draft, new Map(remotes.map((r) => [r.id, r])), Date.now());
  return (
    <Card titleId={titleId} title="1 · From and to">
      <div className="editor-grid">
        <Endpoint side="src" draft={draft} errors={errors} locked={locked} update={update} remotes={remotes} access={access.src} />
        <Endpoint
          side="dst"
          draft={draft}
          errors={errors}
          locked={locked}
          update={update}
          remotes={remotes}
          warnings={dstWarnings}
          access={access.dst}
        />
      </div>
    </Card>
  );
}

/**
 * `warnings`: the destination side's only; texts beside the folder, never an error. `access`: the
 * chosen remote's access warning, under the remote; never an error, no focus change.
 */
function Endpoint({
  side,
  draft,
  errors,
  locked,
  update,
  remotes,
  warnings,
  access,
}: SectionProps & { side: "src" | "dst"; remotes: PublicRemote[]; warnings?: DstWarnings; access: string | null }) {
  const remoteKey = side === "src" ? "srcRemoteId" : "dstRemoteId";
  const pathKey = side === "src" ? "srcPath" : "dstPath";
  const remote = useField(remoteKey, errors);
  const folder = useField(pathKey, errors, true);
  const rootWarning = side === "dst" ? (warnings?.root ?? null) : null;
  const sharedWarning = side === "dst" ? (warnings?.shared ?? null) : null;
  const rootId = `${folder.id}-root`;
  const sharedId = `${folder.id}-shared`;
  // The hint, then the warnings shown, then the error: the order they appear in.
  const folderDescribedBy =
    [folder.hintId, rootWarning !== null ? rootId : "", sharedWarning !== null ? sharedId : "", folder.error !== undefined ? folder.errorId : ""]
      .filter(Boolean)
      .join(" ");
  const [picking, setPicking] = useState(false);
  const browseRef = useRef<HTMLButtonElement>(null);
  const focusAfterRender = useFocusAfterRender();
  const remoteId = draft[remoteKey];
  const chosen = remotes.find((r) => r.id === remoteId);
  const label = side === "src" ? "Source" : "Destination";

  const close = () => {
    setPicking(false);
    focusAfterRender(() => browseRef.current);
  };

  return (
    <div className="endpoint">
      <div className={remote.error === undefined ? "field" : "field field-invalid"}>
        <label htmlFor={remote.id}>{label} remote</label>
        <select
          {...remote.input}
          value={remoteId}
          disabled={locked}
          onChange={(e) => {
            setPicking(false);
            update({ [remoteKey]: e.target.value } as Partial<JobDraft>);
          }}
        >
          <option value="">Choose a remote…</option>
          {remotes.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
          {remoteId !== "" && chosen === undefined && <option value={remoteId}>Unknown remote</option>}
        </select>
        <FieldError id={remote.errorId} error={remote.error} />
      </div>
      {/* Always mounted, so a line that appears with the chosen remote is announced. */}
      <div aria-live="polite" className="live status-slot">
        {access !== null && <p className="remote-note-failed">{access}</p>}
      </div>
      <div className={folder.error === undefined ? "field" : "field field-invalid"}>
        <label htmlFor={folder.id} className="visually-hidden">
          {label} folder
        </label>
        <div className="folder-row">
          <input
            {...folder.input}
            aria-describedby={folderDescribedBy}
            type="text"
            className="mono"
            value={draft[pathKey]}
            disabled={locked}
            onChange={(e) => update({ [pathKey]: e.target.value } as Partial<JobDraft>)}
            placeholder="/ (the whole remote)"
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="off"
          />
          <button
            ref={browseRef}
            type="button"
            className="button button-tall"
            disabled={locked || chosen === undefined}
            aria-expanded={picking}
            onClick={() => setPicking((p) => !p)}
          >
            Browse…<span className="visually-hidden"> {label.toLowerCase()} folders</span>
          </button>
        </div>
        <p className="hint" id={folder.hintId}>
          {label} folder, from the remote's root.{chosen === undefined ? " Choose a remote to browse it." : ""}
        </p>
        {side === "dst" && (
          // Always mounted on the destination side, so a warning is announced when it appears.
          // Warnings only: no aria-invalid, no focus move, Save stays enabled (Ruling R14).
          <div aria-live="polite" className="live status-slot folder-warnings">
            {rootWarning !== null && (
              <p className="hint tone-warn" id={rootId}>
                {rootWarning}
              </p>
            )}
            {sharedWarning !== null && (
              <p className="hint tone-warn" id={sharedId}>
                {sharedWarning}
              </p>
            )}
          </div>
        )}
        <FieldError id={folder.errorId} error={folder.error} />
      </div>
      {picking && chosen !== undefined && (
        <FolderPicker
          remoteId={chosen.id}
          remoteName={chosen.name}
          remote={chosen}
          initialPath={draft[pathKey]}
          onClose={close}
          onChoose={(path) => {
            update({ [pathKey]: path } as Partial<JobDraft>);
            close();
          }}
        />
      )}
    </div>
  );
}

function EncryptionSection({ draft, locked, update }: Omit<SectionProps, "errors">) {
  const titleId = useId();
  const namesId = useId();
  const name = useId();
  return (
    <Card titleId={titleId} title="2 · Encryption">
      <fieldset className="choice-group" disabled={locked}>
        <legend className="field-label">What should happen to the files?</legend>
        {TRANSFORMS.map(([value, title, hint]) => (
          <label key={value} className={draft.transform === value ? "choice choice-selected" : "choice"}>
            <input
              type="radio"
              name={name}
              value={value}
              checked={draft.transform === value}
              onChange={() => update({ transform: value })}
              {...(value === "encrypt" ? { "data-field": "transform" } : {})}
            />
            <span>
              <strong>{title}</strong>
              <span className="choice-hint">{hint}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {draft.transform !== "plain" && (
        <div className="field-check">
          <input
            id={namesId}
            type="checkbox"
            checked={draft.encryptNames}
            disabled={locked}
            onChange={(e) => update({ encryptNames: e.target.checked })}
            aria-describedby={`${namesId}-hint`}
          />
          <label htmlFor={namesId}>{draft.transform === "encrypt" ? "Encrypt file and folder names too" : "Source names are encrypted"}</label>
          <p className="hint" id={`${namesId}-hint`}>
            {draft.transform === "encrypt"
              ? "Recommended: the destination only sees random-looking names."
              : "Turn on if the backup was made with name encryption."}
          </p>
        </div>
      )}
    </Card>
  );
}

/**
 * The zone name to show: the server's canonical spelling when it only differs in case
 * (`asia/jakarta` → `Asia/Jakarta`), else the name as stored or typed (a legacy alias such as
 * `Asia/Calcutta` stays as it is).
 */
function shownZone(tz: string, preview: Preview): string {
  if (preview.state === "ok" && preview.value.tz.toLowerCase() === tz.trim().toLowerCase()) return preview.value.tz;
  return tz;
}

/**
 * `skipped`: the stored job's line about its last skipped scheduled occurrence (access-warnings.ts
 * skipLine), shown under the section's lede, before its first input; a note only, there when the
 * page loads (no live region, no focus change).
 */
function ScheduleSection({ draft, errors, locked, zone, update, skipped }: SectionProps & { zone: string; skipped: string | null }) {
  const titleId = useId();
  const kindName = useId();
  const isBackup = draft.kind === "backup";
  const preview = useSchedulePreview(draft);
  const tzName = shownZone(draft.tz, preview);
  const offset = zoneOffsetLabel(draft.tz, new Date());
  const known = resolveZone(draft.tz) !== null;
  const notifyId = useId();
  return (
    <Card titleId={titleId} title="3 · When should it run?" className="editor-card-accent">
      <p className="muted small editor-card-lede">
        {isBackup ? (
          <>
            Times are in the job's time zone ({tzName === "" ? "none entered" : tzName}
            {known && offset !== null ? `, ${offset}` : known ? "" : " — unknown time zone"}). The app checks every 5 minutes and starts jobs that are due; a start missed by up
            to 60 minutes is caught up with one run.
          </>
        ) : (
          "A migration copies everything once, when you start it."
        )}
      </p>
      {/* Under the lede (which sits close to the title), before the first input. */}
      {skipped !== null && <p className="remote-note-failed">{skipped}</p>}
      <fieldset className="choice-group" disabled={locked}>
        <legend className="field-label">Job type</legend>
        <label className={draft.kind === "migrate" ? "choice choice-selected" : "choice"}>
          <input type="radio" name={kindName} data-field="kind" checked={draft.kind === "migrate"} onChange={() => update({ kind: "migrate" })} />
          <span>
            <strong>Migrate once</strong>
            <span className="choice-hint">Copy everything one time, when you press Run</span>
          </span>
        </label>
        <label className={draft.kind === "backup" ? "choice choice-selected" : "choice"}>
          <input type="radio" name={kindName} checked={draft.kind === "backup"} onChange={() => update({ kind: "backup" })} />
          <span>
            <strong>Backup</strong>
            <span className="choice-hint">Keep copying new and changed files</span>
          </span>
        </label>
      </fieldset>
      {isBackup ? (
        <BackupSchedule draft={draft} errors={errors} zone={zone} update={update} preview={preview} tzName={tzName} />
      ) : (
        <p className="schedule-note">
          Runs once when you click <strong>Save and run now</strong> (or Run now on the Jobs page). Running it again only copies files that
          changed.
        </p>
      )}
      {/* Both job types; outside the locked fieldset: like the schedule, it may change while a run is active. */}
      <div className="field-check">
        <input
          id={notifyId}
          type="checkbox"
          checked={draft.notifyOnSuccess}
          onChange={(e) => update({ notifyOnSuccess: e.target.checked })}
          aria-describedby={`${notifyId}-hint`}
        />
        <label htmlFor={notifyId}>Email me when this job finishes</label>
        <p className="hint" id={`${notifyId}-hint`}>
          Only runs that end after you tick this are emailed. A run that fails, or ends with failed files, is always emailed while notifications are on (Settings → Notifications).
        </p>
      </div>
    </Card>
  );
}

function BackupSchedule({
  draft,
  errors: formErrors,
  zone,
  update,
  preview,
  tzName,
}: Omit<SectionProps, "locked"> & { zone: string; preview: Preview; tzName: string }) {
  const preset = draft.preset;
  const setPreset = (p: SchedulePreset) => update({ preset: p });
  const known = resolveZone(draft.tz) !== null;
  const sameAsMine = sameClock(draft.tz, zone);
  // A 400 from the preview goes under the input it names (the cron or the zone) when it is shown.
  const previewField = preview.state === "error" ? fieldOfJobError(preview.code, preview.message) : undefined;
  const previewOnField = previewField === "tz" || (previewField === "cron" && preset.kind === "custom");
  const errors: JobFieldErrors =
    preview.state === "error" && previewOnField && previewField !== undefined
      ? { [previewField]: messageForField(preview.message), ...formErrors }
      : formErrors;
  const cron = presetToCron(preset);
  const tzField = useField("tz", errors, true);
  const enabledId = useId();
  const zones = useMemo(knownZones, []);
  const listId = useId();
  const scheduleError = (["minute", "time", "days", "cron"] as const).map((k) => errors[k]).find((e) => e !== undefined);

  return (
    <div className="schedule">
      <div role="group" aria-label="Frequency" className="segmented">
        {FREQUENCIES.map(([kind, label]) => (
          <button
            key={kind}
            type="button"
            aria-pressed={preset.kind === kind}
            className="segment"
            onClick={() => setPreset(switchPreset(preset, kind))}
          >
            {label}
          </button>
        ))}
      </div>

      {preset.kind === "manual" && (
        <p className="schedule-note">
          No schedule. The backup runs only when you click <strong>Run now</strong> on the Jobs page.
        </p>
      )}
      {preset.kind === "hourly" && <HourlyInput minute={preset.minute} errors={errors} onChange={(minute) => setPreset({ kind: "hourly", minute })} />}
      {preset.kind === "daily" && (
        <TimeInput label="Every day at" time={preset.time} errors={errors} onChange={(time) => setPreset({ kind: "daily", time })} />
      )}
      {preset.kind === "weekly" && (
        <WeeklyInput preset={preset} errors={errors} onChange={setPreset} />
      )}
      {preset.kind === "custom" && <CronInput cron={preset.cron} errors={errors} onChange={(c) => setPreset({ kind: "custom", cron: c })} />}

      {preset.kind !== "manual" && (
        <>
          <div className={tzField.error === undefined ? "field field-narrow" : "field field-narrow field-invalid"}>
            <label htmlFor={tzField.id}>Time zone</label>
            <div className="folder-row">
              <input
                {...tzField.input}
                type="text"
                list={listId}
                value={draft.tz}
                onChange={(e) => update({ tz: e.target.value })}
                autoComplete="off"
                spellCheck={false}
                autoCapitalize="off"
              />
              {!sameAsMine && (
                <button type="button" className="button button-tall" onClick={() => update({ tz: zone })}>
                  Use mine ({zone})
                </button>
              )}
            </div>
            <datalist id={listId}>
              {zones.map((z) => (
                <option key={z} value={z} />
              ))}
            </datalist>
            <p className="hint" id={tzField.hintId}>
              {sameAsMine
                ? "This is your browser's time zone."
                : !known
                  ? draft.tz.trim() === ""
                    ? "An IANA name such as Europe/Berlin."
                    : "Unknown time zone — keep typing, or pick one from the list (an IANA name such as Europe/Berlin)."
                  : `Your browser is in ${zone}; next runs are shown in both.`}
            </p>
            <FieldError id={tzField.errorId} error={tzField.error} />
          </div>

          <div className="schedule-summary">
            <span className="schedule-summary-title">
              {scheduleSummary(preset, tzName, preview.state === "ok" ? preview.value.summary : null)}
            </span>
            {/* Only settled results are announced, not every keystroke in the inputs above. */}
            <div aria-live="polite" className="live">
              {preview.state === "ok" && (
                <div className="schedule-next">
                  <span>Next runs:</span>
                  <ul>
                    {preview.value.nextRuns.length === 0 && <li>none in the next 4 years</li>}
                    {nextRunLines(preview.value.nextRuns, draft.tz, zone).map((line, i) => (
                      <li key={preview.value.nextRuns[i]}>
                        {line.job}
                        {line.viewer !== null && <span className="muted"> · {line.viewer} your time</span>}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
            {!known && <span className="muted small">Unknown time zone: the next runs appear once it is a valid one.</span>}
            {preview.state === "loading" && <span className="muted small">Working out the next runs…</span>}
            {preview.state === "error" && !previewOnField && scheduleError === undefined && tzField.error === undefined && (
              <span className="field-error">{messageForField(preview.message)}</span>
            )}
            <span className="muted small">
              Stored as <code>{draftSchedule(draft)?.cron ?? cron}</code> in {tzName} · if the previous run is still going, the next one is
              skipped
            </span>
            {firesEveryHour(cron) && (
              <span className="muted small">
                When clocks go back, the repeated hour is skipped (the schedule runs once per wall-clock time).
              </span>
            )}
            {known && observesDst(draft.tz) && preset.kind !== "hourly" && (
              <span className="muted small">
                {tzName} has daylight saving time: on the night clocks go forward, a start time that does not exist that night (such as 02:30)
                is skipped for that day.
              </span>
            )}
          </div>

          <div className="field-check">
            <input
              id={enabledId}
              type="checkbox"
              checked={draft.enabled}
              onChange={(e) => update({ enabled: e.target.checked })}
              aria-describedby={`${enabledId}-hint`}
            />
            <label htmlFor={enabledId}>Run on this schedule</label>
            <p className="hint" id={`${enabledId}-hint`}>
              Turn off to pause the schedule without losing it. Run now still works.
            </p>
          </div>
        </>
      )}
    </div>
  );
}

/**
 * The server's reading of the draft's schedule (summary, canonical zone, next 3 runs), debounced.
 * A result is only returned for the inputs it was computed for: after any edit the hook answers
 * "loading" until the new result arrives, so a stale preview is never shown with new inputs.
 */
function useSchedulePreview(draft: JobDraft): Preview {
  const [result, setResult] = useState<PreviewResult | null>(null);
  const schedule = draftSchedule(draft);
  const valid =
    schedule !== null && Object.keys(validatePreset(draft.preset)).length === 0 && resolveZone(schedule.tz) !== null;
  const key = valid && schedule !== null ? `${schedule.cron}\n${schedule.tz}` : "";

  useEffect(() => {
    if (key === "") return;
    const [cron, tz] = key.split("\n") as [string, string];
    let live = true;
    const timer = setTimeout(() => {
      previewSchedule({ cron, tz }).then(
        (value) => live && setResult({ key, state: "ok", value }),
        (err: unknown) =>
          live &&
          setResult(
            err instanceof ApiFailure
              ? { key, state: "error", code: err.code, message: err.message }
              : { key, state: "error", code: "unknown", message: messageOf(err) },
          ),
      );
    }, PREVIEW_DELAY_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [key]);

  if (key === "") return { state: "idle" };
  return previewForKey(result, key) ?? { state: "loading" };
}

function HourlyInput(props: { minute: number; errors: JobFieldErrors; onChange: (m: number) => void }) {
  const f = useField("minute", props.errors);
  return (
    <div className={f.error === undefined ? "inline-field" : "inline-field field-invalid"}>
      <label htmlFor={f.id}>Every hour at minute</label>
      <input
        {...f.input}
        type="number"
        min={0}
        max={59}
        step={1}
        inputMode="numeric"
        className="input-narrow"
        value={Number.isNaN(props.minute) ? "" : props.minute}
        onChange={(e) => props.onChange(e.target.value === "" ? Number.NaN : Number(e.target.value))}
      />
      <FieldError id={f.errorId} error={f.error} />
    </div>
  );
}

function TimeInput(props: { label: string; time: string; errors: JobFieldErrors; onChange: (t: string) => void }) {
  const f = useField("time", props.errors);
  return (
    <div className={f.error === undefined ? "inline-field" : "inline-field field-invalid"}>
      <label htmlFor={f.id}>{props.label}</label>
      <input {...f.input} type="time" step={60} value={props.time} onChange={(e) => props.onChange(e.target.value)} />
      <FieldError id={f.errorId} error={f.error} />
    </div>
  );
}

function WeeklyInput(props: { preset: Extract<SchedulePreset, { kind: "weekly" }>; errors: JobFieldErrors; onChange: (p: SchedulePreset) => void }) {
  const { preset } = props;
  const daysError = props.errors["days"];
  const errorId = useId();
  const toggle = (day: number, on: boolean) => {
    const days = on ? [...preset.days, day] : preset.days.filter((d) => d !== day);
    props.onChange({ ...preset, days });
  };
  return (
    <div className="weekly">
      <fieldset className={daysError === undefined ? "day-group" : "day-group field-invalid"} aria-describedby={daysError === undefined ? undefined : errorId}>
        <legend>On these days</legend>
        {WEEK_ORDER.map((day, i) => {
          const on = preset.days.includes(day);
          return (
            <label key={day} className={on ? "day day-selected" : "day"}>
              <input
                type="checkbox"
                checked={on}
                onChange={(e) => toggle(day, e.target.checked)}
                {...(i === 0 ? { "data-field": "days" } : {})}
                aria-invalid={daysError !== undefined}
              />
              {DAY_SHORT[day]}
            </label>
          );
        })}
      </fieldset>
      <FieldError id={errorId} error={daysError} />
      <TimeInput label="at" time={preset.time} errors={props.errors} onChange={(time) => props.onChange({ ...preset, time })} />
    </div>
  );
}

function CronInput(props: { cron: string; errors: JobFieldErrors; onChange: (c: string) => void }) {
  const f = useField("cron", props.errors, true);
  return (
    <div className={f.error === undefined ? "field field-narrow" : "field field-narrow field-invalid"}>
      <label htmlFor={f.id}>Cron expression (5 fields, in the job's time zone)</label>
      <input
        {...f.input}
        type="text"
        className="mono"
        value={props.cron}
        onChange={(e) => props.onChange(e.target.value)}
        autoComplete="off"
        spellCheck={false}
        autoCapitalize="off"
      />
      <p className="hint" id={f.hintId}>
        minute · hour · day of month · month · day of week — smallest interval is 5 minutes
      </p>
      <FieldError id={f.errorId} error={f.error} />
    </div>
  );
}

function FilterSection({
  draft,
  errors,
  locked,
  update,
  dstType,
  partDst,
}: SectionProps & { dstType: RemoteType | undefined; partDst: PartSizeDst | undefined }) {
  const titleId = useId();
  const inc = useField("includeGlob", errors, true);
  const exc = useField("excludeGlob", errors, true);
  const conc = useField("concurrency", errors, true);
  // R15: the job keeps the size it stores; an S3-type destination is told what it really gets, and
  // an SFTP one that takes whole files only that it uses none (plan 2026-12-04).
  const partNote = partSizeNote(partDst, draft.partSizeMib);
  const part = useField("partSizeMib", errors, partNote !== null);
  const strictId = useId();
  const sizes = PART_SIZES.includes(draft.partSizeMib as (typeof PART_SIZES)[number])
    ? [...PART_SIZES]
    : [...PART_SIZES, draft.partSizeMib].sort((a, b) => a - b);
  // Open while one of its inputs has an error, and as the user left it otherwise (never collapsed
  // under them). A job that mirrors opens with it shown: that setting deletes files.
  const [userOpen, setUserOpen] = useState(draft.mirror);
  const advancedOpen = userOpen || ADVANCED_FIELDS.some((k) => errors[k] !== undefined);
  return (
    <Card
      titleId={titleId}
      title={
        <>
          4 · Filters <span className="title-aside">(optional)</span>
        </>
      }
    >
      <fieldset className="plain-fieldset" disabled={locked}>
        <div className="editor-grid">
          <div className={inc.error === undefined ? "field" : "field field-invalid"}>
            <label htmlFor={inc.id}>Only include</label>
            <input
              {...inc.input}
              type="text"
              className="mono"
              value={draft.includeGlob}
              onChange={(e) => update({ includeGlob: e.target.value })}
              placeholder="e.g. **/*.pdf, Photos/**"
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="off"
            />
            <p className="hint" id={inc.hintId}>
              Comma-separated patterns, relative to the source folder, case-sensitive.
            </p>
            <FieldError id={inc.errorId} error={inc.error} />
          </div>
          <div className={exc.error === undefined ? "field" : "field field-invalid"}>
            <label htmlFor={exc.id}>Exclude</label>
            <input
              {...exc.input}
              type="text"
              className="mono"
              value={draft.excludeGlob}
              onChange={(e) => update({ excludeGlob: e.target.value })}
              placeholder="e.g. **/node_modules/**, **/*.tmp"
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="off"
            />
            <p className="hint" id={exc.hintId}>
              Matched the same way; an excluded file is never copied.
            </p>
            <FieldError id={exc.errorId} error={exc.error} />
          </div>
        </div>
        <details className="advanced" open={advancedOpen} onToggle={(e) => setUserOpen(e.currentTarget.open)}>
          <summary>Advanced: parallel transfers, part size, strict mode, previous versions, mirror deletions</summary>
          <div className="advanced-row">
            <div className={conc.error === undefined ? "field" : "field field-invalid"}>
              <label htmlFor={conc.id}>Parallel transfers</label>
              <select
                {...conc.input}
                value={draft.concurrency}
                onChange={(e) => update({ concurrency: Number(e.target.value) as 1 | 2 | 3 })}
              >
                <option value={1}>1</option>
                <option value={2}>2</option>
                <option value={3}>3</option>
              </select>
              <p className="hint" id={conc.hintId}>
                {CONCURRENCY_HINT}
              </p>
              <FieldError id={conc.errorId} error={conc.error} />
            </div>
            <div className={part.error === undefined ? "field" : "field field-invalid"}>
              <label htmlFor={part.id}>Part size for big files</label>
              <select {...part.input} value={draft.partSizeMib} onChange={(e) => update({ partSizeMib: Number(e.target.value) })}>
                {sizes.map((s) => (
                  <option key={s} value={s}>
                    {s} MiB
                  </option>
                ))}
              </select>
              {partNote !== null && (
                <p className="hint" id={part.hintId}>
                  {partNote}
                </p>
              )}
              <FieldError id={part.errorId} error={part.error} />
            </div>
            <div className="field-check advanced-strict">
              <input id={strictId} type="checkbox" checked={draft.strict} onChange={(e) => update({ strict: e.target.checked })} />
              <label htmlFor={strictId}>Mark the run failed if any file fails</label>
            </div>
          </div>
          <VersionsFields draft={draft} errors={errors} update={update} dstType={dstType} />
          <MirrorField draft={draft} errors={errors} update={update} dstType={dstType} />
        </details>
      </fieldset>
    </Card>
  );
}

/** "0" (or "00"): no previous versions are kept, and none are pruned. */
const versionsOff = (d: JobDraft) => /^\s*0+\s*$/.test(d.keepVersions);

function VersionsFields({ draft, errors, update, dstType }: Omit<SectionProps, "locked"> & { dstType: RemoteType | undefined }) {
  const keep = useField("keepVersions", errors, true);
  const days = useField("keepVersionDays", errors, true);
  const off = versionsOff(draft);
  const note = deletionNote(dstType);
  return (
    <div className="advanced-row advanced-versions">
      <div className={keep.error === undefined ? "field" : "field field-invalid"}>
        <label htmlFor={keep.id}>Previous versions to keep</label>
        <input
          {...keep.input}
          type="number"
          min={0}
          max={100}
          step={1}
          inputMode="numeric"
          className="input-narrow"
          value={draft.keepVersions}
          onChange={(e) => update({ keepVersions: e.target.value })}
          // Clearing text the input could not read ("1e") keeps the value "" and fires no change:
          // every input event counts as an edit, so a stale error goes (3A minor).
          onInput={(e) => {
            if (errors["keepVersions"] !== undefined) update({ keepVersions: e.currentTarget.value });
          }}
        />
        <p className="hint" id={keep.hintId}>
          0 keeps none. When a changed file replaces its backup copy, the old copy is moved to the hidden <code>.ecs-versions</code>{" "}
          folder at the destination.{note === null ? "" : ` ${note}`}
        </p>
        <FieldError id={keep.errorId} error={keep.error} />
      </div>
      <div className={days.error === undefined ? "field" : "field field-invalid"}>
        <label htmlFor={days.id}>Delete versions older than (days)</label>
        <input
          {...days.input}
          type="number"
          min={1}
          max={3650}
          step={1}
          inputMode="numeric"
          className="input-narrow"
          value={draft.keepVersionDays}
          // An input with an error stays usable, so the highlighted field can always be fixed.
          disabled={off && days.error === undefined}
          onChange={(e) => update({ keepVersionDays: e.target.value })}
          // Text the input cannot read ("1e", "--") reads as "": flag it so it is not saved as
          // "no age limit". onInput, because onChange does not fire while the value stays "".
          // Any input event while the field shows an error is an edit too, so clearing "1e" clears
          // the stale error (errorsAfterEdit maps the flag to this input; 3A minor).
          onInput={(e) => {
            const unreadable = e.currentTarget.validity.badInput;
            if (unreadable !== draft.keepVersionDaysUnreadable || days.error !== undefined) update({ keepVersionDaysUnreadable: unreadable });
          }}
        />
        <p className="hint" id={days.hintId}>
          {off ? "Keep at least one previous version to set an age limit." : "Leave blank to keep versions whatever their age."}
        </p>
        <FieldError id={days.errorId} error={days.error} />
      </div>
    </div>
  );
}

/**
 * The mirror deletions switch, with its warning always shown. Ticking it does not turn mirror on:
 * it opens a confirmation (focus on the safe button), and only "Turn on mirror deletions" sets it.
 * Unticking needs no confirmation. On a destination where the server would refuse mirror, the
 * switch is unavailable with the reason (or, if mirror is already on, stays usable to turn it off).
 * Unavailable means `aria-disabled`, not `disabled` (R18): the switch still takes focus, so its
 * description, the reason, is read by keyboard and screen-reader users; a click or Space on it
 * changes nothing and opens nothing.
 */
function MirrorField({ draft, errors, update, dstType }: Omit<SectionProps, "locked"> & { dstType: RemoteType | undefined }) {
  const id = useId();
  const error = errors["mirror"];
  const blocked = mirrorBlockedReason(draft, dstType);
  const unavailable = blocked !== null && !draft.mirror;
  const note = deletionNote(dstType);
  const [confirming, setConfirming] = useState(false);
  const checkRef = useRef<HTMLInputElement>(null);
  const keepOffRef = useRef<HTMLButtonElement>(null);
  const focusAfterRender = useFocusAfterRender();
  const withVersions = !versionsOff(draft) && /^\s*\d+\s*$/.test(draft.keepVersions);
  // Mirror stays on when versions are lowered to 0 later (or a stored mirror job is edited down):
  // the confirmation's promise no longer holds, so the block says so for as long as that lasts.
  const permanent = draft.mirror && !withVersions;

  useEffect(() => {
    if (confirming) keepOffRef.current?.focus();
  }, [confirming]);

  // A blocked spell closes a pending confirmation for good: it never reopens unasked.
  useEffect(() => {
    if (blocked !== null) setConfirming(false);
  }, [blocked]);

  const close = (on: boolean) => {
    if (on) update({ mirror: true });
    setConfirming(false);
    focusAfterRender(() => checkRef.current);
  };

  const hintId = `${id}-hint`;
  const reasonId = `${id}-reason`;
  const errorId = `${id}-error`;
  const permanentId = `${id}-permanent`;
  const describedBy = [hintId, permanent ? permanentId : "", blocked !== null ? reasonId : "", error !== undefined && error !== blocked ? errorId : ""]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={error === undefined ? "mirror-block" : "mirror-block mirror-block-invalid"}>
      <div className="field-check">
        <input
          ref={checkRef}
          id={id}
          type="checkbox"
          data-field="mirror"
          checked={draft.mirror}
          aria-disabled={unavailable}
          aria-invalid={error !== undefined}
          aria-describedby={describedBy}
          onChange={(e) => {
            if (unavailable) return;
            if (!e.target.checked) {
              setConfirming(false);
              update({ mirror: false });
            } else setConfirming(true);
          }}
        />
        <label htmlFor={id} className="mirror-label">
          Mirror deletions
        </label>
        <p className="mirror-warning" id={hintId}>
          Deletes files at the destination when their source file is gone. A wrong source folder, an unmounted disk or an emptied
          bucket can therefore delete backup copies. Off by default.
        </p>
        {/* Always mounted, so the line is announced when it appears (3A minor). */}
        <div role="status" className="live status-slot mirror-status">
          {permanent && (
            <p className="mirror-warning mirror-permanent" id={permanentId}>
              No previous versions kept: deleted copies are gone from the destination.
            </p>
          )}
        </div>
        {blocked !== null && (
          <p className={draft.mirror ? "field-error mirror-reason" : "hint mirror-reason"} id={reasonId}>
            {blocked}
          </p>
        )}
        {error !== undefined && error !== blocked && (
          <p className="field-error mirror-reason" id={errorId}>
            {error}
          </p>
        )}
      </div>
      {confirming && !draft.mirror && blocked === null && (
        <div className="confirm-panel" role="group" aria-label="Confirm turning on mirror deletions">
          <p>
            Turn on mirror deletions? Each run then deletes the destination copies of files that are gone from the source.{" "}
            {withVersions ? (
              <>
                Deleted files are moved to <code>.ecs-versions</code> and kept as previous versions until the version limits above
                remove them.
              </>
            ) : (
              "With no previous versions kept, a deleted copy is gone from the destination."
            )}
            {note === null ? "" : ` ${note}`}
          </p>
          <div className="actions">
            <button ref={keepOffRef} type="button" className="button button-tall" onClick={() => close(false)}>
              Keep off
            </button>
            <button type="button" className="button button-danger button-tall" onClick={() => close(true)}>
              Turn on mirror deletions
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
