/**
 * Settings (Settings mockup): the key fingerprint and how to recover without the app, the
 * Cloudflare Access details (the two optional variables, who is signed in, that the app has one
 * user and how to hand it to another address; never the configured address), email notifications
 * (components/NotificationsCard.tsx: the addresses and the test email), the settings file's
 * export and import (Plan 3D decision 16), and the version with the file format and chunk size.
 *
 * Export fetches the file and saves it through a temporary `<a download>` (a recorded deviation,
 * see exportSettings in api.ts), so a refusal or an expired Access session is shown. Import reads
 * the chosen file in the page (1 MiB at most), asks the server for a plan (which writes nothing),
 * shows it as two tables, and applies it only after one confirmation, bound to the plan's hash. A
 * missing remote is added from the Remotes page, its form pre-filled through `history.state`; the
 * import itself is kept nowhere outside this page, so the user chooses the file again afterwards.
 * Nothing from the file is rendered as HTML: names and server sentences are React text.
 */
import { useCallback, useEffect, useId, useRef, useState, type ChangeEvent } from "react";
import {
  ApiFailure,
  applyImport,
  exportSettings,
  getSettings,
  listRemotes,
  planImport,
  type ImportPlan,
  type ImportResult,
  type Settings as SettingsData,
} from "../api.js";
import { useAppState } from "../app-context.js";
import { NOTIFICATIONS_ANCHOR, NotificationsCard } from "../components/NotificationsCard.js";
import { Chip, messageOf } from "../components/ui.js";
import { REPO } from "../links.js";
import { visibleName } from "../listing.js";
import { navigate } from "../router.js";
import {
  aboutLine,
  applyFailure,
  fileSizeError,
  IMPORTED_JOBS_NOTE,
  importNavigationState,
  jobStatusText,
  jobTone,
  KEY_MISMATCH_WARNING,
  planSummary,
  readSettingsFile,
  remoteRowView,
  remoteTypeLabel,
  resultSummary,
} from "../settings-file.js";
import { accessCardUserLine, accessRow, EXPORT_NOTES_HEADING, sentence } from "../text.js";

/**
 * The project's documentation (the app itself serves no docs). Plain links: the CSP limits fetches,
 * not navigation. The link texts name the destination, so it stays findable if an anchor moves.
 * Recovery never names an install command: the CLI is not on npm and its scope is unclaimed, so
 * such a command would fail, or run a squatter's code next to the master key
 * (test/web/no-unpublished-cli-install.test.ts). REPO lives in ../links.ts (the Run page links too).
 */
const RECOVERY_GUIDE = `${REPO}/blob/main/docs/recovery.md`;
const FORMAT_DOC = `${REPO}/blob/main/docs/FORMAT.md`;
const SECURITY_DOC = `${REPO}/blob/main/docs/SECURITY.md`;

export function Settings() {
  const [settings, setSettings] = useState<SettingsData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    getSettings().then(
      (s) => live && setSettings(s),
      (err: unknown) => live && setError(messageOf(err)),
    );
    return () => {
      live = false;
    };
  }, []);

  // The emails' footer links to /settings#notifications. The card renders only once the settings
  // have loaded, after the browser's own jump to the fragment, so scroll to it then, once, and
  // move the focus to its heading, so a keyboard or screen-reader user starts there too.
  const jumped = useRef(false);
  useEffect(() => {
    if (settings === null || jumped.current) return;
    jumped.current = true;
    if (location.hash !== `#${NOTIFICATIONS_ANCHOR}`) return;
    const card = document.getElementById(NOTIFICATIONS_ANCHOR);
    card?.scrollIntoView();
    card?.querySelector<HTMLElement>("h2")?.focus({ preventScroll: true });
  }, [settings]);

  const identity = settings?.identity ?? null;
  // Never the "not set or not valid" text here: in the dev bypass it would describe the local preview.
  const oneUser = settings === null ? null : accessCardUserLine(identity?.mode ?? null, settings.allowedEmailSet);

  const access = accessRow(identity, settings?.accessConfigured ?? false);

  return (
    <section className="page">
      <h1 tabIndex={-1}>Settings</h1>
      <div aria-live="polite" className="live">
        {error !== null && <p className="alert alert-error">{error}</p>}
      </div>
      {settings === null && error === null && <p className="muted">Loading…</p>}
      {settings !== null && (
        <div className="settings">
          <section aria-labelledby="h-key" className="editor-card">
            <h2 id="h-key" className="editor-card-title">
              Encryption key
            </h2>
            <dl className="settings-dl">
              <dt>Fingerprint</dt>
              <dd>
                <code>{settings.fingerprint}</code>
              </dd>
            </dl>
            <p className="muted small">
              The key is stored as the Worker secret <code>MASTER_KEY</code> and is never shown here. Keep this fingerprint with your copy
              of the key: the offline <code>storagerelay</code> tool prints the same one, so you can tell which key belongs to a backup.
            </p>
            <p className="muted small">
              To recover files without this app, follow the recovery guide: it builds the offline <code>storagerelay</code> tool from the
              project's source code (it is not published as a package, so do not install one by that name).{" "}
              <a href={RECOVERY_GUIDE} target="_blank" rel="noopener noreferrer">
                Recovery guide
              </a>
            </p>
          </section>

          <section aria-labelledby="h-access" className="editor-card">
            <h2 id="h-access" className="editor-card-title">
              Access
            </h2>
            <dl className="settings-dl">
              <dt>Team domain</dt>
              <dd>{access.teamDomain.as === "code" ? <code>{access.teamDomain.text}</code> : access.teamDomain.text}</dd>
              <dt>Application audience</dt>
              <dd>{access.audience}</dd>
              <dt>Signed in as</dt>
              <dd>
                {identity?.mode === "access"
                  ? identity.email
                  : identity?.mode === "dev"
                    ? "Development mode (local bypass, no Access sign-in)"
                    : "Unknown"}
              </dd>
            </dl>
            {oneUser !== null && (
              <p className="muted small">
                {oneUser} To hand the app to another address, change <code>ALLOWED_EMAILS</code> in the Worker's Variables and Secrets, and make
                sure the Access policy lets the new address sign in; the new address gets everything that is here.
              </p>
            )}
          </section>

          <NotificationsCard signedInEmail={identity?.mode === "access" ? identity.email : null} />

          <ExportImportCard />

          <section aria-labelledby="h-about" className="editor-card">
            <h2 id="h-about" className="editor-card-title">
              About
            </h2>
            <p>{aboutLine(settings)}</p>
            <p>Open source (Apache-2.0)</p>
            <p>
              <a href={FORMAT_DOC} target="_blank" rel="noopener noreferrer">
                How the encryption works (docs/FORMAT.md)
              </a>
            </p>
            <p>
              <a href={SECURITY_DOC} target="_blank" rel="noopener noreferrer">
                Security policy and how to report a vulnerability
              </a>
            </p>
          </section>
        </div>
      )}
    </section>
  );
}

/**
 * Saves `blob` under `fileName` through a temporary hidden link (the `hidden` attribute, never a
 * style), then revokes its URL. Used only for the settings export: a recorded deviation from
 * "downloads are plain links" (controller ruling, Task 8 review I1; see exportSettings in api.ts).
 */
function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.hidden = true;
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    a.remove();
    // After the click: the download has its own reference by then.
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

/** What moves focus after the next render. */
type FocusTarget = "apply" | "plan" | "result" | "importError" | null;

/**
 * Export (fetched, then saved; aria-disabled and ignored while in flight, as each GET writes an
 * audit row) and import (choose a file → plan → confirm → apply). Names from the file are shown
 * through visibleName, so a bidi control cannot make one read as another.
 */
function ExportImportCard() {
  const id = useId();
  const { refreshJobs } = useAppState();
  const [exporting, setExporting] = useState(false);
  const exportingRef = useRef(false);
  const [exportError, setExportError] = useState<string | null>(null);
  /** The last saved export's notes (the file's `warnings`): a remote not read, a remote or job left out. */
  const [exportNotes, setExportNotes] = useState<string[]>([]);
  /** The file the plan was made for, as read (sent again for Re-check and apply). */
  const [chosen, setChosen] = useState<{ file: unknown } | null>(null);
  const [plan, setPlan] = useState<ImportPlan | null>(null);
  /** The type of each remote here by name, for "here, but another type of remote". */
  const [hereTypes, setHereTypes] = useState<ReadonlyMap<string, string>>(new Map());
  const [planning, setPlanning] = useState(false);
  /** An error about the file or the plan (fixed sentences or server messages). */
  const [importError, setImportError] = useState<string | null>(null);
  const [planNotice, setPlanNotice] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [focusNext, setFocusNext] = useState<FocusTarget>(null);
  const applyingRef = useRef(false);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const applyButtonRef = useRef<HTMLButtonElement>(null);
  const planTitleRef = useRef<HTMLHeadingElement>(null);
  const resultRef = useRef<HTMLParagraphElement>(null);
  const importErrorRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (confirming) confirmRef.current?.focus();
  }, [confirming]);

  // After React has committed the state that goes with it (a frame queued after an await may run first).
  useEffect(() => {
    if (focusNext === null) return;
    if (focusNext === "apply") applyButtonRef.current?.focus();
    else if (focusNext === "plan") planTitleRef.current?.focus();
    else if (focusNext === "importError") importErrorRef.current?.focus();
    else resultRef.current?.focus();
    setFocusNext(null);
  }, [focusNext]);

  const doExport = async () => {
    if (exportingRef.current) return;
    exportingRef.current = true;
    setExporting(true);
    setExportError(null);
    setExportNotes([]);
    try {
      const { blob, fileName, warnings } = await exportSettings();
      saveBlob(blob, fileName);
      setExportNotes(warnings);
    } catch (err) {
      setExportError(messageOf(err));
    } finally {
      exportingRef.current = false;
      setExporting(false);
    }
  };

  /** Plans `file` (and reads the remotes here for the type comparison). */
  const makePlan = useCallback(async (file: { file: unknown }, notice: string | null = null): Promise<boolean> => {
    setPlanning(true);
    setImportError(null);
    setApplyError(null);
    setConfirming(false);
    try {
      const [next, remotes] = await Promise.all([planImport(file.file), listRemotes().catch(() => null)]);
      setPlan(next);
      setHereTypes(new Map((remotes ?? []).map((r): [string, string] => [r.name, r.type])));
      setPlanNotice(notice);
      return true;
    } catch (err) {
      setPlan(null);
      setPlanNotice(null);
      setImportError(messageOf(err));
      return false;
    } finally {
      setPlanning(false);
    }
  }, []);

  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const input = e.target;
    const picked = input.files?.[0];
    // Cleared at once, so choosing the same file again (after adding a remote) is a change too.
    input.value = "";
    if (picked === undefined) return;
    setImportError(null);
    setResult(null);
    setPlan(null);
    setChosen(null);
    setPlanNotice(null);
    setApplyError(null);
    const tooLarge = fileSizeError(picked.size);
    if (tooLarge !== null) {
      setImportError(tooLarge);
      return;
    }
    let text: string;
    try {
      text = await picked.text();
    } catch {
      setImportError("The file could not be read. Choose it again.");
      return;
    }
    const read = readSettingsFile(text);
    if (!read.ok) {
      setImportError(read.message);
      return;
    }
    const file = { file: read.file };
    setChosen(file);
    await makePlan(file);
  };

  const apply = async () => {
    if (chosen === null || plan === null || applyingRef.current) return;
    applyingRef.current = true;
    setApplying(true);
    setApplyError(null);
    try {
      const done = await applyImport(chosen.file, plan.planHash);
      setResult(done);
      setPlan(null);
      setConfirming(false);
      setFocusNext("result");
      if (done.created.length > 0) refreshJobs();
    } catch (err) {
      const failure =
        err instanceof ApiFailure ? applyFailure(err.status, err.code, err.message) : { text: messageOf(err), replan: false };
      setConfirming(false);
      if (failure.replan) {
        // A failed re-plan removes the plan and its buttons: focus goes to the error that says why.
        setFocusNext((await makePlan(chosen, failure.text)) ? "plan" : "importError");
      } else {
        setApplyError(failure.text);
        setFocusNext("apply");
      }
    } finally {
      applyingRef.current = false;
      setApplying(false);
    }
  };

  /** Re-check: a plan that can no longer be made takes its buttons with it, so focus goes to the error. */
  const recheck = async (file: { file: unknown }) => {
    if (!(await makePlan(file))) setFocusNext("importError");
  };

  const summary = plan === null ? null : planSummary(plan);

  return (
    <section aria-labelledby={`${id}-title`} className="editor-card">
      <h2 id={`${id}-title`} className="editor-card-title">
        Export / import configuration
      </h2>
      <p className="muted small">
        Download your remotes and jobs, without passwords, keys or tokens, to move them to another deployment. Importing a file creates
        its jobs only, switched off and with mirror deletions off; remotes are added by you, with their credentials.
      </p>
      <div className="actions">
        {/* aria-disabled, not disabled: the focused button keeps the focus while the export runs (doExport ignores a second click). */}
        <button type="button" className="button button-tall" aria-disabled={exporting} onClick={() => void doExport()}>
          {exporting ? "Exporting…" : "Export"}
        </button>
        <label className="button button-tall file-button">
          {planning ? "Reading…" : "Import…"}
          <input
            type="file"
            accept=".json,application/json"
            className="visually-hidden"
            disabled={planning || applying}
            onChange={(e) => void onFile(e)}
          />
        </label>
      </div>

      <div aria-live="polite" className="live">
        {exportError !== null && <p className="alert alert-error">{exportError}</p>}
        {exportNotes.length > 0 && (
          <div className="alert alert-warn">
            <p>{EXPORT_NOTES_HEADING}</p>
            <ul>
              {exportNotes.map((note, i) => (
                <li key={i}>{visibleName(sentence(note))}.</li>
              ))}
            </ul>
          </div>
        )}
        {importError !== null && (
          <p ref={importErrorRef} tabIndex={-1} className="alert alert-error">
            {importError}
          </p>
        )}
        {planNotice !== null && <p className="alert alert-warn">{planNotice}</p>}
        {plan !== null && summary !== null && !planning && (
          <p className="visually-hidden">
            Plan ready. {summary.lines[0] ?? ""}
          </p>
        )}
        {result !== null && (
          <p ref={resultRef} tabIndex={-1} className={result.created.length > 0 ? "alert alert-ok" : "alert alert-warn"}>
            {resultSummary(result)}
          </p>
        )}
      </div>
      {result !== null && <ImportResultLists result={result} />}

      {plan !== null && summary !== null && chosen !== null && (
        <div className="import-plan">
          <h3 ref={planTitleRef} tabIndex={-1} className="import-plan-title">
            What the import would do
          </h3>
          {!plan.keyMatches && <p className="alert alert-warn">{KEY_MISMATCH_WARNING}</p>}

          <h4 className="import-table-title">Remotes</h4>
          {plan.remotes.length === 0 ? (
            <p className="muted small">The file names no remotes.</p>
          ) : (
            <div className="table-scroll">
              <table className="import-table" role="table">
                <thead role="rowgroup">
                  <tr role="row">
                    <th scope="col" role="columnheader">
                      Remote
                    </th>
                    <th scope="col" role="columnheader">
                      Type
                    </th>
                    <th scope="col" role="columnheader">
                      Here
                    </th>
                  </tr>
                </thead>
                <tbody role="rowgroup">
                  {plan.remotes.map((r) => {
                    const view = remoteRowView(r, hereTypes.get(r.name));
                    return (
                      <tr key={r.name} role="row">
                        <td className="import-name" role="cell">
                          {visibleName(r.name)}
                        </td>
                        <td role="cell">{remoteTypeLabel(r.type)}</td>
                        <td role="cell">
                          <div className="import-status">
                            <Chip tone={view.tone} className="import-chip">
                              {view.status}
                            </Chip>
                            {view.notes.map((n) => (
                              <p key={n} className="hint">
                                {n}
                              </p>
                            ))}
                            {view.canAdd && (
                              <button
                                type="button"
                                className="button button-small import-add"
                                onClick={() =>
                                  navigate("/remotes", { state: importNavigationState({ type: r.type, name: r.name, config: r.config }) })
                                }
                              >
                                Add this remote…
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <h4 className="import-table-title">Jobs</h4>
          {plan.jobs.length === 0 ? (
            <p className="muted small">The file holds no jobs.</p>
          ) : (
            <div className="table-scroll">
              <table className="import-table" role="table">
                <thead role="rowgroup">
                  <tr role="row">
                    <th scope="col" role="columnheader">
                      Job
                    </th>
                    <th scope="col" role="columnheader">
                      Import
                    </th>
                  </tr>
                </thead>
                <tbody role="rowgroup">
                  {plan.jobs.map((j) => (
                    <tr key={j.index} role="row">
                      <td className="import-name" role="cell">
                        {visibleName(j.name)}
                      </td>
                      <td role="cell">
                        <Chip tone={jobTone(j)} className="import-chip">
                          {jobStatusText(j)}
                        </Chip>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <ul className="import-summary">
            {summary.lines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>

          <div aria-live="assertive" className="live">
            {applyError !== null && <p className="alert alert-error">{applyError}</p>}
          </div>

          {confirming ? (
            <div className="confirm-panel" role="group" aria-label="Confirm the import">
              <p>
                {summary.applyLabel}? {IMPORTED_JOBS_NOTE} No remote is created or changed.
              </p>
              <div className="actions">
                <button ref={confirmRef} type="button" className="button button-primary" disabled={applying} onClick={() => void apply()}>
                  {applying ? "Importing…" : summary.applyLabel}
                </button>
                <button
                  type="button"
                  className="button"
                  disabled={applying}
                  onClick={() => {
                    setConfirming(false);
                    setFocusNext("apply");
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <div className="actions">
              <button
                ref={applyButtonRef}
                type="button"
                className="button button-primary"
                disabled={!summary.canApply || planning || applying}
                onClick={() => setConfirming(true)}
              >
                {summary.applyLabel}
              </button>
              <button type="button" className="button" disabled={planning || applying} onClick={() => void recheck(chosen)}>
                {planning ? "Checking…" : "Re-check"}
              </button>
            </div>
          )}
          <p className="muted small">Re-check plans the same file again, for example after you added a remote in another tab.</p>
        </div>
      )}
    </section>
  );
}

/** What an apply created and skipped (outside the live region: only the summary line is announced). */
function ImportResultLists(props: { result: ImportResult }) {
  const { created, skipped } = props.result;
  if (created.length === 0 && skipped.length === 0) return null;
  return (
    <div className="import-result">
      {created.length > 0 && (
        <>
          <h3 className="import-table-title">Created</h3>
          <ul className="import-list">
            {created.map((c) => (
              <li key={c.id}>{visibleName(c.name)}</li>
            ))}
          </ul>
        </>
      )}
      {skipped.length > 0 && (
        <>
          <h3 className="import-table-title">Skipped</h3>
          <ul className="import-list">
            {skipped.map((j) => (
              <li key={j.index}>
                <span className="import-name">{visibleName(j.name)}</span>: {jobStatusText(j)}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
