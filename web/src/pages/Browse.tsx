/**
 * Browse (Plan 3D decision 6): look inside a job's backup or any remote, with names decrypted
 * where they are encrypted under this deployment's key; download one file (decrypted, up to
 * 1 GiB), list and download a file's previous versions, and start a restore job pre-filled from
 * what is on screen.
 *
 * - /browse picks a job's backup (newest first, job-sort.ts) or a remote; /browse/job/<id> is rooted at the job's destination
 *   folder (with versions), /browse/remote/<id> at the remote's root. The folder shown is React
 *   state mirrored in `history.state` (`{ path }`, replaced, never pushed): no path is ever in a
 *   URL, and a reload within the session returns to it.
 * - The client only sends stored paths the server listed (decision 2).
 * - Download: inspect → a ticket (POST) → `location.assign` of the GET, so the browser downloads
 *   the file itself and nothing is held in the page. The ticket is never logged or kept.
 *   A file whose inspection reports a problem is offered "Download as stored" instead.
 * - Restore…: a pre-filled restore job in the editor (restore.ts), handed over in `history.state`;
 *   the editor never saves on its own. On a bare remote one file's first bytes choose Decrypt or
 *   Plain copy (of the folder shown, of a subfolder's first page, or the file itself), and the
 *   editor's banner says so. No restore is offered on or inside a previous-versions folder.
 * - Names from storage are React text through visibleName, never HTML.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ApiFailure,
  browseAllVersions,
  browseDownload,
  browseInspect,
  browseList,
  browseVersions,
  downloadUrl,
  getJob,
  listJobs,
  listRemotes,
  type BrowseEntry,
  type BrowseScope,
  type FileVersions,
  type Inspection,
  type Job,
  type JobVersionRow,
  type PublicRemote,
  type VersionReason,
} from "../api.js";
import { Chip, messageOf, usePageTitle } from "../components/ui.js";
import {
  browseState,
  canRestoreEntry,
  crumbs,
  downloadChoice,
  downloadFailure,
  entryLabel,
  folderIsEmpty,
  folderNoteKey,
  formatVersionTime,
  hasMorePages,
  insideRoot,
  insideVersionsFolder,
  probeCandidate,
  remoteProblem,
  showsDecryptedNames,
  versionPathText,
  versionReasonText,
  versionRows,
  versionsListFailure,
  VERSIONS_HOW_TO_RESTORE,
  VERSIONS_INCOMPLETE,
  withPage,
  type FolderView,
  type RowNote,
} from "../browse.js";
import { sortJobs } from "../job-sort.js";
import { unsupportedView, visibleName } from "../listing.js";
import { formatBytes, formatCount } from "../progress.js";
import { fileRestoreBase, restoreContextOf, restoreDraft, restoreNavigationState, restoreSourceFor } from "../restore.js";
import { Link, navigate } from "../router.js";
import { browserZone, formatWhen } from "../schedule.js";

/** Starts the browser's own download of a ticket's file. The ticket goes nowhere else. */
function startDownload(ticket: string): void {
  window.location.assign(downloadUrl(ticket));
}

/** Replaces this history entry's state with the folder shown (the URL stays as it is). */
function rememberFolder(path: string): void {
  history.replaceState({ path }, "", `${location.pathname}${location.search}${location.hash}`);
}

export function Browse(props: { scope?: "job" | "remote"; id?: string }) {
  if (props.scope === undefined || props.id === undefined) return <BrowseChooser />;
  return <BrowseView key={`${props.scope}:${props.id}`} scope={props.scope} id={props.id} />;
}

/* ------------------------------------------------------------------ the chooser */

function BrowseChooser() {
  const [data, setData] = useState<{ jobs: Job[]; remotes: PublicRemote[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    Promise.all([listJobs(), listRemotes()]).then(
      ([jobs, remotes]) => live && setData({ jobs, remotes }),
      (err: unknown) => live && setError(messageOf(err)),
    );
    return () => {
      live = false;
    };
  }, []);

  const remoteName = (id: string) => data?.remotes.find((r) => r.id === id)?.name ?? "Unknown remote";

  return (
    <section className="page">
      <div className="page-head">
        <h1 tabIndex={-1}>Browse</h1>
        <p className="lede">Look inside a job's backup or a remote, with names decrypted where they can be. Nothing here changes your storage.</p>
      </div>
      <div aria-live="polite" className="live">
        {error !== null && <p className="alert alert-error">{error}</p>}
      </div>
      {data === null && error === null && <p className="muted">Loading…</p>}
      {data !== null && (
        <div className="browse-chooser">
          <section aria-labelledby="browse-jobs" className="editor-card">
            <h2 id="browse-jobs" className="editor-card-title">
              A job's backup
            </h2>
            {data.jobs.length === 0 ? (
              <p className="muted small">No jobs yet.</p>
            ) : (
              <ul className="browse-choice-list">
                {sortJobs(data.jobs).map((j) => (
                  <li key={j.id}>
                    <Link to={`/browse/job/${encodeURIComponent(j.id)}`} className="browse-choice">
                      {j.name}
                    </Link>
                    <span className="muted small">
                      {remoteName(j.dstRemoteId)} · {j.dstPath === "" ? "/" : visibleName(j.dstPath)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section aria-labelledby="browse-remotes" className="editor-card">
            <h2 id="browse-remotes" className="editor-card-title">
              A remote
            </h2>
            {data.remotes.length === 0 ? (
              <p className="muted small">
                No remotes yet. <Link to="/remotes">Add one</Link>.
              </p>
            ) : (
              <ul className="browse-choice-list">
                {data.remotes.map((r) => (
                  <li key={r.id}>
                    <Link to={`/browse/remote/${encodeURIComponent(r.id)}`} className="browse-choice">
                      {r.name}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ one scope */

type Context =
  | { state: "loading" }
  | { state: "not_found" }
  | { state: "error"; message: string }
  | { state: "ok"; remotes: PublicRemote[]; job: Job | null; remote: PublicRemote | undefined; root: string };

/** A failure to show instead of the table: a fixed remote line (with a link to Remotes) or a message. */
type Failure = { problem: string } | { message: string };

function failureOf(err: unknown): Failure {
  if (err instanceof ApiFailure) {
    const problem = remoteProblem(err.code);
    if (problem !== null) return { problem };
  }
  return { message: messageOf(err) };
}

function ProblemLine({ failure }: { failure: Failure }) {
  if ("problem" in failure) {
    return (
      <p className="alert alert-warn">
        {failure.problem} <Link to="/remotes">Open Remotes</Link>
      </p>
    );
  }
  return <p className="alert alert-error">{failure.message}</p>;
}

/** What a restore probes to choose Decrypt or Plain copy (bare remote only): one file, and whether names were decrypted. */
type Locate = () => Promise<{ probe: string | null; names: boolean }>;

/** When the focus was lost (its element went away), where it should go instead. */
const focusWasLost = (within: HTMLElement | null) => {
  const active = document.activeElement;
  return active === null || active === document.body || (within?.contains(active) ?? false);
};

function BrowseView({ scope, id }: { scope: "job" | "remote"; id: string }) {
  const zone = useMemo(browserZone, []);
  const apiScope: BrowseScope = useMemo(() => (scope === "job" ? { jobId: id } : { remoteId: id }), [scope, id]);
  const [ctx, setCtx] = useState<Context>({ state: "loading" });
  const [folder, setFolder] = useState<FolderView | null>(null);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [notes, setNotes] = useState<ReadonlyMap<string, RowNote>>(new Map());
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [announcement, setAnnouncement] = useState("");
  const [versionsOf, setVersionsOf] = useState<{ entry: BrowseEntry; seq: number } | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const seq = useRef(0);
  /** False once this view is gone: a late answer then changes nothing (not even history.state). */
  const live = useRef(true);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const [navigated, setNavigated] = useState(0);
  /**
   * A row whose button went away: its Download button replaced by the 1 GiB sentence (focus goes to
   * its Restore… button, or to its message where none is offered, as in a versions folder), or its
   * "Download as stored" button replaced by the result (focus goes to the message).
   */
  const [focusRow, setFocusRow] = useState<{ path: string; to: "restore" | "note" } | null>(null);
  /** "Load more" went away with the last page: focus goes to the folder heading. */
  const [moreDone, setMoreDone] = useState(0);
  const folderTitleId = useId();

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  // The job (for a job scope) and the remotes' names.
  useEffect(() => {
    let current = true;
    Promise.all([scope === "job" ? getJob(id) : Promise.resolve(null), listRemotes()]).then(
      ([job, remotes]) => {
        if (!current) return;
        const remote = remotes.find((r) => r.id === (job === null ? id : job.dstRemoteId));
        if (scope === "remote" && remote === undefined) setCtx({ state: "not_found" });
        else setCtx({ state: "ok", remotes, job, remote, root: job?.dstPath ?? "" });
      },
      (err: unknown) => {
        if (!current) return;
        if (err instanceof ApiFailure && err.status === 404) setCtx({ state: "not_found" });
        else setCtx({ state: "error", message: messageOf(err) });
      },
    );
    return () => {
      current = false;
    };
  }, [scope, id]);

  const open = useCallback(
    async (path: string, cursor?: string, fallbackTo?: string) => {
      const mine = ++seq.current;
      const isMine = () => live.current && mine === seq.current;
      setLoading(true);
      if (cursor === undefined) setFailure(null);
      try {
        const page = await browseList(apiScope, path, cursor);
        if (!isMine()) return;
        setFolder((prev) => withPage(prev, path, cursor, page));
        setNow(Date.now());
        if (cursor === undefined) {
          rememberFolder(path);
          setNotes(new Map());
          setVersionsOf(null);
          const n = page.entries.length;
          const label = page.segments.at(-1)?.name;
          setAnnouncement(
            `Showing ${path === page.root || label === undefined ? "the top folder" : visibleName(label)}: ${formatCount(n)} ${n === 1 ? "item" : "items"}${page.cursor === undefined ? "" : " so far"}.`,
          );
          setNavigated((k) => k + 1);
        } else {
          const n = page.entries.length;
          setAnnouncement(`${formatCount(n)} more ${n === 1 ? "item" : "items"} shown${page.cursor === undefined ? ", the whole folder." : "."}`);
          if (page.cursor === undefined) setMoreDone((k) => k + 1);
        }
      } catch (err) {
        if (!isMine()) return;
        // A folder remembered from earlier that is gone or refused: start at the root instead.
        const recoverable = err instanceof ApiFailure && (err.code === "not_found" || err.code === "invalid_path");
        if (fallbackTo !== undefined && fallbackTo !== path && recoverable) {
          void open(fallbackTo);
          return;
        }
        const f = failureOf(err);
        // A remote that cannot be opened shows its fixed line instead of a table; any other
        // failure keeps the folder already shown, under the error.
        if (cursor === undefined && "problem" in f) setFolder(null);
        setFailure(f);
      } finally {
        if (mine === seq.current && live.current) setLoading(false);
      }
    },
    [apiScope],
  );

  // The first folder: the one this history entry remembers when it is inside the root, else the root.
  const root = ctx.state === "ok" ? ctx.root : null;
  useEffect(() => {
    if (root === null) return;
    const remembered = browseState(history.state);
    const start = remembered !== null && insideRoot(root, remembered) ? remembered : root;
    void open(start, undefined, root);
  }, [root, open]);

  // After a folder change, focus moves to the folder heading when it was in the view (the button
  // used is gone with the old listing), never away from elsewhere on the page.
  useEffect(() => {
    if (navigated <= 1) return;
    if (focusWasLost(viewRef.current)) headingRef.current?.focus();
  }, [navigated]);

  useEffect(() => {
    if (moreDone === 0) return;
    const active = document.activeElement;
    if (active === null || active === document.body) headingRef.current?.focus();
  }, [moreDone]);

  useEffect(() => {
    if (focusRow === null) return;
    const view = viewRef.current;
    const key = CSS.escape(focusRow.path);
    const restoreButton = focusRow.to === "restore" ? view?.querySelector<HTMLElement>(`[data-restore-for="${key}"]`) : null;
    (restoreButton ?? view?.querySelector<HTMLElement>(`[data-note-for="${key}"]`))?.focus();
  }, [focusRow]);

  // A row's message appears next to its row and is announced once through the page's live region
  // (a region mounted together with its text is often not read).
  const setNote = (key: string, note: RowNote | null) => {
    if (note !== null) setAnnouncement(note.text);
    setNotes((m) => {
      const next = new Map(m);
      if (note === null) next.delete(key);
      else next.set(key, note);
      return next;
    });
  };
  const setRowBusy = (key: string, on: boolean) =>
    setBusy((s) => {
      const next = new Set(s);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });

  const download = async (entry: BrowseEntry, asStored = false) => {
    if (busy.has(entry.path)) return;
    // "Download as stored" of a file that is not encrypted although the job encrypts: its bytes are plain.
    const plainStored = asStored && notes.get(entry.path)?.notEncrypted === true;
    setRowBusy(entry.path, true);
    setNote(entry.path, null);
    try {
      let lead = plainStored ? "Downloaded as stored: not encrypted by this app." : "Downloaded as stored, still encrypted.";
      if (!asStored) {
        const inspection = await browseInspect(apiScope, entry.path);
        const choice = downloadChoice(inspection);
        if (!choice.allowed) {
          const tooLarge = !choice.offerAsStored && inspection.reason !== "is_folder";
          setNote(entry.path, {
            text: choice.text,
            tone: "warn",
            ...(choice.offerAsStored ? { asStored: true } : {}),
            ...(tooLarge ? { tooLarge } : {}),
            ...(choice.notEncrypted === true ? { notEncrypted: true } : {}),
          });
          if (tooLarge) setFocusRow({ path: entry.path, to: "restore" });
          return;
        }
        lead = choice.text;
      }
      const t = await browseDownload(apiScope, entry.path, asStored ? { asStored: true } : {});
      // This view is gone (the user left the page): no download starts behind their back.
      if (!live.current) return;
      setNote(entry.path, { text: `Download started: ${visibleName(t.name)}. ${lead}`, tone: "info" });
      if (asStored) setFocusRow({ path: entry.path, to: "note" });
      startDownload(t.ticket);
    } catch (err) {
      const note = downloadFailure(err, "file", asStored);
      setNote(entry.path, note);
      if (note.tooLarge === true) setFocusRow({ path: entry.path, to: "restore" });
      else if (asStored) setFocusRow({ path: entry.path, to: "note" });
    } finally {
      setRowBusy(entry.path, false);
    }
  };

  /**
   * Opens the editor with a restore job pre-filled from what is shown (or says why it cannot).
   * Without a job, `locate` finds one file to read (and whether names were decrypted); a failure
   * to look leaves the choice "unknown", which the editor's banner says.
   */
  const restore = async (key: string, base: { remoteId: string; folder: string; fileStoredName?: string }, names: boolean, locate: Locate) => {
    if (busy.has(key) || ctx.state !== "ok") return;
    setRowBusy(key, true);
    setNote(key, null);
    try {
      let probe: Inspection | null = null;
      let namesEncrypted = names;
      if (ctx.job === null) {
        try {
          const found = await locate();
          namesEncrypted = names || found.names;
          if (found.probe !== null) probe = await browseInspect(apiScope, found.probe);
        } catch {
          probe = null; // nothing could be looked at: the banner says so
        }
      }
      const src = restoreSourceFor({ ...base, namesEncrypted }, ctx.job, probe);
      const draft = restoreDraft(src, new Date(), zone);
      if ("blocked" in draft) {
        setNote(key, { text: draft.blocked, tone: "warn" });
        return;
      }
      if (!live.current) return;
      navigate("/jobs/new", { state: restoreNavigationState({ draft, context: restoreContextOf(src) }) });
    } catch (err) {
      const f = failureOf(err);
      setNote(key, "problem" in f ? { text: f.problem, tone: "warn", remotesLink: true } : { text: f.message, tone: "error" });
    } finally {
      setRowBusy(key, false);
    }
  };

  const title = scope === "job" ? "Browse backup" : "Browse";
  usePageTitle(ctx.state === "ok" ? (ctx.job?.name ?? ctx.remote?.name ?? null) : null);
  const head = (
    <div className="page-head">
      <Link to="/browse" className="back-link">
        ← Browse
      </Link>
      <h1 tabIndex={-1}>{title}</h1>
      {ctx.state === "ok" && (
        <p className="lede">
          {ctx.job !== null ? (
            <>
              Backup of <strong>{ctx.job.name}</strong> on {ctx.remote?.name ?? "an unknown remote"}{" "}
              <span className="job-path">{ctx.root === "" ? "/" : visibleName(ctx.root)}</span>
            </>
          ) : (
            <>
              Remote <strong>{ctx.remote?.name}</strong>
            </>
          )}
        </p>
      )}
    </div>
  );

  if (ctx.state !== "ok") {
    return (
      <section className="page">
        {head}
        {ctx.state === "loading" && <p className="muted">Loading…</p>}
        {ctx.state === "not_found" && (
          <div className="empty">
            {scope === "job" ? "This job does not exist (it may have been deleted)." : "This remote does not exist (it may have been deleted)."}{" "}
            <Link to="/browse">Back to Browse</Link>.
          </div>
        )}
        {ctx.state === "error" && (
          <p className="alert alert-error" role="alert">
            {ctx.message}
          </p>
        )}
      </section>
    );
  }

  const remoteId = ctx.job?.dstRemoteId ?? id;
  const decryptedView = folder !== null && showsDecryptedNames(folder.entries, folder.segments);
  const trail = folder === null ? [] : crumbs(folder.root, folder.segments);
  const current = folder?.path ?? ctx.root;
  const currentKey = folderNoteKey(current);
  const currentNote = notes.get(currentKey);
  const inVersions = folder !== null && insideVersionsFolder(folder.segments);
  const restoreCurrent = () => {
    const entries = folder?.entries ?? [];
    void restore(currentKey, { remoteId, folder: current }, decryptedView, async () => ({
      probe: probeCandidate(entries)?.path ?? null,
      names: false,
    }));
  };
  const restoreEntry = (e: BrowseEntry) => {
    if (folder === null) return;
    if (e.isDir) {
      // A subfolder: one page of it is listed to find a file to read (bare remote only).
      void restore(e.path, { remoteId, folder: e.path }, e.nameDecrypted, async () => {
        const page = await browseList(apiScope, e.path);
        return { probe: probeCandidate(page.entries)?.path ?? null, names: showsDecryptedNames(page.entries, []) };
      });
      return;
    }
    // A long name's stored name is its whole group: the source folder is the folder above it.
    void restore(e.path, { remoteId, ...fileRestoreBase(e, folder.path) }, e.nameDecrypted || decryptedView, async () => ({
      probe: e.exported || e.size === 0 ? null : e.path,
      names: false,
    }));
  };

  return (
    <section className="page">
      {head}

      <div ref={viewRef} className="browse">
        <div className="browse-bar">
          <nav aria-label="Folder path" className="crumbs">
            <ol>
              {trail.map((c, i) => (
                <li key={c.path}>
                  {i > 0 && (
                    <span aria-hidden="true" className="crumb-sep">
                      /
                    </span>
                  )}
                  <button type="button" className="crumb" onClick={() => void open(c.path)} aria-current={c.path === current ? "location" : undefined}>
                    {c.label}
                  </button>
                </li>
              ))}
            </ol>
          </nav>
          <div className="actions">
            {!inVersions && (
              <button type="button" className="button button-tall" disabled={folder === null || busy.has(currentKey)} onClick={restoreCurrent}>
                Restore this folder…
              </button>
            )}
            {ctx.job !== null && (
              <button type="button" className="button button-tall" aria-expanded={showAll} onClick={() => setShowAll((s) => !s)}>
                All previous versions
              </button>
            )}
          </div>
        </div>

        <h2 ref={headingRef} id={folderTitleId} tabIndex={-1} className="browse-folder-title">
          {trail.at(-1)?.label ?? "…"}
        </h2>
        <p className="muted small">
          {folder === null
            ? ""
            : decryptedView
              ? "This view shows decrypted names: a name marked “decrypted” is stored encrypted with this deployment's key."
              : "Names are shown as they are stored (none here is encrypted with this deployment's key)."}
        </p>
        {inVersions && (
          <p className="muted small">
            This is a previous-versions folder: download a version from here, or restore versions with the offline tool (storagerelay versions
            restore). No restore job is offered here.
          </p>
        )}

        <p aria-live="polite" className="visually-hidden">
          {announcement}
        </p>
        <div aria-live="polite" className="live">
          {failure !== null && <ProblemLine failure={failure} />}
          {failure !== null && folder === null && !("problem" in failure) && !loading && (
            <button type="button" className="button button-small" onClick={() => void open(current, undefined, ctx.root)}>
              Try again
            </button>
          )}
          {currentNote !== undefined && <RowMessage note={currentNote} />}
          {loading && <p className="muted small">Loading…</p>}
        </div>

        {folder !== null && (
          <FolderTable
            folder={folder}
            now={now}
            zone={zone}
            busy={busy}
            notes={notes}
            labelledBy={folderTitleId}
            versionsOffered={ctx.job !== null && !inVersions}
            remote={ctx.remote}
            restorable={(e) => canRestoreEntry(e, folder.segments)}
            onOpen={(path) => void open(path)}
            onDownload={(e, asStored) => void download(e, asStored)}
            onVersions={(e) => setVersionsOf((v) => ({ entry: e, seq: (v?.seq ?? 0) + 1 }))}
            onRestore={restoreEntry}
          />
        )}
        {folder !== null && hasMorePages(folder) && (
          <button type="button" className="button button-small browse-more" disabled={loading} onClick={() => void open(folder.path, folder.cursor)}>
            Load more
          </button>
        )}

        {ctx.job !== null && versionsOf !== null && (
          <VersionsPanel
            key={`${versionsOf.entry.path}:${versionsOf.seq}`}
            jobId={ctx.job.id}
            entry={versionsOf.entry}
            zone={zone}
            onClose={() => {
              // The panel's buttons go with it: focus returns to the Versions… button that opened it.
              const opener = viewRef.current?.querySelector<HTMLElement>(`[data-versions-for="${CSS.escape(versionsOf.entry.path)}"]`);
              (opener ?? headingRef.current)?.focus();
              setVersionsOf(null);
            }}
          />
        )}
        {ctx.job !== null && showAll && <AllVersionsPanel jobId={ctx.job.id} zone={zone} />}
      </div>
    </section>
  );
}

/** A row's message; with `focusId`, focus can be moved to it (`data-note-for`) when the row's button went away. */
function RowMessage({ note, focusId, children }: { note: RowNote; focusId?: string; children?: ReactNode }) {
  const cls = note.tone === "error" ? "browse-note browse-note-error" : note.tone === "warn" ? "browse-note browse-note-warn" : "browse-note";
  return (
    <p className={cls} tabIndex={focusId === undefined ? undefined : -1} data-note-for={focusId}>
      {note.text}
      {note.remotesLink === true && (
        <>
          {" "}
          <Link to="/remotes">Open Remotes</Link>
        </>
      )}
      {children}
    </p>
  );
}

/** A versions list that could not be loaded: a remote problem in warn tone with the Remotes link, else the message. */
function ListError({ note }: { note: RowNote }) {
  return (
    <p className={note.tone === "error" ? "alert alert-error" : "alert alert-warn"}>
      {note.text}
      {note.remotesLink === true && (
        <>
          {" "}
          <Link to="/remotes">Open Remotes</Link>
        </>
      )}
    </p>
  );
}

interface TableProps {
  folder: FolderView;
  now: number;
  zone: string;
  busy: ReadonlySet<string>;
  notes: ReadonlyMap<string, RowNote>;
  labelledBy: string;
  /** "Versions…" per file: in a job's backup, never inside a previous-versions folder. */
  versionsOffered: boolean;
  /** The remote listed, when known: whether a name's reason suggests "Encode special names". */
  remote: PublicRemote | undefined;
  restorable: (entry: BrowseEntry) => boolean;
  onOpen: (path: string) => void;
  onDownload: (entry: BrowseEntry, asStored: boolean) => void;
  onVersions: (entry: BrowseEntry) => void;
  onRestore: (entry: BrowseEntry) => void;
}

function FolderTable(p: TableProps) {
  const { folder } = p;
  if (folderIsEmpty(folder)) {
    return <p className="empty">This folder is empty.</p>;
  }
  return (
    <>
      {folder.entries.length > 0 && (
        <div className="table-scroll">
          <table className="browse-table" role="table" aria-labelledby={p.labelledBy}>
            <thead role="rowgroup">
              <tr role="row">
                <th scope="col" role="columnheader">
                  Name
                </th>
                <th scope="col" role="columnheader">
                  Stored size
                </th>
                <th scope="col" role="columnheader">
                  Modified
                </th>
                <th scope="col" role="columnheader">
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody role="rowgroup">
              {folder.entries.map((e) => (
                <EntryRow key={`${e.isDir ? "d" : "f"}:${e.path}`} entry={e} {...p} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {folder.unsupported.length > 0 && (
        <div className="browse-unsupported">
          <h3 className="browse-unsupported-title">Listed, but not usable here</h3>
          <ul className="picker-list">
            {folder.unsupported.map((u) => {
              const view = unsupportedView(folder.path, u, p.remote);
              return (
                <li key={`u:${u.path}:${u.isDir}`} className="picker-unsupported">
                  <p className="browse-unsupported-name">
                    <span className="picker-name">{visibleName(view.name)}</span>
                    {u.isDir && <span className="muted small"> (folder)</span>}
                  </p>
                  <p className="hint">{view.reason}</p>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </>
  );
}

function EntryRow(props: TableProps & { entry: BrowseEntry }) {
  const { entry: e, now, zone, busy, notes } = props;
  const label = entryLabel(e);
  const working = busy.has(e.path);
  const note = notes.get(e.path);
  const name = (
    <>
      <span className="browse-name">{label.name}</span>
      {label.marks.map((m) => (
        <Chip key={m} tone={m === "decrypted" ? "ok" : m === "previous versions" ? "neutral" : "info"} className="browse-mark">
          {m}
        </Chip>
      ))}
    </>
  );
  return (
    <tr role="row">
      <td role="cell" className="browse-name-cell">
        {e.isDir ? (
          <button type="button" className="browse-open" onClick={() => props.onOpen(e.path)}>
            <FolderIcon />
            {name}
          </button>
        ) : (
          <span className="browse-file">{name}</span>
        )}
        {note !== undefined && (
          <RowMessage note={note} focusId={e.path}>
            {note.asStored === true && (
              <>
                {" "}
                <button type="button" className="link-button" disabled={working} onClick={() => props.onDownload(e, true)}>
                  Download as stored<span className="visually-hidden"> {label.name}</span>
                </button>
              </>
            )}
          </RowMessage>
        )}
      </td>
      <td role="cell" className="browse-size">
        {label.size}
      </td>
      <td role="cell" className="browse-size">
        {e.mtime === null ? "—" : formatWhen(e.mtime, now, zone)}
      </td>
      <td role="cell">
        <div className="browse-actions">
          {!e.isDir && note?.tooLarge !== true && (
            <button type="button" className="button button-small" disabled={working} onClick={() => props.onDownload(e, false)}>
              {working ? "Working…" : "Download"}
              <span className="visually-hidden"> {label.name}</span>
            </button>
          )}
          {!e.isDir && props.versionsOffered && (
            <button type="button" className="button button-small" data-versions-for={e.path} onClick={() => props.onVersions(e)}>
              Versions…<span className="visually-hidden"> of {label.name}</span>
            </button>
          )}
          {props.restorable(e) && (
            <button type="button" className="button button-small" data-restore-for={e.path} disabled={working} onClick={() => props.onRestore(e)}>
              {e.isDir ? "Restore this folder…" : "Restore…"}
              <span className="visually-hidden"> {label.name}</span>
            </button>
          )}
        </div>
      </td>
    </tr>
  );
}

/* ------------------------------------------------------------------ versions */

function VersionsPanel({ jobId, entry, zone, onClose }: { jobId: string; entry: BrowseEntry; zone: string; onClose: () => void }) {
  const [data, setData] = useState<FileVersions | null>(null);
  const [error, setError] = useState<RowNote | null>(null);
  const [notes, setNotes] = useState<ReadonlyMap<string, RowNote>>(new Map());
  const [busy, setBusy] = useState<string | null>(null);
  /** The last row message, announced once (the row's own text is not a live region). */
  const [said, setSaid] = useState("");
  /** A row whose button went away (the 1 GiB sentence, or the result of "Download as stored"): focus goes to its message. */
  const [focusNote, setFocusNote] = useState<{ key: string } | null>(null);
  /** False once the panel is gone: a late ticket then starts no download. */
  const live = useRef(true);
  const panelRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const titleId = useId();

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  useEffect(() => {
    titleRef.current?.focus();
    let current = true;
    browseVersions(jobId, entry.path).then(
      (v) => current && setData(v),
      (err: unknown) => {
        if (!current) return;
        setError(versionsListFailure(err, "file"));
      },
    );
    return () => {
      current = false;
    };
  }, [jobId, entry.path]);

  useEffect(() => {
    if (focusNote === null) return;
    panelRef.current?.querySelector<HTMLElement>(`[data-note-for="${CSS.escape(focusNote.key)}"]`)?.focus();
  }, [focusNote]);

  const download = async (key: string, at: number, asStored: boolean) => {
    if (busy !== null) return;
    setBusy(key);
    setNotes((m) => new Map([...m].filter(([k]) => k !== key)));
    try {
      const t = await browseDownload({ jobId }, entry.path, asStored ? { versionAt: at, asStored: true } : { versionAt: at });
      if (!live.current) return;
      const text = `Download started: ${visibleName(t.name)}.`;
      setNotes((m) => new Map(m).set(key, { text, tone: "info" }));
      setSaid(text);
      if (asStored) setFocusNote({ key });
      startDownload(t.ticket);
    } catch (err) {
      const note = downloadFailure(err, "version", asStored);
      setNotes((m) => new Map(m).set(key, note));
      setSaid(note.text);
      if (asStored || note.tooLarge === true) setFocusNote({ key });
    } finally {
      setBusy(null);
    }
  };

  const rows = data === null ? [] : versionRows(data.versions, zone);
  const name = visibleName(entry.name);

  return (
    <section ref={panelRef} className="browse-panel" aria-labelledby={titleId}>
      <div className="browse-panel-head">
        <h3 id={titleId} ref={titleRef} tabIndex={-1} className="browse-panel-title">
          Previous versions of <span className="browse-name">{name}</span>
        </h3>
        <button type="button" className="button button-small" onClick={onClose}>
          Close<span className="visually-hidden"> previous versions</span>
        </button>
      </div>
      <p className="muted small">{VERSIONS_HOW_TO_RESTORE}</p>
      <p aria-live="polite" className="visually-hidden">
        {said}
      </p>
      <div aria-live="polite" className="live">
        {error !== null && <ListError note={error} />}
        {data === null && error === null && <p className="muted small">Loading…</p>}
        {data?.incomplete === true && <p className="alert alert-warn">{VERSIONS_INCOMPLETE}</p>}
      </div>
      {data !== null && rows.length === 0 && <p className="muted small">No previous versions of this file are kept.</p>}
      {rows.length > 0 && (
        <div className="table-scroll">
          <table className="browse-table" role="table" aria-labelledby={titleId}>
            <thead role="rowgroup">
              <tr role="row">
                <th scope="col" role="columnheader">
                  Kept at
                </th>
                <th scope="col" role="columnheader">
                  Stored size
                </th>
                <th scope="col" role="columnheader">
                  State
                </th>
                <th scope="col" role="columnheader">
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody role="rowgroup">
              {rows.map((r) => {
                // The row key carries the row's index: two rows may share a time.
                const note = notes.get(r.key);
                return (
                  <tr key={r.key} role="row">
                    <td role="cell">
                      {r.time}
                      {r.reason !== "" && <span className="muted small browse-reason">{r.reason}</span>}
                      {note !== undefined && (
                        <RowMessage note={note} focusId={r.key}>
                          {note.asStored === true && (
                            <>
                              {" "}
                              <button type="button" className="link-button" disabled={busy !== null} onClick={() => void download(r.key, r.at, true)}>
                                Download as stored<span className="visually-hidden"> the version of {r.time}</span>
                              </button>
                            </>
                          )}
                        </RowMessage>
                      )}
                    </td>
                    <td role="cell" className="browse-size">
                      {r.size}
                    </td>
                    <td role="cell">{r.state}</td>
                    <td role="cell">
                      {r.download && note?.tooLarge !== true && (
                        <button type="button" className="button button-small" disabled={busy !== null} onClick={() => void download(r.key, r.at, false)}>
                          {busy === r.key ? "Working…" : "Download"}
                          <span className="visually-hidden"> the version of {r.time}</span>
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

type AllFilter = "all" | VersionReason;

function AllVersionsPanel({ jobId, zone }: { jobId: string; zone: string }) {
  const [filter, setFilter] = useState<AllFilter>("all");
  const [rows, setRows] = useState<JobVersionRow[]>([]);
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<RowNote | null>(null);
  const [notes, setNotes] = useState<ReadonlyMap<string, RowNote>>(new Map());
  const [busy, setBusy] = useState<string | null>(null);
  const [said, setSaid] = useState("");
  /** "Load more" went away with the last page: focus goes to the panel title. */
  const [moreDone, setMoreDone] = useState(0);
  /** A row whose button went away (the 1 GiB sentence, or the result of "Download as stored"): focus goes to its message. */
  const [focusNote, setFocusNote] = useState<{ index: number } | null>(null);
  const seq = useRef(0);
  const live = useRef(true);
  const panelRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const filterId = useId();

  // Opened by its toggle: focus starts on the panel title.
  useEffect(() => {
    live.current = true;
    titleRef.current?.focus();
    return () => {
      live.current = false;
    };
  }, []);

  useEffect(() => {
    if (moreDone === 0) return;
    const active = document.activeElement;
    if (active === null || active === document.body) titleRef.current?.focus();
  }, [moreDone]);

  useEffect(() => {
    if (focusNote === null) return;
    panelRef.current?.querySelector<HTMLElement>(`[data-note-for="v${focusNote.index}"]`)?.focus();
  }, [focusNote]);

  const load = useCallback(
    async (more: string | undefined) => {
      const mine = ++seq.current;
      const isMine = () => live.current && mine === seq.current;
      setLoading(true);
      setError(null);
      try {
        const page = await browseAllVersions(jobId, {
          ...(more === undefined ? {} : { cursor: more }),
          ...(filter === "all" ? {} : { reason: filter }),
        });
        if (!isMine()) return;
        setRows((prev) => (more === undefined ? page.versions : [...prev, ...page.versions]));
        setCursor(page.cursor);
        setLoaded(true);
        if (more !== undefined && page.cursor === undefined) setMoreDone((k) => k + 1);
      } catch (err) {
        if (!isMine()) return;
        setError(versionsListFailure(err, "job"));
      } finally {
        if (mine === seq.current && live.current) setLoading(false);
      }
    },
    [jobId, filter],
  );

  useEffect(() => {
    setRows([]);
    setCursor(undefined);
    setLoaded(false);
    setNotes(new Map());
    void load(undefined);
  }, [load]);

  // The index is part of the key: two rows may name one file and one time.
  const keyOf = (r: JobVersionRow, i: number) => `${i}\u0000${r.path}\u0000${r.at}`;

  const download = async (key: string, index: number, r: JobVersionRow, asStored: boolean) => {
    if (busy !== null) return;
    setBusy(key);
    setNotes((m) => new Map([...m].filter(([k]) => k !== key)));
    try {
      const t = await browseDownload({ jobId }, r.path, asStored ? { versionAt: r.at, asStored: true } : { versionAt: r.at });
      if (!live.current) return;
      const text = `Download started: ${visibleName(t.name)}.`;
      setNotes((m) => new Map(m).set(key, { text, tone: "info" }));
      setSaid(text);
      if (asStored) setFocusNote({ index });
      startDownload(t.ticket);
    } catch (err) {
      const note = downloadFailure(err, "jobVersion", asStored);
      setNotes((m) => new Map(m).set(key, note));
      setSaid(note.text);
      if (asStored || note.tooLarge === true) setFocusNote({ index });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section ref={panelRef} className="browse-panel" aria-labelledby={titleId}>
      <div className="browse-panel-head">
        <h3 id={titleId} ref={titleRef} tabIndex={-1} className="browse-panel-title">
          All previous versions of this job
        </h3>
        <div className="inline-field">
          <label htmlFor={filterId}>Show</label>
          <select id={filterId} value={filter} onChange={(e) => setFilter(e.target.value as AllFilter)}>
            <option value="all">All versions</option>
            <option value="deleted">Deleted files</option>
            <option value="replaced">Replaced files</option>
          </select>
        </div>
      </div>
      <p className="muted small">
        Newest first. “Deleted files” are versions of files that are gone from the source. {VERSIONS_HOW_TO_RESTORE}
      </p>
      <p aria-live="polite" className="visually-hidden">
        {said}
      </p>
      <div aria-live="polite" className="live">
        {error !== null && <ListError note={error} />}
        {loading && <p className="muted small">Loading…</p>}
        {loaded && !loading && rows.length === 0 && error === null && <p className="muted small">No previous versions recorded.</p>}
      </div>
      {rows.length > 0 && (
        <div className="table-scroll">
          <table className="browse-table" role="table" aria-labelledby={titleId}>
            <thead role="rowgroup">
              <tr role="row">
                <th scope="col" role="columnheader">
                  File
                </th>
                <th scope="col" role="columnheader">
                  Kept at
                </th>
                <th scope="col" role="columnheader">
                  Stored size
                </th>
                <th scope="col" role="columnheader">
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody role="rowgroup">
              {rows.map((r, i) => {
                const key = keyOf(r, i);
                const note = notes.get(key);
                const shown = versionPathText(r.segments);
                return (
                  <tr key={key} role="row">
                    <td role="cell">
                      <span className="browse-name">{shown}</span>
                      <span className="muted small browse-reason">{versionReasonText(r.reason)}</span>
                      {note !== undefined && (
                        <RowMessage note={note} focusId={`v${i}`}>
                          {note.asStored === true && (
                            <>
                              {" "}
                              <button type="button" className="link-button" disabled={busy !== null} onClick={() => void download(key, i, r, true)}>
                                Download as stored<span className="visually-hidden"> {shown}</span>
                              </button>
                            </>
                          )}
                        </RowMessage>
                      )}
                    </td>
                    <td role="cell">{formatVersionTime(r.at, zone)}</td>
                    <td role="cell" className="browse-size">
                      {formatBytes(r.size)}
                    </td>
                    <td role="cell">
                      {note?.tooLarge !== true && (
                        <button type="button" className="button button-small" disabled={busy !== null} onClick={() => void download(key, i, r, false)}>
                          {busy === key ? "Working…" : "Download"}
                          <span className="visually-hidden"> {shown}</span>
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {cursor !== undefined && (
        <button type="button" className="button button-small browse-more" disabled={loading} onClick={() => void load(cursor)}>
          Load more
        </button>
      )}
    </section>
  );
}

function FolderIcon() {
  return (
    <svg
      className="picker-icon"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z" />
    </svg>
  );
}
