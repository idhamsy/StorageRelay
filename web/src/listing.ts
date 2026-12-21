/**
 * Folder picker helpers (pure; tested in test/web/listing.test.ts). Paths are relative to the
 * remote's root, "/"-separated, "" for the root. `chooseButton` gives the picker's choose button
 * its words and its state while a folder opens (10.13).
 */
import { OPTION_LABEL } from "../../shared/item-messages.js";
import type { UnsupportedEntry } from "./api.js";

export const parentOf = (dir: string): string => (dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "");

/** A path as the picker opens it: no empty segments ("/a//b/" is "a/b"), "" for the root. */
export const pickerDir = (path: string): string => path.split("/").filter((s) => s !== "").join("/");

/**
 * The display names of `dir`'s segments: the server's `segments` when it sent one per segment of
 * `dir`, else the path's own segments (an answer without `segments`). Empty segments are not
 * segments. For showing only.
 */
export function labelsOf(dir: string, segments: readonly string[] | undefined): string[] {
  const own = dir.split("/").filter((s) => s !== "");
  return segments !== undefined && segments.length === own.length ? [...segments] : own;
}

/**
 * A folder's display names as one text (the picker's heading, announcement and list label):
 * joined with "/", or with " › " when a name holds "/" itself (a Google Drive 2023/24), so the
 * text never reads as more folders than there are.
 */
export const labelsText = (labels: readonly string[]): string => labels.join(labels.some((l) => l.includes("/")) ? " › " : "/");

/** Explicit bidirectional embeddings, overrides and isolates (U+202A–U+202E, U+2066–U+2069). */
const BIDI_CONTROLS = /[\u202A-\u202E\u2066-\u2069]/g;

/**
 * A file or folder name from a storage server, for display only: each explicit bidi control is
 * shown as `<U+202E>` instead of reordering the text around it, so a hostile server cannot make
 * one name look like another (`invoice\u202Efdp.exe` would read "invoiceexe.pdf"). The CSS
 * (`unicode-bidi: plaintext`) keeps a name's own direction from spilling into its neighbours.
 * Never use the result as a path: actions keep the name exactly as listed.
 */
export function visibleName(name: string): string {
  return name.replace(BIDI_CONTROLS, (c) => `<U+${c.charCodeAt(0).toString(16).toUpperCase()}>`);
}

/**
 * A folder of the picker: its standard path (`dir`, "" for the root) and the display name of its
 * last segment (`name`, ignored for the root).
 */
export interface PickerFolder {
  dir: string;
  name: string;
}

/** What the picker's choose button says and whether it can be pressed (plan 2026-11-29-pcloud-api, 10.13). */
export interface ChooseButton {
  label: string;
  disabled: boolean;
  /** A folder other than the one listed is being opened: the list carries `aria-busy`. */
  opening: boolean;
}

/** "the root", or the folder's name in quotes, for the button. */
const folderWords = (f: PickerFolder): string => (f.dir === "" ? "the root" : `“${visibleName(f.name)}”`);

/**
 * The picker's choose button. `listed`: the folder on screen (null until a first listing came);
 * `loading`: a listing is under way; `target`: the folder it was asked for (the listed one again
 * while more of its pages load).
 * - Nothing listed yet: disabled, "Loading…" while it loads (after a failed first listing, today's
 *   "Use the root", still disabled).
 * - A folder listed and another being opened: disabled, "Loading “NAME”…" ("Loading the root…"),
 *   so the button never names a folder that is no longer the one being chosen.
 * - Otherwise (more pages of the listed folder loading, an error with a folder listed, nothing
 *   loading): enabled, "Use “NAME”" ("Use the root") for the folder listed.
 */
export function chooseButton({ listed, loading, target }: { listed: PickerFolder | null; loading: boolean; target: PickerFolder | null }): ChooseButton {
  if (listed === null) return { label: loading ? "Loading…" : "Use the root", disabled: true, opening: false };
  if (loading && target !== null && target.dir !== listed.dir) return { label: `Loading ${folderWords(target)}…`, disabled: true, opening: true };
  return { label: `Use ${folderWords(listed)}`, disabled: false, opening: false };
}

/** `path` relative to `dir` (the folder on screen). */
export function childName(dir: string, path: string): string {
  return dir !== "" && path.startsWith(`${dir}/`) ? path.slice(dir.length + 1) : path;
}

/** What the picker adds to a name that "Encode special names" (shared/item-messages.ts OPTION_LABEL) makes copyable. */
const ENCODE_HINT = `Turn on “${OPTION_LABEL}” for this remote to copy it`;

/** The remote a listing comes from, as far as the hint needs it (a PublicRemote fits). */
export interface ListedRemote {
  type: string;
  config: Record<string, unknown> | null;
}

/**
 * " " + ENCODE_HINT when turning the option on would make this kind of name copyable on `remote`:
 * the option is off there (a config that cannot be read: unknown, no hint) and the remote is of
 * `type` — S3 for an empty name or a key ending in "/", Google Drive for a name holding "/" or
 * that is "." or "..". Never for another type (WebDAV and SFTP have no option; OneDrive's does
 * not change what it lists), with the option already on (a name still listed then is one it
 * cannot help, such as an empty Google Drive name), or without a remote.
 */
function encodeHint(remote: ListedRemote | undefined, type: "s3" | "gdrive"): string {
  if (remote === undefined || remote.type !== type || remote.config === null) return "";
  return remote.config["encodeNames"] === true ? "" : ` ${ENCODE_HINT}`;
}

/**
 * Why an item with no downloadable file ("native") is not copied, by the listed remote's type:
 * Dropbox Paper documents and other files Dropbox cannot download (owner answer Q4: skipped);
 * a pCloud Crypto folder, whose content an app's token cannot read (pCloud plan Q6: skipped);
 * Google's documents and OneNote items (Google Drive, OneDrive, and the text without a remote);
 * for any other type a neutral text, so a type not listed here is never described as another
 * provider's.
 */
function nativeReason(type: string | undefined): string {
  switch (type) {
    case "dropbox":
      return "A Dropbox Paper document or another file Dropbox cannot download — it is not copied";
    case "pcloud":
      return "A pCloud Crypto folder — its content cannot be read by the app and is not copied";
    case "gdrive":
    case "onedrive":
    case undefined:
      return "A Google or OneNote item with no downloadable file — it can't be copied";
    default:
      return "An item with no downloadable file — it can't be copied";
  }
}

/**
 * How the picker shows a name the remote cannot represent: a label and why it can't be chosen.
 * `remote` (the listed remote) decides whether a "name" reason adds the hint to turn on
 * "Encode special names" (`encodeHint`).
 */
export function unsupportedView(dir: string, u: UnsupportedEntry, remote?: ListedRemote): { name: string; reason: string } {
  const rest = childName(dir, u.path);
  if (u.reason === "undescribed") {
    return { name: rest, reason: "The server listed it but would not describe it — often a permission problem" };
  }
  if (u.reason === "link") {
    return { name: rest, reason: "A shortcut, a link to a folder, a broken link or a special file — it is skipped" };
  }
  if (u.reason === "size") {
    return { name: rest, reason: "The server reported an invalid size for it — it can't be copied" };
  }
  if (u.reason === "duplicate") {
    return { name: rest, reason: "Two items here share this name — rename one in Google Drive" };
  }
  if (u.reason === "native") return { name: rest, reason: nativeReason(remote?.type) };
  if (u.reason === "export_too_large") {
    return { name: rest, reason: "A Google document too large for Google to export — it can't be copied" };
  }
  if (u.reason === "export_failed") {
    return { name: rest, reason: "Google could not export this document — it is tried again on the next run" };
  }
  if (u.reason === "unaddressable") {
    return { name: rest, reason: "The server sent this name in a form the app cannot address — rename it at the server with UTF-8 characters, or for S3 check that the server lists folders by the / delimiter" };
  }
  // reason "name". An S3 listing gives "" (a folder with an empty name) or a key ending in "/";
  // a cloud drive or SFTP server can list a name that is not usable as a path ("a/b", "..").
  if (rest !== "" && !rest.endsWith("/")) {
    return {
      name: rest,
      reason: `A name that can't be used in a path here (it holds “/” or is “.” or “..”) — it can't be copied.${encodeHint(remote, "gdrive")}`,
    };
  }
  if (u.isDir) {
    return {
      name: rest === "" ? "(folder with an empty name)" : rest,
      reason: `A folder with an empty name — it can't be opened or copied.${encodeHint(remote, "s3")}`,
    };
  }
  return {
    name: rest === "" ? "(this folder's own marker object)" : rest,
    reason: `An object whose name ends in “/” and holds data — it can't be copied.${encodeHint(remote, "s3")}`,
  };
}
