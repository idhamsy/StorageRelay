# Recovering a backup without the app

Part of the StorageRelay documentation: back to the [README](../README.md).

Your backup never depends on the app or on Cloudflare. If either is gone, all
you need is the encrypted folder and your master key:

Everything below happens in one working folder, here `~/recovery`, and every
command runs from inside it. You need Node.js 22 or later and git.

1. Create the folder and get the offline CLI. It is not on npm yet, so build it
   from this repository (this builds only the CLI and its crypto library):

   ```sh
   umask 077
   mkdir ~/recovery
   cd ~/recovery
   git clone https://github.com/idhamsy/StorageRelay.git
   cd StorageRelay
   npm ci --ignore-scripts
   node node_modules/typescript/bin/tsc -b packages/crypto packages/cli
   cd ~/recovery
   ```

   `umask 077` makes every file and folder you create from now on in this
   terminal (the clone, `key.txt`, the restored files) readable only by you. It
   lasts until you close the terminal, so do all the steps below in the same
   one. This machine is about to hold your master key, so the build runs as
   little code as possible: `npm ci --ignore-scripts` downloads the exactly
   locked packages without running any of their install scripts (the CLI needs
   none), and the TypeScript compiler is started from that download directly,
   so nothing else is fetched or run.

2. Download the backup folder from your storage (S3, R2, Nextcloud, Koofr, …)
   exactly as it is, into `~/recovery/downloaded-backup`.
3. Save your base64 master key in `~/recovery/key.txt`. Paste it with a text
   editor, or on macOS run `pbpaste > key.txt` after copying it; do not type
   `echo <key> > key.txt`, which leaves the key in your shell history. Then
   make sure the file is readable only by you (a text editor may not follow
   the `umask` of step 1):

   ```sh
   chmod 600 key.txt
   ```

4. Check that you have the right key: the fingerprint must match the one the app
   shows in **Settings** (and the one you wrote down next to the key).

   ```sh
   node StorageRelay/packages/cli/bin/storagerelay.js fingerprint --key-file key.txt
   ```

5. Restore into `~/recovery/restored`:

   ```sh
   node StorageRelay/packages/cli/bin/storagerelay.js restore --key-file key.txt downloaded-backup restored
   ```

6. When you are done, delete `key.txt` (your master key stays in your password
   manager or wherever you keep it).

The commands below are written as `storagerelay`; from `~/recovery`, that is
`node StorageRelay/packages/cli/bin/storagerelay.js`.

**`restore` runs on macOS and Linux.** On Windows it does not guard
against names that mean something else there (a name holding `\` or `:`,
ending in a dot or a space, or a device name such as `NUL`), nor against a
stored file replaced by a link while it runs (Windows has no `O_NOFOLLOW`).
Restore on macOS or Linux, or check such names by hand.

On Windows, `restore` and `versions restore` also do not guard against the
output folder, or a folder inside it, being replaced by a link while they run,
which can put a restored file outside the output folder: restore into a folder
only you can write to, or use macOS or Linux.

`restore` decrypts every file name and every file into `restored`, verifying
each file before it appears. A file that fails (tampered, truncated, or
encrypted with another key) is reported as `error: <stored path>: <reason>` and
not restored; the rest are still restored. It ends with `restored <n> files, <m>
failed, <k> skipped` (with `, <j> leftover` added when the folder holds leftover
temporary uploads, see below) and exits 0 only if nothing failed (4 if some
files failed, 3 if nothing was restored and at least one file was encrypted with
another key, which means the key is wrong). Files that operating systems and
archivers add to a downloaded folder (`.DS_Store`, names starting with `._`,
`Thumbs.db`, `desktop.ini`, and anything inside a `__MACOSX` folder) are
reported as
`skipped: <stored path>: not an encrypted backup file` and do not count as
failures, unless their content starts like an encrypted file (`ECS1`): then they
are treated as backup files like any other. A file whose stored name is not an
encrypted name at all is skipped too, unless its content starts like an encrypted
file: then it fails with `stored name is not a valid encrypted name`, so a backup
file that was renamed (for example to `foo` or `.DS_Store`) never disappears
quietly. A file
whose stored name has the form of an encrypted name is always treated as a
backup file: if it is damaged, truncated or tampered with, it fails. With
`--plain-names`, only the junk files listed above are skipped: every other file
is treated as a backup file, and fails if it is not a valid one. If any file was
skipped, a `warning: <n> file(s) skipped as not part of the backup` line comes
before the summary. Restoring nothing is never a success: if the folder is empty
or holds only skipped files and leftover temporary uploads, `restore` prints
`error: nothing restored` and exits 4 (check that you pointed it at the right
folder).

`restore` never silently replaces anything: if a file, folder or symlink already
exists at a file's output path, that file fails with `error: <stored path>:
output exists` and the existing entry is left untouched, also when it appears
while the file is being decrypted (the final step is a hard link, which refuses
an existing name). Add `--overwrite` to
replace existing files instead (each is replaced atomically, only once the new
contents are fully verified). Symlinks and other
non-regular files in the backup folder are reported as errors, never followed. If the backup was made without encrypted
names, add `--plain-names`.

**Long names.** A downloaded backup can hold folders named 0… leading to an
entry named 1…: together they are one long name, stored that way because it
was too long for the storage (see
[Long encrypted names](limits.md#long-encrypted-names)). `restore` and
`versions` read them as one name, and so does
`storagerelay name decrypt <stored path>`, so leave them as they are. Give
`restore` the backup folder or a folder above them, never one of the folders
named 0…: from there, every backup file fails, with
`stored name is not a valid encrypted name` or
`encrypted name failed authentication`. To find where a long name is
stored, give `name encrypt` the storage's name limit with
`--max-name-length` (255 on WebDAV, SFTP, Dropbox and OneDrive, 1000 on
Google Drive and pCloud); without it every name is given whole, as S3, R2 and B2 store
it:

```sh
node StorageRelay/packages/cli/bin/storagerelay.js name encrypt --key-file key.txt --max-name-length 255 "<path>"
```

A backup on S3, R2, B2 or Google Drive can hold whole names over 255
characters, which most local disks cannot hold: such files cannot be
downloaded as they are, so restore them with a decrypt job in the app.

**Files the app could not copy.** `restore` only knows the files in the folder
you downloaded. A file the app could not copy (one the destination refused as
too large, for example) is not in that folder, so `restore` cannot report it:
`restored <n> files, 0 failed` means every backup file in the folder was
restored, not that every file of the source has a backup. The app knows which
files those are: the page of the job's last run lists them under "Files that
need attention", and a verify run's page counts them as "Failed in last run"
(see [Verify](using.md#verify)). A restore that exits 0 says so in its last line:
`note: restore only knows the files in this folder; a file the app could not
copy is not in it (the app lists the failed files on the page of the job's last
run)`.

**Leftover temporary uploads.** While the app uploads a file to a WebDAV or
SFTP destination it writes it under a temporary name in the same folder,
`.ecs-tmp-<8 hex>-<16 hex>`, and renames it once the upload is complete. A run
that is interrupted (a crash, a cancel, a dropped connection, a refused login)
can leave such a file behind, and it is then in the folder you download.
`restore` does not decrypt it and does not count it as failed: it prints
`leftover: <stored path>: temporary upload from an interrupted run, not
restored`, and before the summary `warning: <n> leftover temporary upload(s)
not restored (see "Leftover temporary uploads" in docs/recovery.md)`; the summary
gains `, <n> leftover`. Leftovers never change the exit code, except that a
folder holding nothing but leftovers and skipped files restores nothing (`error:
nothing restored`, exit 4). Only that exact name is a leftover, at any depth
and with `--plain-names` too (the app never copies a source file of that
name); a file such as `.ecs-tmp-notes.txt` is treated like any other file.

A leftover is usually a partial upload. If a later run copied the file, the
complete copy is in the backup under the file's own name; if no later run did,
the leftover can be the only copy of that file (the page of the job's last run
then lists the file as failed). On an SFTP server without atomic rename it
can, rarely, be the previous complete copy of a file (see [SFTP](limits.md#sftp) under
Limits). To look at one, decrypt it by hand into a new file:

```sh
node StorageRelay/packages/cli/bin/storagerelay.js decrypt --key-file key.txt "downloaded-backup/<folder as stored>/.ecs-tmp-<8 hex>-<16 hex>" leftover-1
```

`decrypt` verifies the whole file before its output appears: a partial upload
fails (`truncated: …`, or an authentication error) and writes nothing; a
complete copy is written to `leftover-1` (`decrypt` replaces a file already at
that name, so give each leftover its own new name, outside `restored`). The
leftover's name does not say which file it was. It sits in that file's folder,
and `storagerelay name decrypt <folder as stored>` shows which folder that is:
compare `leftover-1` with the restored files there before you keep or delete
it.

**Previous versions.** If the job kept [previous versions](using.md#previous-versions),
the backup folder has a `.ecs-versions` folder at its top. `restore` does not
restore it: it prints one line, ``skipped: .ecs-versions: <n> entries (previous
versions; list or restore them with `storagerelay versions`)`` (``1 entry``
for one), and these entries do not count as failed or skipped. So a download
of the job's destination folder restores with exit 0 when nothing else failed,
as long as `restore` is given that folder: only a `.ecs-versions` folder
directly inside the folder you give it is skipped. (A folder holding only `.ecs-versions` restores
nothing and ends with `error: nothing restored`, exit 4.) A folder of that name
deeper in the tree is treated like any other folder.

The `versions` commands list and restore those previous versions:

```sh
node StorageRelay/packages/cli/bin/storagerelay.js versions list --key-file key.txt downloaded-backup
node StorageRelay/packages/cli/bin/storagerelay.js versions restore --key-file key.txt downloaded-backup restored-versions
node StorageRelay/packages/cli/bin/storagerelay.js versions restore --key-file key.txt --at 2026-11-11T09:30:00Z --path docs/report.docx downloaded-backup restored-at
```

- `versions list` prints one line per version, its UTC time, stored size and
  original path separated by tabs, sorted by path and time. It reads no file
  content; the size is the stored (encrypted) size. If no name could be
  decrypted, it adds `hint: no stored name could be decrypted: this usually
  means the wrong key`.
- `versions restore` decrypts every version, verifying each before it appears,
  as `<name>.<UTC time><extension>` in the file's original folder, for example
  `docs/report.20261111T093000123Z.docx` (a name that would pass 255 bytes is
  shortened before the time; the app's version downloads use the same rule).
- `--at <time>` (an ISO UTC time such as `2026-11-11T09:30:00Z`, a date alone
  meaning its UTC midnight, or a version stamp) restores, for each file, the
  version that was live at that time, under the file's own name. A file whose
  live copy was already the current one then is not written, and a line says
  how many (`not written: N file(s) with no version later than …`). The CLI
  sees only the version files: a file first backed up after that time and
  replaced later is restored too, with its earliest kept content, because
  nothing in the folder says it did not exist yet.
- `--path <file-or-folder>` limits either form to that one file or the files
  below that folder (the original, decrypted path).
- **An existing file is never replaced.** There is no `--overwrite` for
  versions: a version whose output path already exists fails `output exists`,
  even if the file appeared while the version was being decrypted.
- Both end with a summary (`listed N versions, …` or `restored N versions, F
  failed, S skipped`). They
  exit 0 when something was listed or restored and nothing failed, 3 when
  nothing was restored and a version was encrypted with another key, and 4 on
  any failure or when nothing was found or restored, including a `--path` that
  matches nothing and an `--at` later than every version (every file was
  already current then).
- With `--plain-names` (a backup made without encrypted names) the folder
  names under `.ecs-versions` are taken as they are; without it such a
  version fails `stored name is not a valid encrypted name`. A file under
  `.ecs-versions` whose name is not a version time is skipped (`not a previous
  version`).

To restore one version by hand instead, decrypt its file and look up its
original name:

```sh
node StorageRelay/packages/cli/bin/storagerelay.js decrypt downloaded-backup/.ecs-versions/<path as stored>/<time> restored-version
node StorageRelay/packages/cli/bin/storagerelay.js name decrypt <path as stored>
```

On a
WebDAV destination with versions on, a file whose final upload step failed can
be missing from its usual place until the next run copies it again (see
[Limits](limits.md#limits)); the destination's only copy of that file
is then its newest version under `.ecs-versions` (the content before that
run).

Other commands: `storagerelay decrypt <in> <out>` decrypts a single file, and
`storagerelay name decrypt <stored path>` shows the original name of a stored path
(`name encrypt` does the reverse). Run `storagerelay --help` for the full list.

**Names with `‛` and full-width characters.** The CLI restores the names the
app uses inside (see [Encode special names](limits.md#encode-special-names)), not the
form the source storage held, so a backup of a source with that option on can
restore names like these:

- `‛` alone: an empty name. An S3 key `/backups/db.tar` restores as
  `‛/backups/db.tar`, an S3 object `photos/` that held data as the file
  `photos/‛`.
- `‛.` and `‛..`: a Google Drive file or folder named `.` or `..`.
- `／` (U+FF0F): a `/` in a Google Drive name (`2023／24` was `2023/24`).
- A `‛` directly before `‛` or a full-width character: that character was
  really in the name (a Drive name `a／b` restores as `a‛／b`; an S3 name that
  is exactly `‛` restores as `‛‛`).
- From OneDrive with the option on, names come back as the app read them: a
  full-width character OneDrive held (`：？＂＊＜＞｜＼`, common in Chinese
  and Japanese names, `．` at the end, `␠` at the start or end, U+2401 to
  U+241F) restores as the ASCII character it stands for (`12：30 notes.txt`
  restores as `12:30 notes.txt`), and a `‛` right before such a character is
  dropped (`a‛：b` restores as `a：b`). Only a decrypt job in the app to a
  OneDrive remote with the option on gives the exact OneDrive names back.

To get the exact original names back on S3, Google Drive or OneDrive, restore
with a decrypt job in the app to a remote of that type with the option on.

Restored and decrypted files are created with permission 0600 (owner only), and
directories that `restore` creates with permission 0700. Empty directories in
the backup are not restored.
Each file is first written to a temporary file `.ecs-<16 hex>.tmp` in its
output folder and appears under its name only once it is complete and
verified. A CLI run that is killed can leave such a temporary file behind: it
was never published as a finished file, so delete it and run again. Where the output disk cannot make hard links (some
USB-stick, exFAT or network file systems), the no-replace step falls back to an
exclusive copy, which is not crash-safe: a run killed during that copy can
leave a truncated file under the final name, and a second run then reports
`output exists` for it. Delete that file and run again.
When `decrypt` writes to standard output (`decrypt <in> -`), the output is
unverified until the command exits 0: discard it if the command fails.
