/**
 * The item and run messages for a name, path, type or size the app refuses (spec 2026-11-17
 * goal 7), shared by the Worker (which stores the text as a run item's `error` or the run's
 * `warning`) and the web UI. Each item message says what is wrong with this item, why (the
 * destination's or the app's limit, with the numbers), and what the user can do.
 *
 * Fixed texts: never a secret, a URL or a path. The one exception is a clash message, which names
 * the other file's name (one segment). Plain data: no runtime APIs; the two imports are
 * request-limit.ts and whole-file-limits.ts, plain data as well. The engine modules re-export these
 * under their old names, so SQL that binds a text keeps working.
 */
import { MAX_REQUEST_PART_MIB } from "./request-limit.js";
import { SFTP_WHOLE_MAX_GIB, WHOLE_STEP_BUDGET_MIN } from "./whole-file-limits.js";

/** The remote option's label, as the remote form shows it. */
export const OPTION_LABEL = "Encode special names";

const OPTION = `“${OPTION_LABEL}”`;

/**
 * A source name the engine cannot carry (an empty, . or .. segment, U+0000 or a lone surrogate)
 * that "Encode special names" would not help: the option is on already, the storage has none, or
 * the name is one it cannot carry either (an S3 key part . or .., an empty Google Drive name).
 */
export const UNSUPPORTED_NAME =
  "not copied: the name has an empty, . or .. part, or a character no path can hold — the app cannot address it. Rename it at the source";

/** The placeholder "<folder>/" for such a folder: not followed. */
export const UNSUPPORTED_FOLDER =
  "folder not scanned, nothing inside was copied: its name has an empty, . or .. part, or a character no path can hold — the app cannot address it. Rename it at the source";

/**
 * Such a name that turning on "Encode special names" for the source remote would make usable (it
 * is off there): a Google Drive name holding / or that is . or .. (the provider says so:
 * `UnsupportedName.encodable`, src/providers/types.ts).
 */
export const UNSUPPORTED_NAME_ENCODABLE = `not copied: the name holds / or is . or .. — the app cannot address it while ${OPTION} is off for the source remote. Turn on ${OPTION} for the source remote, or rename it at the source`;

/**
 * The placeholder "<folder>/" for a folder the option would make usable: an S3 folder with an
 * empty name (a key with // or a leading /) or a Google Drive folder whose name holds / or is . or ..
 */
export const UNSUPPORTED_FOLDER_ENCODABLE = `folder not scanned, nothing inside was copied: its name is empty (an S3 key with // or a leading /), holds / or is . or .. — the app cannot address it while ${OPTION} is off for the source remote. Turn on ${OPTION} for the source remote, or rename it at the source`;

/** An S3 object holding data whose key ends in "/" (option off). */
export const TRAILING_SLASH = `not copied: an S3 object that holds data and whose key ends in / — no file path can name it. Turn on ${OPTION} for the source remote, or rename the object`;

/** A file listed without a valid size. */
export const INVALID_SIZE =
  "not copied: the server listed this file without a valid size — a copy cannot be checked without it. Check the file at the storage; the next run tries again";

/** A file whose exact name another item of its folder has (cloud drives). */
export const DUPLICATE_NAME =
  "not copied: two items in this folder share this exact name — the app cannot tell which one a path means. Rename one of them at the source";

/** The placeholder "<folder>/" for a folder whose name is not unique: not scanned. */
export const DUPLICATE_FOLDER =
  "folder not scanned, nothing inside was copied: two folders, or a folder and a file, share this name — the app cannot tell which one a path means. Rename one of them at the source";

/**
 * The placeholder "<folder>/" for a pCloud Crypto folder at a source (the adapter lists it with
 * reason "native", the only folder any adapter lists so): pCloud keeps its content encrypted and
 * an app's token cannot read it (the pCloud plan's Q6). Not scanned, nothing inside copied.
 */
export const PCLOUD_CRYPTO_FOLDER =
  "folder not scanned, nothing inside was copied: it is a pCloud Crypto folder, and the app cannot read the files in it (pCloud keeps them encrypted). To copy these files, put copies of them in a folder outside the Crypto folder at pCloud";

/** An item with no downloadable form; also Dropbox's `unsupported_file` at the source. */
export const NOT_DOWNLOADABLE =
  "not copied: this item has no downloadable file (a Google Form, Site or Map, a OneNote notebook, a Dropbox Paper document) — the provider offers no export, or the app does not support its export in version 1. Nothing can be done in the app";

/** A source file the storage will not let anyone download (Dropbox's `path/restricted_content`). */
export const RESTRICTED_AT_SOURCE =
  "not copied: the source does not allow this file to be downloaded (Dropbox restricts some files, for example after a copyright claim) — the app cannot read it. Nothing can be done in the app";

/** A document the provider refuses to export. */
export const EXPORT_TOO_LARGE =
  "not copied: the provider refuses to export this document because the export is over its limit (10 MB for Google documents). Make the document smaller, or download it by hand";

/** A document whose export failed this time. */
export const EXPORT_FAILED =
  "not copied this time: the provider could not export this document. Nothing to do: the next run tries again";

/** A link to a folder, a broken link, a shortcut or a special file (an item skipped, not failed). */
export const SKIPPED_LINK =
  "skipped: a link to a folder, a broken link, a shortcut or a special file — the app copies files and does not follow links to folders. Back up the link's target itself if you need it";

/** A name the server listed but would not describe (WebDAV). */
export const UNDESCRIBED_FILE =
  "not copied: the server listed this name but would not describe it — usually the account may not read it. Fix its permissions at the server";

/** The placeholder "<folder>/" for such a folder: not scanned. */
export const UNDESCRIBED_FOLDER =
  "folder not scanned, nothing inside was copied: the server listed this name but would not describe it — usually the account may not read it. Fix its permissions at the server";

/** The placeholder "<folder>/" for a subfolder that was listed but answered NotFound. */
export const FOLDER_NOT_FOUND =
  "folder not scanned, nothing inside was copied: it was listed but could not be opened (deleted meanwhile, or the server cannot open the name). Run the job again; if it stays, check the folder at the server";

/** A name that is, or folds to, `.ecs-versions` at the top of the job's destination folder. */
export const RESERVED_NAME =
  "not copied: the name .ecs-versions (in any spelling a server may fold to it) is reserved — the app keeps previous versions in a folder of that name. Rename it at the source";

/** The placeholder "<folder>/" for a folder past the scan's depth limit. */
export const TOO_DEEP_FOLDER =
  "folder not scanned, nothing inside was copied: it lies more than 64 folders below the job's source folder — the app stops there to stay safe from link loops. Add a job whose source folder is a folder inside this tree";

/**
 * The run's error when the scan finds the source folder holding itself through a link (a server
 * that follows a symbolic link to a folder above it): the scan could never end. Not an item.
 */
export const LINK_LOOP =
  "the scan stopped: a folder inside the source folder contains itself through a link (a link loop on the server), so the scan could never finish. Remove or change the link on the server, or pick a source folder that does not hold it";

/**
 * A name the server sent in a form the app cannot address: a WebDAV href that does not decode, or
 * a name holding "/" from an S3 server that ignores the listing's delimiter.
 */
export const UNADDRESSABLE_NAME =
  "not copied: the server sent this name in a form the app cannot address (not valid UTF-8, a . or .. part, an encoded /, or a / inside the name from an S3 server that ignores the folder delimiter). Rename it at the server with UTF-8 characters, or for S3 check that the server lists folders by the / delimiter";

/** The placeholder "<folder>/" for such a folder: not scanned. */
export const UNADDRESSABLE_FOLDER =
  "folder not scanned, nothing inside was copied: the server sent its name in a form the app cannot address (not valid UTF-8, a . or .. part, an encoded /, or a / inside the name from an S3 server that ignores the folder delimiter). Rename it at the server with UTF-8 characters, or for S3 check that the server lists folders by the / delimiter";

/**
 * The run's error when a pCloud folder's listing is over the adapter's cap (its code
 * `folder_too_large`; PCLOUD_MAX_LISTING_BYTES, 8 MiB, src/providers/pcloud.ts; the pCloud plan of
 * 2026-11-29, 10.16, OQ-12). Only the scan of a pCloud source ends the run on it (the plan's view
 * of a destination folder takes an unlistable folder file by file instead), and the scan comes
 * before anything is copied or deleted. Not an item.
 */
export const PCLOUD_FOLDER_TOO_LARGE =
  "the run stopped: a pCloud folder in this job holds more items directly inside it than the app can list (about 60,000; fewer when names are long or use non-Latin letters). Nothing was copied or deleted. Move some of its items into subfolders at pCloud, or choose a job folder that does not contain it";

/** The run's warning for n empty folders. */
export const emptyFoldersWarning = (n: number | string): string =>
  `${n} empty folders were not recreated (the app copies files only)`;

/** The run's warning for n files with the app's temporary upload name. */
export const tempFilesWarning = (n: number | string): string =>
  `skipped ${n} files with the app's temporary upload name (.ecs-tmp-…)`;

/**
 * A name holding "\" bound for a destination that cannot hold it as a character: WebDAV or SFTP
 * (may take it for a folder separator), Dropbox (refuses it in every name, per its help page on
 * file names; not measured at Gate A, where the app refused the name first), or OneDrive with
 * "Encode special names" off (refuses it). One fixed text for all four (Gate A of the Dropbox
 * plan): the reasons name each storage, the advice that fits every one comes first, and the
 * option is offered for a OneDrive remote only.
 */
export const BACKSLASH_IN_NAME = `not copied: the name contains \\ and this destination cannot hold it in a name. Dropbox and OneDrive refuse \\ in names, and a WebDAV or SFTP server may take it for a folder separator and put the file in another folder. Use encrypted names, or rename it at the source. On a OneDrive remote you can also turn on ${OPTION}`;

/** A name OneDrive refuses (option off). */
export const NAME_NOT_ALLOWED = `not copied: OneDrive refuses this name (one of " * : < > ? \\ |, a control character, a dot or space at the end, a space at the start, or a device name such as CON or LPT1). Turn on ${OPTION} for the OneDrive remote, use encrypted names, or rename it at the source`;

/** A segment longer than the destination allows (its native form, in UTF-8 bytes). */
export const nameTooLong = (n: number | string, limit: number | string, encryptedNames: boolean): string =>
  encryptedNames
    ? `name too long for this destination with encrypted names: ${n} bytes, the limit is ${limit}. Shorten the name, use plain names, or back up to S3, R2 or Google Drive`
    : `name too long for this destination: ${n} bytes, the limit is ${limit}. Shorten the name, or back up to S3, R2 or Google Drive`;

/** A path longer than the destination allows (its native form, in UTF-8 bytes). */
export const pathTooLong = (n: number | string, limit: number | string, encryptedNames: boolean): string =>
  encryptedNames
    ? `path too long for this destination with encrypted names: ${n} bytes, the limit is ${limit}. Use a shorter destination folder or fewer folder levels, use plain names, or back up to S3, R2 or Google Drive`
    : `path too long for this destination: ${n} bytes, the limit is ${limit}. Use a shorter destination folder or fewer folder levels, or back up to S3, R2 or Google Drive`;

/**
 * A path within the destination's path limit that is too long as it is sent: the storage's calls
 * carry the path in a form (`Capabilities.maxPathFormBytes`, the pCloud plan of 2026-11-29, 10.1,
 * R21), where a "/" and every byte of a character other than a plain letter or digit (and a few
 * signs) take 3 bytes. `n`: the larger of the file's path and of the temp name's path beside it,
 * as sent.
 */
export const pathTooLongAsSent = (n: number | string, limit: number | string, encryptedNames: boolean): string =>
  encryptedNames
    ? `path too long for this destination with encrypted names: in the encoded form the storage receives it takes ${n} bytes, the limit is ${limit} (encoded, each "/" takes 3 bytes and each accented or non-Latin letter 6 or more). Use a shorter destination folder or fewer folder levels, use plain names, or back up to S3, R2 or Google Drive`
    : `path too long for this destination: in the encoded form the storage receives it takes ${n} bytes, the limit is ${limit} (encoded, each "/" takes 3 bytes and each accented or non-Latin letter 6 or more). Use a shorter destination folder or fewer folder levels, or back up to S3, R2 or Google Drive`;

/**
 * A file's own path fits, but the path of the temporary name the engine uploads it under first (34
 * bytes, in the same folder) is over the destination's path limit; checked only where the
 * destination declares `maxPathFormBytes` (pCloud; the plan of 2026-11-29, 10.1, R21). `n`: that
 * temp path's bytes.
 */
export const pathTooLongForTemp = (n: number | string, limit: number | string, encryptedNames: boolean): string =>
  encryptedNames
    ? `path too long for this destination with encrypted names: the app first uploads the file under a temporary name of 34 bytes in the same folder and then renames it; with that temporary name the path is ${n} bytes, the limit is ${limit}. Use a shorter destination folder or fewer folder levels, use plain names, or back up to S3, R2 or Google Drive`
    : `path too long for this destination: the app first uploads the file under a temporary name of 34 bytes in the same folder and then renames it; with that temporary name the path is ${n} bytes, the limit is ${limit}. Use a shorter destination folder or fewer folder levels, or back up to S3, R2 or Google Drive`;

/**
 * With encrypted names, one name whose split form (docs/FORMAT.md 6.6: nested folders, used on a
 * destination whose name limit is below its path limit) is by itself longer than the
 * destination's whole path limit: a shorter destination folder or fewer levels cannot help.
 * `n`: that name's bytes as stored, its segments and the "/" between them.
 */
export const longNameOverPath = (n: number | string, limit: number | string): string =>
  `name too long for this destination with encrypted names: stored as nested folders it takes ${n} bytes, and a whole path is limited to ${limit}. Shorten the name, use plain names, or back up to S3, R2 or Google Drive`;

/** On a job that keeps versions: the version path would break the destination's limits. */
export const VERSION_PATH_TOO_LONG =
  "not copied: with previous versions kept, the old copy's path inside .ecs-versions would be longer than this destination allows (about 34 bytes more than the file's own path). Use a shorter destination folder, or turn off previous versions for this job";

/** The old object is too large to copy into .ecs-versions (S3). */
export const VERSION_TOO_LARGE =
  "not copied: the copy already at the destination is over 100 GiB, too large to keep as a previous version on S3. Turn off previous versions for this job, or move the old copy away by hand";

/** The plan found a folder at the file's destination path. */
export const FOLDER_IN_THE_WAY =
  "not copied: a folder already sits at the destination where this file would go — only S3 lets a file and a folder share one name. Rename the file or the folder at the source, or remove the folder at the destination";

/**
 * A destination Fatal `not_a_file` / `not_a_folder` (or the WebDAV conflict it stands for): a file
 * and a folder under one name, or something that is not a file already at the file's path.
 */
export const IN_THE_WAY =
  "not copied: at the destination a file and a folder would need the same name, which only S3 allows (the source holds both “x” and “x/…”), or something that is not a file already sits there. Rename one at the source, or remove the item at the destination";

/** A destination Fatal `duplicate_name`: two items of this name in a Drive folder. */
export const DESTINATION_TWINS =
  "not copied: the destination folder already holds two items with this name (Google Drive allows that), so the app cannot tell which one to replace. Rename or remove one of them in Google Drive";

/**
 * A destination Fatal `concurrent_create` (Google Drive, D20 in src/providers/gdrive.ts): two
 * uploads of one name completed at the same moment (a step of the run started again after the
 * platform interrupted it, or another program writing the same name), and the copy that stayed
 * does not hold exactly this upload's bytes. The owner's words (2026-12-18).
 */
export const CONCURRENT_COPY =
  "not copied: another copy of this file reached Google Drive at the same moment, so the app kept the first one and removed this one. The next run copies the file again.";

/** What to do about a case-only clash (OneDrive, Dropbox); the adapters' messages end with it. */
export const NAME_CASE_CONFLICT_HELP =
  "Rename one of the two at the source, delete the old copy at the destination, or use encrypted names";

/** A source NotFound for a name holding U+FFFD: the server likely stores it in another encoding. */
export const SOURCE_NAME_NOT_UTF8 =
  "not copied: the source has no file under this name — the name holds U+FFFD, so the server probably stores it in another encoding than UTF-8. Rename it at the server with UTF-8 characters";

/**
 * Two names of one folder that a destination may take for one; `other` is the other item's name
 * (one segment). `what` is "folder" when the two paths first differ at a folder on the path (two
 * folders a destination would merge), "file" when at the file's own name. `kind` "end" (F2): the
 * two differ in the dots or spaces at their end, which a WebDAV or SFTP server on Windows drops.
 */
export const nameClash = (kind: "case" | "form" | "end", other: string, what: "file" | "folder" = "file"): string => {
  if (what === "folder") {
    switch (kind) {
      case "case":
        return `not copied: a folder on this file's path differs only in upper/lower case from the folder “${other}” beside it; this destination may ignore case and would merge the two folders, overwriting files of the same name. Rename one folder, use encrypted names, or back up to S3, R2 or Google Drive`;
      case "form":
        return `not copied: a folder on this file's path differs only in Unicode form (the same letters stored as other code points) from the folder “${other}” beside it; this destination may treat them as one folder and would merge the two, overwriting files of the same name. Rename one folder, use encrypted names, or back up to S3, R2 or Google Drive`;
      case "end":
        return `not copied: a folder on this file's path differs in the dots or spaces at its end from the folder “${other}” beside it; a WebDAV or SFTP server on Windows drops them and would merge the two folders, overwriting files of the same name. Rename the folder on this file's path, use encrypted names, or back up to S3, R2 or Google Drive`;
    }
  }
  switch (kind) {
    case "case":
      return `not copied: the name differs only in upper/lower case from “${other}” in the same folder; this destination may ignore case and would overwrite one with the other. Rename one, use encrypted names, or back up to S3, R2 or Google Drive`;
    case "form":
      return `not copied: the name differs only in Unicode form (the same letters stored as other code points) from “${other}” in the same folder; this destination may treat them as one name and would overwrite one with the other. Rename one, use encrypted names, or back up to S3, R2 or Google Drive`;
    case "end":
      return `not copied: the name differs in the dots or spaces at its end from “${other}” in the same folder; a WebDAV or SFTP server on Windows drops them and would overwrite one with the other. Rename this file, use encrypted names, or back up to S3, R2 or Google Drive`;
  }
};

/**
 * A decrypt job with encrypted names whose source holds one long name in both stored forms
 * (docs/FORMAT.md 6.6: one long segment, and nested folders named 0… and 1…): both decrypt to
 * one destination path. The first source path in code-point order (or the one the job's index
 * holds) is copied; every other one fails with this text (plan 2026-12-04 Ruling 17). A fixed
 * text: it names no file.
 */
export const DUPLICATE_STORED_NAME =
  "not copied: the source holds this name twice, once as one long name and once as nested folders named 0… and 1…; the other one is copied. Remove one of the two at the source";

/** A decrypt job's source file that this app did not encrypt with this key (skipped). */
export const NOT_ENCRYPTED_BY_APP =
  "skipped: not encrypted by this app with this key — a decrypt job restores only what this app encrypted. Nothing to do for a stray file (.DS_Store, Thumbs.db); otherwise check MASTER_KEY";

/**
 * A decrypt job with encrypted names whose source also holds names of this key: a source file
 * whose stored path does not have the shape of encrypted names (a damaged name, or a file under a
 * folder that is not one) but whose content starts like an ECS1 file (docs/FORMAT.md §3, the
 * magic). It fails, never skipped, as the offline CLI's restore fails it ("stored name is not a
 * valid encrypted name"): a backup file the storage renamed must not vanish as a stray (security
 * audit 2, C L-2). When the source holds no name of this key the run fails with
 * NAMES_NOT_ENCRYPTED instead (src/engine/plan.ts).
 */
export const BACKUP_FILE_UNDER_BAD_NAME =
  "not restored: the stored name is not a valid encrypted name, but the content starts like a file this app encrypted — the storage may have renamed it, damaged its name or moved it out of its folder. Put its stored name back, or download it and restore it with the command-line tool and --plain-names";

/** The run's warning for n such files. */
export const notEncryptedWarning = (n: number | string): string => `skipped ${n} files that this app did not encrypt`;

/** The run's error when no file of a decrypt job was encrypted by this app with this key. */
export const NONE_ENCRYPTED_BY_THIS_KEY =
  "none of these files was encrypted by this app with this key: check MASTER_KEY (its fingerprint) and the job's source folder";

/**
 * The run's error in place of NONE_ENCRYPTED_BY_THIS_KEY when the largest source file whose stored
 * name does not have the shape of an encrypted name (a system file such as .DS_Store aside)
 * starts like an ECS1 file: most likely a backup
 * made without encrypted names, restored by a job that says its names are (security audit 2,
 * C L-2; src/engine/plan.ts).
 */
export const NAMES_NOT_ENCRYPTED =
  "none of these files has a name this app encrypted with this key, but their content starts like a file this app encrypted: the backup was probably made without encrypted names. Untick Source names are encrypted in the job and run it again; otherwise the storage renamed the files";

/** A file that is not a valid encrypted file; `detail` is the format error's fixed text. */
export const notValidEncrypted = (detail: string): string =>
  `not restored: not a valid encrypted file (${detail}) — it is cut short or was not made by this app. Restore an earlier version, or copy it again from where the backup came from`;

/**
 * A file larger than the destination accepts even at its largest part size: `partMib` is that size
 * (96 MiB on S3-type storage, where one part must fit one request; 1024 MiB on Google Drive,
 * OneDrive and SFTP).
 */
export const fileTooLarge = (maxParts: number | string, partMib: number | string): string =>
  `not copied: the file is larger than this destination accepts (${maxParts} parts of ${partMib} MiB; the part size was already raised to its maximum for this file). Split the file, or back up to another destination`;

/** The destination types on which a standard name can become an empty native name. */
export type EmptyNameStorage = "S3" | "Google Drive";

/**
 * With the option on, a name that is only ‛ is stored as an empty name: S3 cannot hold an empty
 * key and keeps a key ending in "/" with no data as a folder marker (never listed as a file);
 * Google Drive may refuse an empty name or store it as "Untitled". The plan refuses such a file.
 */
export const emptyNativeName = (storage: EmptyNameStorage): string =>
  `not copied: this name cannot be stored on ${storage} (it would become an empty name) — with ${OPTION} on, a name that is only ‛ stands for an empty name, which ${storage} cannot hold or would not list back. Rename it at the source`;

/*
 * Provider errors (spec 2026-11-18 goal 2): what an item ends with when the source or the
 * destination answers with an error, instead of the provider's own text. Fixed texts: the only
 * variable parts are the side, a status or error code (never a URL, path or the server's prose).
 */

/** Which remote of the job answered: the texts name it. */
export type MessageSide = "source" | "destination";

/** A file over what one request may carry, to a destination that takes a file in one request only (WebDAV). Refused before anything is sent. */
export const OVER_REQUEST_LIMIT = `not copied: the file is larger than this app can send to a WebDAV destination (${MAX_REQUEST_PART_MIB} MiB) — a WebDAV file goes in one request, and Cloudflare, which runs this app, limits each request it sends to 100 MiB. Nothing was sent. Back this file up to an S3-type, Google Drive or OneDrive destination (they take a large file in pieces), or exclude it from the job`;

/**
 * A file whose stored size (the ciphertext for encrypt, the plaintext for decrypt) is over what
 * the destination takes in one write, on an SFTP remote set to "whole files only" (plan
 * 2026-12-04, SFTP big files): refused before anything is sent. `limit` is that figure as
 * `sizeLimitText` (shared/whole-file-limits.ts) gives it: "2 GiB", or a test seam's.
 */
export const overSingleUpload = (limit: string): string =>
  `not copied: the file is larger than this SFTP server can take in one write (${limit}) — the remote is set to "whole files only", so a file goes up in one write that cannot be resumed. Nothing was sent. Back this file up to a destination that takes a large file in pieces, or exclude it from the job`;

/**
 * A file alone in its step that ran out of the step's time (plan sftp-big, Q8): after
 * SLOW_TRIES slow tries in a run, or after one on the step's last try. `takesParts`: the
 * destination's `multipartUpload`. Without parts there is no smaller write to offer; with
 * them, a part size below the file's size sends it in parts.
 */
export const wholeFileTooSlow = (takesParts: boolean): string =>
  `not copied: the file was not finished within the time one step may run (${WHOLE_STEP_BUDGET_MIN} minutes) — it is sent in one write, which cannot be resumed. ${
    takesParts
      ? "Lower the job's part size (Advanced settings) below this file's size so it is sent in parts, or use a faster link"
      : "Use a faster link, or a destination that takes a large file in parts"
  }. The next run tries again`;

/**
 * A part of a file sent in parts whose bytes came too slowly to arrive before the part's deadline
 * (plan 2026-11-29-pcloud-api, 10.7, R26: the engine's part watch stopped it), on the try that
 * fails the item, or on a part step's last try. `side`: where the waiting was (the source's reads,
 * or the destination taking the bytes). No count is named: the text is true however the item came
 * to it (after SLOW_PART_TRIES slow tries in a run, or a slow try that was a part's last retry).
 */
export const partTooSlow = (side: MessageSide): string =>
  side === "source"
    ? "not copied: the source sent this file too slowly for a part of it to arrive in time. The next run tries again; if it keeps happening, check the source's connection"
    : "not copied: the destination took this file too slowly for a part of it to arrive in time. The next run tries again; if it keeps happening, check the destination's connection";

/**
 * HTTP 413 from a WebDAV destination: the whole file goes in one request, and the server or a
 * proxy in front of it limits the request's size. Another destination type gets
 * TOO_LARGE_FOR_DESTINATION.
 */
export const TOO_LARGE_FOR_SERVER =
  "not copied: the destination server refused the file as too large (HTTP 413 or the storage's size limit) — a WebDAV file is sent in one request, and the server or a proxy in front of it limits how large a request may be. Raise that limit at the server if you run it, back this file up to S3, R2, Google Drive or OneDrive, or exclude it from the job";

/** HTTP 413 or the storage's own too-large error (S3 EntityTooLarge and the like) from a destination that is not WebDAV. */
export const TOO_LARGE_FOR_DESTINATION =
  "not copied: the destination refused the file as too large (HTTP 413 or the storage's size limit). It is over the largest file this storage, or a proxy in front of it, accepts. Split the file, back it up to another destination, or exclude it from the job";

/** HTTP 507, or the provider's quota error (storageQuotaExceeded, quotaLimitReached, …). */
export const DESTINATION_FULL =
  "not copied: the destination is full or over its quota (HTTP 507 or the provider's quota error) — it accepts no more data. Free space or raise the quota there; the next run copies the file";

/** HTTP 403 (or the provider's access-denied code) on a file or folder. */
export const accessDenied = (side: MessageSide): string =>
  `not copied: the ${side} refused access to this file or folder — the account has no permission for it there. Give the account ${side === "source" ? "read" : "write"} permission, or exclude it from the job; if every file fails this way, check the remote's credentials`;

/**
 * pCloud's 2003 on a write at a pCloud destination (the adapter's code `access_denied`; the pCloud
 * plan's R6 and R14, Task 5). pCloud support (2026-12-08): an app without write access gets 2003 on
 * write calls while reads work. Write access belongs to the pCloud app as it was requested ("Write
 * access: Yes | No" on pCloud's request form), not to the account, so `accessDenied`'s advice
 * would point the wrong way. A folder that cannot be written to (a share the account may only
 * read, for one; pCloud may refuse others) answers 2003 too, so the text names both causes and
 * names no kind of folder as a fact beyond the share.
 */
export const PCLOUD_WRITE_REFUSED =
  'not copied: pCloud refused the write (its code 2003) — either the pCloud app this remote is connected through has no write access, or this folder cannot be written to (a share that you may only read, for one). Write access belongs to the app as it was requested at pCloud ("Write access: Yes"); signing in again adds it only if the app has it. If every file fails this way, connect a remote through a pCloud app that has write access; if only this folder does, exclude it from the job';

/** The remote's credentials no longer work (AuthExpired). Unchanged wording (it was a literal in transfer-whole.ts). */
export const authFailed = (side: MessageSide): string => `authentication failed on ${side} — reconnect the remote`;

/** HTTP 423 after the retries. */
export const LOCKED_AT_STORAGE =
  "not copied this time: the storage kept answering that the file is locked (HTTP 423) — another app or user has it open, or a sync client is writing it. Close it there or wait: the next run tries again";

/**
 * One error code: a word of letters, digits, _ and - (InvalidRequest, quotaLimitReached,
 * ECONNRESET). No "." (no code the adapters set or a provider documents has one; a host or a
 * file name has). The code an item error is built from is checked first by CODE in
 * src/engine/provider-errors.ts (`errorDetail`), which accepts the same words but one starting
 * with a digit; keep the two in step.
 */
const CODE = "[A-Za-z0-9][\\w-]{0,63}";

/** What a detail may be: "HTTP 400", "HTTP 400, InvalidRequest", a code alone, or "no HTTP status". */
const SAFE_DETAIL = new RegExp(`^(?:HTTP [1-5][0-9][0-9](?:, ${CODE})?|${CODE}|no HTTP status)$`);

/**
 * The sink's guard: a detail that is not an HTTP status (100-599) and/or one code word (at most
 * 64 characters of letters, digits, _ and -, nothing after it, not even a newline) becomes "no
 * HTTP status". It checks the form only: a code word could still be any word a server chose, so
 * a caller must still pass only a code the adapter parsed from a structured field (errorDetail).
 */
const safeDetail = (detail: string): string => (SAFE_DETAIL.test(detail) ? detail : "no HTTP status");

/** A temporary error (5xx, a rate limit, a timeout) that outlasted the retries; `code` is its status or code. */
export const stillFailing = (code: string): string =>
  `not copied this time: every try met a temporary error (${safeDetail(code)}) — a busy or unreachable server, a rate limit, or a timeout. Nothing to do now: the next run tries again; if it stays, check the storage`;

/**
 * An SFTP server that refuses the parted upload of a file larger than the job's part size: it
 * answers OP_UNSUPPORTED to the exclusive create of the temp file (`PartsBeginUnsupported`) or
 * to a write into it at an offset (`PartWriteUnsupported`), while a file written in one go
 * works (seen 2026-11-21 on a hosted server). `code` is that code; the remote's option "This
 * server takes whole files only" sends every file in one write, up to SFTP_WHOLE_MAX_GIB GiB
 * (shared/whole-file-limits.ts).
 */
export const partsRefused = (code: string): string =>
  `not copied: this SFTP server does not accept a file uploaded in parts (${safeDetail(code)}) — a file larger than the job's part size is written in parts, and the server refused that. Edit the remote and turn on "This server takes whole files only": each file is then sent in one write, up to ${SFTP_WHOLE_MAX_GIB} GiB`;

/** HTTP 409 at the destination, not covered by IN_THE_WAY. */
export const CONFLICT_AT_DESTINATION =
  "not copied: the destination answered that the file conflicts with what is there (HTTP 409) — usually a folder on its path is missing or was changed during the run, or another app is writing the file. Run the job again; if it stays, check the folder at the destination";

/** HTTP 404 at the destination for a folder or an upload session the write needed. */
export const DESTINATION_GONE =
  "not copied this time: the destination no longer has the folder or the upload this file was going to (HTTP 404) — something removed it during the run. Run the job again";

/**
 * DESTINATION_GONE for a destination's not-found that came without an HTTP status: Dropbox answers
 * every endpoint error with 409 (its not-found has no 404), an SFTP server answers NoSuchFile,
 * Google Drive a file or folder its lookup did not find.
 */
export const DESTINATION_GONE_NO_STATUS =
  "not copied this time: the destination no longer has the folder or the upload this file was going to — something removed it during the run. Run the job again";

/** DESTINATION_GONE for a WebDAV request the adapter named: `code` is PutNotFound or MoveNotFound. */
export const destinationGoneAt = (code: string): string =>
  `not copied this time: the destination no longer has the folder or the upload this file was going to (${safeDetail(`HTTP 404, ${code}`)}) — something removed it during the run. Run the job again`;

/**
 * A WebDAV server that kept answering 404 for a folder (PutNotVisibleYet) or an uploaded file
 * (MoveNotVisibleYet) this run had just created, through every retry.
 */
export const notVisibleYet = (code: string): string =>
  `not copied this time: the destination kept answering that a folder or a file this run had just created there is not found (${safeDetail(`HTTP 404, ${code}`)}) — some storage services show a new item only after a delay. Nothing to do now: the next run tries again; if it stays, check the storage`;

/** An S3 source object in an archive storage class (InvalidObjectState). */
export const SOURCE_ARCHIVED =
  "not copied: the object is archived at the source (S3 Glacier or a similar storage class) and cannot be read until it is restored. Restore it at the storage, then run the job again";

/** A Fatal `name_case_conflict` (OneDrive, Dropbox), without the operation the adapter's message starts with. */
export const NAME_CASE_CONFLICT = `not copied: an item whose path differs only in upper/lower case is already at the destination (the storage ignores case). ${NAME_CASE_CONFLICT_HELP}`;

/**
 * The adapter's own refusal of a destination path it cannot send (pCloud's `path_too_long`: a path
 * over its path or form limit, refused before any request; the pCloud plan of 2026-11-29, 10.2).
 * After 10.1 the plan refuses such a path first; this is the text where the adapter's check still
 * reaches an item.
 */
export const PATH_TOO_LONG_TO_SEND =
  "not copied: this file's path at the destination is longer than the destination accepts in a request. Use a shorter destination folder or fewer folder levels";

/** The same at the source: a source file whose path the adapter cannot send to ask for it (a `stat` or a read). */
export const SOURCE_PATH_TOO_LONG =
  "not copied: this file's path at the source is longer than the source accepts in a request. Rename it or move it to a shorter path at the source";

/** A destination's own refusal of the name (Dropbox's `malformed_path` and `disallowed_name`: code `name_refused`). */
export const NAME_REFUSED_BY_STORAGE =
  "not copied: the destination storage refused this file's name — a name it never stores (such as desktop.ini, thumbs.db or .ds_store), one ending in a space, or one it cannot hold. Rename it at the source, or use encrypted names";

/**
 * A WebDAV destination that answered HTTP 405 to the write of a file whose name holds a character
 * beyond the Basic Multilingual Plane (4 bytes in UTF-8, such as an emoji). Koofr refused a name
 * with an emoji, in its own web app too (measured 2026-12-01 with one name, Gate B of the Dropbox
 * plan, FINDING 10); the app reads that 405 the same way for any character of 4 bytes in UTF-8.
 * Encrypted names are base32, so they always pass.
 */
export const NAME_CHARACTER_REFUSED =
  "not copied: the destination does not accept a character in this name (such as an emoji). Rename it at the source, or use encrypted names";

/** The destination's size of the written file differs from the bytes sent. */
export const SIZE_DIFFERS_AFTER_UPLOAD =
  "not copied: after the upload the destination reported another size than was sent, so the copy cannot be trusted and was not recorded. Run the job again; if it stays, check the destination server";

/**
 * `detail`: "HTTP 400", "HTTP 400, InvalidRequest", a code alone, or "no HTTP status" (provider-errors.ts
 * `errorDetail`); anything else is shown as "no HTTP status".
 */
export const providerError = (side: MessageSide, detail: string): string =>
  `not copied: the ${side} answered with an error the app has no advice for (${safeDetail(detail)}). Check the file and the account at the ${side}; the next run tries again`;

/**
 * Every text above, the functions rendered with N, L, M, “NAME”, DETAIL, CODE, each storage type
 * and each side:
 * what the Limits guide's table (docs/limits.md) must hold (Task 13). OPTION_LABEL and NAME_CASE_CONFLICT_HELP are parts
 * of other texts, not messages of their own.
 */
export const DOCUMENTED_MESSAGES: readonly string[] = Object.freeze([
  UNSUPPORTED_NAME,
  UNSUPPORTED_FOLDER,
  UNSUPPORTED_NAME_ENCODABLE,
  UNSUPPORTED_FOLDER_ENCODABLE,
  TRAILING_SLASH,
  INVALID_SIZE,
  DUPLICATE_NAME,
  DUPLICATE_FOLDER,
  PCLOUD_CRYPTO_FOLDER,
  NOT_DOWNLOADABLE,
  RESTRICTED_AT_SOURCE,
  EXPORT_TOO_LARGE,
  EXPORT_FAILED,
  SKIPPED_LINK,
  UNDESCRIBED_FILE,
  UNDESCRIBED_FOLDER,
  FOLDER_NOT_FOUND,
  RESERVED_NAME,
  TOO_DEEP_FOLDER,
  LINK_LOOP,
  PCLOUD_FOLDER_TOO_LARGE,
  UNADDRESSABLE_NAME,
  UNADDRESSABLE_FOLDER,
  emptyFoldersWarning("N"),
  tempFilesWarning("N"),
  BACKSLASH_IN_NAME,
  NAME_NOT_ALLOWED,
  nameTooLong("N", "L", false),
  nameTooLong("N", "L", true),
  pathTooLong("N", "L", false),
  pathTooLong("N", "L", true),
  pathTooLongAsSent("N", "L", false),
  pathTooLongAsSent("N", "L", true),
  pathTooLongForTemp("N", "L", false),
  pathTooLongForTemp("N", "L", true),
  longNameOverPath("N", "L"),
  VERSION_PATH_TOO_LONG,
  VERSION_TOO_LARGE,
  FOLDER_IN_THE_WAY,
  IN_THE_WAY,
  DESTINATION_TWINS,
  CONCURRENT_COPY,
  SOURCE_NAME_NOT_UTF8,
  nameClash("case", "NAME"),
  nameClash("form", "NAME"),
  nameClash("case", "NAME", "folder"),
  nameClash("form", "NAME", "folder"),
  nameClash("end", "NAME"),
  nameClash("end", "NAME", "folder"),
  DUPLICATE_STORED_NAME,
  NOT_ENCRYPTED_BY_APP,
  BACKUP_FILE_UNDER_BAD_NAME,
  notEncryptedWarning("N"),
  NONE_ENCRYPTED_BY_THIS_KEY,
  NAMES_NOT_ENCRYPTED,
  notValidEncrypted("DETAIL"),
  fileTooLarge("M", "P"),
  emptyNativeName("S3"),
  emptyNativeName("Google Drive"),
  OVER_REQUEST_LIMIT,
  overSingleUpload("L"),
  wholeFileTooSlow(false),
  wholeFileTooSlow(true),
  partTooSlow("source"),
  partTooSlow("destination"),
  TOO_LARGE_FOR_SERVER,
  TOO_LARGE_FOR_DESTINATION,
  DESTINATION_FULL,
  accessDenied("source"),
  accessDenied("destination"),
  PCLOUD_WRITE_REFUSED,
  authFailed("source"),
  authFailed("destination"),
  LOCKED_AT_STORAGE,
  stillFailing("CODE"),
  partsRefused("CODE"),
  CONFLICT_AT_DESTINATION,
  DESTINATION_GONE,
  DESTINATION_GONE_NO_STATUS,
  destinationGoneAt("CODE"),
  notVisibleYet("CODE"),
  SOURCE_ARCHIVED,
  NAME_CASE_CONFLICT,
  PATH_TOO_LONG_TO_SEND,
  SOURCE_PATH_TOO_LONG,
  NAME_REFUSED_BY_STORAGE,
  NAME_CHARACTER_REFUSED,
  SIZE_DIFFERS_AFTER_UPLOAD,
  providerError("source", "DETAIL"),
  providerError("destination", "DETAIL"),
]);
