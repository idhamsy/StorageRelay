/**
 * Browses a remote's folders through `listRemoteDir` (`POST /api/remotes/:id/list`, the folder in
 * the body) and picks one. Inline (not a modal): a labelled group under the folder input, with
 * the path as breadcrumb buttons, one button per sub-folder, "Use this folder" and "Cancel". Esc
 * closes it; focus starts on its heading and the caller returns it to the Browse button.
 *
 * Names the remote cannot represent (`unsupported`) are listed as disabled entries with the
 * reason, so a folder never looks emptier than it is.
 *
 * Names are shown as the remote's codec displays them (a Google Drive 2023／24 as 2023/24): the
 * entries' `name`, and the breadcrumb, heading and "Use …" button from the answer's `segments`
 * (the heading joins them with " › " when a name holds "/", `labelsText`). Every path opened or
 * chosen stays the standard path.
 *
 * While a folder opens (an SFTP folder can take seconds), the choose button says so ("Loading
 * “NAME”…", disabled) and the list carries `aria-busy`, so the picker never looks stuck and never
 * offers the folder it is leaving (`chooseButton`, listing.ts; plan 2026-11-29-pcloud-api, 10.13).
 * More pages of the folder on screen keep it choosable.
 */
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { listRemoteDir, type ListedEntry, type UnsupportedEntry } from "../api.js";
import { chooseButton, labelsOf, labelsText, parentOf, pickerDir, unsupportedView, visibleName, type ListedRemote, type PickerFolder } from "../listing.js";
import { formatCount } from "../progress.js";
import { messageOf } from "./ui.js";

interface Props {
  remoteId: string;
  remoteName: string;
  /** The remote's type and public config: whether a name's reason suggests "Encode special names" (unsupportedView). */
  remote?: ListedRemote;
  /** Where to start; falls back to the root if it cannot be listed. */
  initialPath: string;
  onChoose: (path: string) => void;
  onClose: () => void;
}

interface Listing {
  dir: string;
  /** The display name of each segment of `dir` (`labelsOf`). */
  labels: string[];
  folders: ListedEntry[];
  files: number;
  unsupported: UnsupportedEntry[];
  cursor: string | undefined;
}

export function FolderPicker({ remoteId, remoteName, remote, initialPath, onChoose, onClose }: Props) {
  const [listing, setListing] = useState<Listing | null>(null);
  const [loading, setLoading] = useState(false);
  /** The folder the last listing was asked for (the one being opened while `loading`). */
  const [target, setTarget] = useState<PickerFolder | null>(null);
  const [error, setError] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const groupRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  /** Bumped after each folder change has rendered, so focus can move to the (retitled) heading. */
  const [navigated, setNavigated] = useState(0);
  const [announcement, setAnnouncement] = useState("");

  const open = useCallback(
    /** `name`: the display name of `dir`'s last segment, for the button while it opens (default: the segment itself). */
    async (dir: string, cursor?: string, fallbackToRoot = false, name: string = dir.slice(dir.lastIndexOf("/") + 1)) => {
      const mine = ++seq.current;
      setTarget({ dir, name });
      setLoading(true);
      setError(null);
      try {
        const page = await listRemoteDir(remoteId, dir, cursor);
        if (mine !== seq.current) return;
        const labels = labelsOf(dir, page.segments);
        setListing((prev) => {
          const base: Listing =
            cursor !== undefined && prev !== null && prev.dir === dir
              ? prev
              : { dir, labels, folders: [], files: 0, unsupported: [], cursor: undefined };
          return {
            dir,
            labels,
            folders: [...base.folders, ...page.entries.filter((e) => e.isDir)],
            files: base.files + page.entries.filter((e) => !e.isDir).length,
            unsupported: [...base.unsupported, ...(page.unsupported ?? [])],
            cursor: page.cursor,
          };
        });
        if (cursor === undefined) {
          const folders = page.entries.filter((e) => e.isDir).length;
          const more = page.cursor === undefined ? "" : " so far";
          setAnnouncement(`Showing ${dir === "" ? "the root" : labelsText(labels)}: ${folders} ${folders === 1 ? "folder" : "folders"}${more}.`);
          setNavigated((n) => n + 1);
        }
      } catch (err) {
        if (mine !== seq.current) return;
        if (fallbackToRoot && dir !== "") {
          void open("", undefined, false);
          return;
        }
        setError(messageOf(err));
      } finally {
        if (mine === seq.current) setLoading(false);
      }
    },
    [remoteId],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the picker opens or the remote changes (open changes only with remoteId), never on a path change
  useEffect(() => {
    void open(pickerDir(initialPath), undefined, true);
    headingRef.current?.focus();
    // Only when the picker opens (or the remote changes), not on every path change.
  }, [remoteId]);

  // The button the user pressed (a folder, "Up one level") is gone with the old listing, so focus
  // would fall to the page body: put it on the heading, which names the folder now shown. Only when
  // focus was in the picker (or lost), never pulled away from elsewhere on the page.
  useEffect(() => {
    if (navigated === 0) return;
    const active = document.activeElement;
    if (active === null || active === document.body || groupRef.current?.contains(active)) headingRef.current?.focus();
  }, [navigated]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      onClose();
    }
  };

  const dir = listing?.dir ?? "";
  /** The standard segments of `dir` (what a crumb opens) and their display names (what it shows). */
  const crumbs = dir === "" ? [] : dir.split("/");
  const labels = listing?.labels ?? [];
  const shownDir = labelsText(labels);
  const choose = chooseButton({ listed: listing === null ? null : { dir, name: labels.at(-1) ?? crumbs.at(-1) ?? "" }, loading, target });

  return (
    <div className="picker" role="group" aria-labelledby={titleId} onKeyDown={onKeyDown} ref={groupRef}>
      <div className="picker-head">
        <h3 id={titleId} ref={headingRef} tabIndex={-1} className="picker-title">
          Choose a folder on {remoteName}
          <span className="picker-where"> — {dir === "" ? "root" : visibleName(shownDir)}</span>
        </h3>
        <nav aria-label="Folder path" className="crumbs">
          <ol>
            <li>
              <button type="button" className="crumb" onClick={() => void open("")} aria-current={dir === "" ? "location" : undefined}>
                Root
              </button>
            </li>
            {crumbs.map((segment, i) => {
              const path = crumbs.slice(0, i + 1).join("/");
              return (
                <li key={path}>
                  <span aria-hidden="true" className="crumb-sep">
                    /
                  </span>
                  <button type="button" className="crumb" onClick={() => void open(path, undefined, false, labels[i] ?? segment)} aria-current={path === dir ? "location" : undefined}>
                    {visibleName(labels[i] ?? segment)}
                  </button>
                </li>
              );
            })}
          </ol>
        </nav>
      </div>

      <p aria-live="polite" className="visually-hidden">
        {announcement}
      </p>
      <div aria-live="polite" className="live">
        {error !== null && <p className="alert alert-error">{error}</p>}
        {loading && <p className="muted small">Loading…</p>}
      </div>

      {listing !== null && (
        <>
          <ul className="picker-list" aria-label={`Folders in ${dir === "" ? "the root" : shownDir}`} aria-busy={choose.opening}>
            {dir !== "" && (
              <li>
                <button type="button" className="picker-item" onClick={() => void open(parentOf(dir), undefined, false, labels.at(-2) ?? "")}>
                  <span aria-hidden="true">↑</span> Up one level
                </button>
              </li>
            )}
            {listing.folders.map((f) => (
              <li key={f.path}>
                <button type="button" className="picker-item" onClick={() => void open(f.path, undefined, false, f.name)}>
                  <FolderIcon />
                  <span className="picker-name">{visibleName(f.name)}</span>
                </button>
              </li>
            ))}
            {listing.unsupported.map((u, i) => {
              const view = unsupportedView(dir, u, remote);
              const reasonId = `${titleId}-unsupported-${i}`;
              return (
                <li key={`u:${u.path}:${u.isDir}`} className="picker-unsupported">
                  {/* aria-disabled, not disabled: it stays in the Tab order so its reason is heard. */}
                  <button type="button" className="picker-item" aria-disabled="true" aria-describedby={reasonId} onClick={() => {}}>
                    {u.isDir ? <FolderIcon /> : <span aria-hidden="true" className="picker-icon-gap" />}
                    <span className="picker-name">{visibleName(view.name)}</span>
                  </button>
                  <p className="hint" id={reasonId}>
                    {view.reason}
                  </p>
                </li>
              );
            })}
          </ul>
          {listing.folders.length === 0 && listing.unsupported.length === 0 && !loading && (
            <p className="muted small">No folders here.</p>
          )}
          {listing.files > 0 && (
            <p className="muted small">
              {formatCount(listing.files)} {listing.files === 1 ? "file" : "files"} here (not shown — pick a folder).
            </p>
          )}
          {listing.cursor !== undefined && (
            <button type="button" className="button button-small" disabled={loading} onClick={() => void open(dir, listing.cursor)}>
              Load more
            </button>
          )}
        </>
      )}

      <div className="actions actions-end">
        <button type="button" className="button" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="button button-primary" disabled={choose.disabled} onClick={() => onChoose(dir)}>
          {choose.label}
        </button>
      </div>
    </div>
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
