# Using StorageRelay

Part of the StorageRelay documentation: back to the [README](../README.md).

- [Progress, speed and time left](#progress-speed-and-time-left)
- [How long a run takes](#how-long-a-run-takes)
- [Retry failed files](#retry-failed-files)
- [Mirror deletions and previous versions](#mirror-deletions-and-previous-versions)
  - [Mirror deletions](#mirror-deletions)
  - [Previous versions](#previous-versions)
- [Browse, restore and verify](#browse-restore-and-verify)
  - [Browse](#browse)
  - [Previous versions in Browse](#previous-versions-in-browse)
  - [Verify](#verify)
- [Settings export and import](#settings-export-and-import)

## Progress, speed and time left

While a run copies files, its page shows how far it is:

- **Files processed**: the files handled (copied, skipped as unchanged, or failed) of
  all the files the scan found. **Copied**, **Skipped (unchanged)** and **Failed** beside it
  say what became of them: Copied counts the files this run wrote to the destination.
- **Data**: the bytes of the files the run copies or keeps; an unchanged file
  counts as done at once. A file that fails leaves the total: its bytes are
  neither done nor still to go. So the bar reaches 100 % when nothing is left,
  and a finished run with failed files shows the bytes it handled without
  them (the failed files are listed on the page).
- **Speed**: measured on the files that finished in the last 30 seconds. When
  those files average under 1 MiB, Speed shows files per minute, followed by
  the bytes per second (`38 files/min · 2.2 kB/s`), with a short note: with
  many small files the time goes to the requests each file needs, one after
  another, not to your network, so that byte rate is not your connection's
  speed (see [How long a run takes](#how-long-a-run-takes)). Otherwise Speed
  shows the bytes per second alone.
- **Time left** ("about 1 h 48 min left", also on the Jobs page) follows the
  same rule: with small files it is the files left divided by the file rate;
  otherwise the longer of two estimates, one from the bytes left and one from
  the files left. Once the page has seen files finish a minute apart, both
  rates come from the last 10 minutes instead of 30 seconds, so a run whose
  files finish in batches reads steadily. A known limit: while only small files finish, a large file
  that has not started yet adds nothing to the estimate, so the time left can
  grow once that file starts moving.

Under its title, the Run page says how long the run has been running
("Running for 3 h 12 min"), and once it has ended, when it finished and how
long it took ("Finished … · took 25 h 26 min"; a failed or cancelled run says
"Ended … · ran for …"). The time counts from the run's start, not from when it
was queued; from 48 hours on it reads in days and hours ("3 d 5 h"). The list
of all runs and the Jobs page's last run show the same "took" value.

The Jobs page lists the jobs newest first (the one created last at the top);
its **Sort** menu also orders them by **Name**.

## How long a run takes

A run has three phases: the **scan** lists the source, the **plan** decides for
each file whether to copy it, skip it or adopt a copy already at the
destination, and the **transfer** copies files in batches (up to 50 files or
1 GiB each; a file over the job's part size, on a destination that takes parts,
goes in steps of its own). With many small files, a run's time depends on the
**number of files**, not their size: each file costs a few requests, each a
round trip of a fraction of a second to a second, and those add up long before
the bytes do.

**Measured** on one job by the maintainer (2026-11-24, OneDrive to Koofr over
WebDAV, encrypted names, about 147,000 files averaging about 340 KB; earlier
runs of the same job had already copied part of it, so these are not first-backup
figures for the plan phase):

| Phase | Time |
| --- | --- |
| Scan | about 1 to 1½ hours for about 19,000 folders |
| Plan | about 2 minutes for about 147,000 files; the plan of a first backup onto an empty folder (one listing, no request per file) is covered by tests only so far |
| Transfer of small files | about 82 files a minute: 6 files at once, each taking about 4.1 s |

At that rate the whole job takes about 30 hours (an estimate from the
measured rate, not a finished run). Other storage pairs were timed on shorter
runs: see below and [What has been tested](tested.md#what-has-been-tested).

**Small and large files.** A file of at most 4 MiB is *small*: it is read
whole into memory and then written, and several small files are copied at
once. Files over 4 MiB are copied afterwards, **Parallel transfers** (1 to 3,
the job's **Advanced** settings) at a time, streamed. With **Parallel
transfers** at 1, every file is copied one at a time. Only a few large files
have been timed: see [What has been tested](tested.md#what-has-been-tested).

**How many small files at once** depends on the two storage types: the smaller
of what the source may read and what the destination may write at once (never
more than 6, never fewer than **Parallel transfers**):

| Storage type | Reads at once | Writes at once |
| --- | --- | --- |
| S3-compatible | 6 | 6 |
| WebDAV | 6 | 6 |
| OneDrive | 6 | 4 |
| SFTP | 6 | 4 |
| Dropbox | 4 | 1 |
| pCloud | 4 | 6 |
| Google Drive | 3 | 3 |

So OneDrive or SFTP to WebDAV or S3 copies 6 small files at once, WebDAV to
OneDrive or SFTP 4, and anything to or from Google Drive 3. **To Dropbox** small files go
**Parallel transfers** at a time (2 by default): each commit takes a lock on
the account's files. Measured from DigitalOcean Spaces to Dropbox (2026-11-30):
2,000 small files in 31 minutes, about 64 a minute (each write about 1.9 s), with no
"slow down" answer. From Cloudflare R2 to Dropbox (2026-12-19), 2,000 new small files went at
about 75 a minute. From Cloudflare R2 to pCloud (2026-12-18), 2,000 small files went at
about 150 a minute, and from SFTP to Cloudflare R2 at about 91 (6 at once).

**After retries, a run slows down for a while.** A batch that has to be tried
again copies the files it has left one at a time, streamed.

When 2 of a run's last 10 batches needed such a retry (a busy server, a
timeout, or a hiccup of Cloudflare's own), the next batches copy small files
**Parallel transfers** at a time.

After 10 batches in a row without a retry, small files go up to 6 at once
again, as the table above allows. A server that cannot cope with several files
at once is never much slower than with one at a time.

**Fewer requests per file.** From S3-compatible storage and WebDAV, a file's
size and time come with its download, one request instead of two. From
OneDrive, a file takes two requests: the item (its size, time and hash, which
show whether it changed since the scan, and a short-lived download address)
and the download from that address, sent without the access token. The address
is used at once and never stored, logged or shown. When it is missing or does
not work, that file is read with a separate check and download (three requests). Neither applies
when the job keeps previous versions on an S3-compatible, Google Drive or
OneDrive destination (the old copy is kept before the source is read).

To WebDAV, a file the job has not copied before is moved into place without
asking for the target first, on a server that refuses to replace a file or a
folder when told not to (each run that has a file to copy checks; see
[WebDAV](providers/webdav.md)). To Dropbox, such a file of up to 4 MiB is sent without a look
at its path first. Koofr refuses such a move: from Cloudflare R2 to Koofr (2026-12-19), 2,000
new small files went at about 189 a minute, encrypted, each checked once after its move.

**The plan phase** lists the job's destination folder once. When that folder is
missing or empty (a first backup), no file needs a request of its own, and a
plan step plans up to 5,000 files. When it already holds files, a file directly
in it is answered from the listing. In a subfolder, the first file is checked
with one request and the next one lists the subfolder for the files after it.
Subfolders are listed only while that costs about no more requests than checking
file by file, and only as many as fit in the step's memory. On Koofr (2026-12-19), a new job
onto a folder holding 2,000 small files copied nothing and planned them with 44 requests in
14 s.

**A deploy does not speed up a run in progress.** A run keeps running the
version of the app it started with (see [Deploy](deploy.md#deploy)); to get the speed of
a new version, cancel the run and start the job again: the files already
copied are skipped.

**Reading the timing of a run** (for whoever runs the deployment). Every scan,
plan and batch step counts its requests and database calls: per kind of call or
request, how many, their total and their longest time in milliseconds; and a
batch step adds counters: `files`,
`small` (files copied in the small-file lane), `wide` (how many at once),
`src.bytes` and `dst.bytes` (bytes read and written), `small.bytes` and
`large.bytes`, and status codes such as `dst.MKCOL.405`. A batch step's result
holds them as a short string `t`:

```sh
npx wrangler workflows instances describe storagerelay-transfer-run <run id> --step-output=true
```

The run id is the last part of the run page's address; a long run continues in
instances named `<run id>-c1`, `<run id>-c2`, and so on. The counts hold no file
or folder name, path, host, address or token. Each such step also writes the
whole count as one log line (`"ev":"step-timing"`); Workflow logs do not reach
`wrangler tail`.

## Retry failed files

On the page of a finished run with failed files that is still the job's latest
backup run, **Retry failed** runs the job again after one confirmation:
finished files are skipped (the job remembers them), failed files are tried
again, and on a job with mirror deletions on the run may also delete, as any
run of the job. On an older run the button is absent and the page says a newer
run exists; while another run of the job is in progress (a verify, for
instance) it is absent too, with a link to that run.

## Mirror deletions and previous versions

Both are per-job settings under **Advanced** in the job editor, and both are
off by default. Without them a job never deletes anything at the destination,
and a changed source file replaces its backup copy.

### Mirror deletions

With **Mirror deletions** on, a run also deletes the destination copy of every
file that is gone from the source, so the destination folder follows the
source. Ticking the box asks for a confirmation first. Deletions happen after
the copies: a run first copies every new and changed file, then deletes.

**What mirror deletes:** a destination path the job has recorded as the copy
of a source file, when this run's scan did not find that source file. The
record is the app's memory of what the job backed up: files the job copied,
and also files it adopted on a first run because a same-size copy was already
at the destination (see "First run on a destination that already has files"
under [Limits](limits.md#limits)). Before each deletion the app looks
at the destination path again, but it compares only the size: a different
file of the same size at that path is deleted (with versions on, it is kept as
a version first).

**What it never touches:**

- a path the job has no record of (it is never even looked at);
- a file the job's include or exclude patterns now leave out: it stops being
  synced, and its copy stays;
- a recorded file below a source folder that could not be scanned in this run
  (any folder that shows as a failed `folder/` item, whatever the reason);
- a folder (a WebDAV server would delete everything inside it). The deletion
  fails with `not deleted: the destination path is a folder`;
- a file whose size is not the size the job recorded:
  `not deleted: the destination file is not the copy this job recorded`;
- anything in the `.ecs-versions` folder, or outside the job's destination
  folder.

A file that is already gone from the destination counts as deleted. With
encrypted names, a long name stored as nested folders (see
[Long encrypted names](limits.md#long-encrypted-names)) leaves those folders
behind, empty: Browse does not show them, and a restore does not count them
as empty folders.

**When a run deletes nothing.** In five cases a run skips every deletion. The
copies still happen, the skip alone does not fail the run, and the reason shows
as a warning on the Jobs page and the run's page. Deletions the run had already
planned are recorded as `not deleted: mirror deletions were skipped for this
run`.

1. **Plain names on a destination that may ignore case:**
   "mirror deletions skipped: this destination may treat names that differ only
   in case as one file — use encrypted names to mirror here". The job editor and
   the API already refuse to save mirror with plain names for a WebDAV,
   SFTP or OneDrive destination; this is the run's own backstop.
2. **The scan found no files:** "mirror deletions skipped: the source scan found
   no files — check the source folder". An emptied or unmounted source deletes
   nothing.
3. **Part of the source could not be listed:** "mirror deletions skipped: part
   of the source could not be listed in this run — nothing is deleted until a
   scan is complete". This happens when a subfolder disappeared while it was
   being listed, a WebDAV server would not describe a folder or a name
   (permission denied) or sent a name the app cannot address (not UTF-8), a
   folder lies more than 64 levels deep (see
   [Names and files the app cannot copy](limits.md#names-and-files-the-app-cannot-copy)),
   or a Google Drive source has two folders of one name
   in one place. A file that only failed to copy does not block
   deletions, and neither does a link or special file an SFTP source skipped
   (mirror never deletes the copies under such a path).
4. **More than half would be deleted:** "mirror deletions skipped: N of T
   backed-up files would be deleted, more than half — check the source, then
   approve once to go ahead". A run needs your one-time approval whenever it
   would delete more than half of the job's backed-up files, counted before
   this run, with no minimum: a backup of 1 file whose file is gone needs
   approval, 2 of 4 do not, 3 of 4 do. So a wrong source folder that still
   holds files can delete as many as half of the backed-up files (rounded
   down) without approval; with previous versions on, those copies are kept
   as versions.
5. **The run's count of unchanged files does not match** (rare): "mirror
   deletions skipped: the run's record of unchanged files changed while it
   ran; nothing was deleted. Run the job again". The next run mirrors as usual.

**A cancel.** A cancel is not one of these skips and shows no mirror warning.
Deletions go 20 files at a time, so cancelling a run before its deletions start
deletes nothing, and cancelling while they run stops them within 20 files. The
run ends cancelled, not succeeded, and the deletions it did not reach show as
not deleted.

When a scan skipped a source folder named `.ecs-versions` (see
[Limits](limits.md#limits)), the run also shows "skipped a folder named
.ecs-versions: previous versions are not copied". If a mirror warning applies
too, both are shown in one line, the mirror warning first: "<mirror warning>;
also skipped a folder named .ecs-versions: previous versions are not copied".

**Approving a large deletion once.** After a run skipped for too many
deletions, the Jobs page shows **Run now and allow large deletions** next to
**Run now**. A second click, on **Delete up to N files** (N is the count that
run would have deleted), starts the run. The approval is for that exact count:

- the request carries it (`approvedCount`, with `allowLargeDeletion: true`).
  If the job's last finished run no longer skipped exactly that many
  deletions, for example because another tab or a newer run changed it, the
  app refuses with "Nothing to approve: the job's last finished run did not
  skip this many deletions as too many" (409 `nothing_to_approve`) and reloads
  the list, so you approve the count you see;
- the approved run deletes only if it would delete at most N files. If the
  source lost more in the meantime, it skips again with the new count, and you
  can approve that one;
- it applies to that one run, lifts only the size limit (the other four cases
  still apply), and is written to the audit log. Scheduled runs never carry an
  approval, and a plain **Run now** skips the deletions again. The files the skipped run would have deleted are recorded
with it as skipped deletions: the run's page lists them under **Deletions at** the
destination remote's name (tabs **Deleted**, **Skipped** and **Failed**, each with the path and the
reason, `not deleted: …`).

**Renames.** A removed file is not deleted in a run where a file of exactly the
same size (more than 0 bytes) failed to copy, because it may be that file
under a new name: its
deletion is recorded as skipped with `not deleted: a file of the same size
failed to copy in this run — it may be this file under a new name`. The first
later run without such a failure deletes it.

**One destination file, two source files.** The source of a restore can hold
one name twice, as one long name and as nested folders (see
[Names and files the app cannot copy](limits.md#names-and-files-the-app-cannot-copy));
both restore to one destination file.

When one of the two is gone from the source, the destination file is not
deleted: the deletion is recorded as skipped with
`not deleted: another file of the source is stored at this destination path`,
and the job forgets the one that is gone. When both are gone, the file is
deleted once, in that run or the next.

The run's file count shows "N deleted at the destination"; the source is never
changed. A deletion that fails counts as a
failed file and appears in the run's list of failed files; the job keeps its
record of the file, so the next run tries again. If the step that works out the
deletions answers anything unexpected, the run fails with "the run stopped:
the mirror step failed (plan)" before deleting anything.

### Previous versions

Two settings:

- **Previous versions to keep** (0 to 100; 0, the default, is off): how many
  old copies of each file to keep.
- **Delete versions older than (days)** (1 to 3650, or blank for no age
  limit): versions older than this are deleted too, even when fewer than the
  number above are kept. The days count from the run that replaced (or
  deleted) the file, not from when the old copy was written.

With versions on, before a run overwrites a destination file, or mirror
deletes one, it keeps the file that is there as a version at

```
<destination folder>/.ecs-versions/<path as stored>/<UTC time of the run>
```

`<path as stored>` is the file's path below the destination folder exactly as
it is stored there (encrypted, for a job with encrypted names), and the time is
when the run started, for example `20261111T093000123Z`, so a run keeps at most
one version of each file. A version is the old file byte for byte: a version
made by an encrypt job is an ordinary encrypted file that the offline CLI
decrypts (`storagerelay decrypt <version file> <output file>`; `storagerelay name
decrypt <path as stored>` shows the original name). On WebDAV the old file is
moved into `.ecs-versions`; on SFTP it is renamed there; on S3, Google Drive
and OneDrive it is copied there server side. Either way the provider does it:
the file never passes through the Worker. On Google Drive, versions that are
pruned (and files mirror deletes) go to the Drive trash, where they count
against your storage until the trash is emptied.

If the old file cannot be kept, the file fails with `could not keep the
previous version` (followed by a reason in brackets when there is one) and the
destination is not overwritten; the next run tries again. That includes S3
answering "not found" to the copy while the old file is still there; a mirror
deletion then fails with `not deleted: could not keep the previous version` and
deletes nothing.

Versions are pruned at the end of each run that reaches its final step (a run
that stops before it prunes nothing; a later run catches up): versions beyond
the newest N of a file, and (with a day limit) older ones, are deleted. Setting **Previous versions to keep** back to 0 stops making versions
and deletes none of the existing ones; they stay until you delete them yourself
or turn versions on again. Changing a job's destination (remote or folder),
editing the location fields of its destination remote (bucket, prefix,
endpoint, server URL, …, which also clears the job's record of backed-up
files), or deleting the job drops the app's records of its versions: the
version files
stay where they are and are never pruned, so delete them yourself if you no
longer want them.

In the app, a file's previous versions are listed and downloaded one at a time
from **Browse** (see [Previous versions in Browse](#previous-versions-in-browse)).
Many versions, or one over 1 GiB, are restored with the offline CLI's
`versions restore` (see
[Recovering a backup without the app](recovery.md#recovering-a-backup-without-the-app)).
The CLI's `restore` skips a `.ecs-versions` folder at the top of the backup
folder, and a decrypt job in the app never reads `.ecs-versions`.

## Browse, restore and verify

### Browse

**Browse** in the main menu opens a job's backup (rooted at the job's
destination folder) or any remote (rooted at its top). The Jobs and Remotes
pages link to the same views. The folder you are in is kept in the page, never
in the address bar, and folder paths travel in request bodies, never in a URL.

- **Names are shown decrypted** where they are encrypted names made with your
  key, and marked "decrypted". The Worker decrypts them while it answers; the
  storage provider still sees only the stored (encrypted) names. A name that is
  not an encrypted name of this key is shown as stored, so a folder that mixes
  both is shown as it is. No job is needed to browse a remote.
- At a job's root, the `.ecs-versions` folder is left out of the listing; on a
  bare remote it is shown and marked "previous versions".
- **Long names.** A long encrypted name stored as nested folders (see
  [Long encrypted names](limits.md#long-encrypted-names)) is shown as one
  file or folder with its real name. It is listed among the folders, near the
  top, since it sorts by its stored name, which starts with 0. Each one costs
  the Worker a listing or more, so a page may show fewer entries than usual;
  **Load more** continues.
- Names the provider cannot represent (for example two Drive items of one name)
  are listed with the reason and no action, as in the folder picker. A name
  that [Encode special names](limits.md#encode-special-names) would make copyable (an
  S3 key with an empty part, a Drive name with `/`) adds "Turn on “Encode
  special names” for this remote to copy it" while the option is off.
- **Original names are shown.** With the option on, Browse shows each name as
  the storage holds it on S3 and Google Drive (`2023/24`), and the original
  name on OneDrive (`12:30 notes.txt`, not its stored substitute); an empty S3
  name is shown as `‛`. In a job's backup with encrypted names, the decrypted
  names are shown as the job's source stores them. A download is offered
  under the app's own name for the file (a Drive file `2023/24` as
  `2023／24`), since no downloaded file can be named with `/` or with nothing.
- On Google Drive, a Google document is listed under its exported name
  (`Report.docx`), marked "exported when downloaded", with an estimated size
  (see [Limits](limits.md#limits)).
- The **Stored size** column (in a folder and in the versions lists) is the
  size the storage holds, as it lists it. An encrypted file is a little
  larger than the original (its header and a check per chunk); a download
  decrypts it, at its original size.
- A remote that must be reconnected, or whose host key changed, shows that
  instead of a listing, with a link to **Remotes**.

**Download** saves one file through the Worker, decrypted on the fly when it is
an encrypted file of this key (its name decrypted too). A file of up to 1 GiB
can be downloaded (for an encrypted file, 1 GiB of plaintext); a larger one
shows "Larger than 1 GiB: restore it with a restore job (Restore…)". The app
first asks for a download link, a sealed ticket that names nothing readable,
works only for you and expires after 120 seconds, then the browser fetches it.
The file is checked as it streams: every chunk of an encrypted file is
authenticated before its plaintext leaves the Worker, and the response carries
the exact length (a Google document's export excepted, see
[Limits](limits.md#limits)). **A failed download means discard the file**: if a chunk is
damaged, the file was replaced meanwhile, or the connection breaks, the
download stops short of its length and the browser shows it as failed (this
has not yet been checked in Chrome, Firefox or Safari); never use a partly
downloaded file. A file encrypted under another key, or one that
starts like an encrypted file but does not open, is refused with a sentence that
says why (for example that it was encrypted with another key), and offers
**Download as stored**: the stored bytes, under the stored name, never
decrypted (up to 1 GiB stored). A previous version downloaded as stored keeps
its file's stored name with the time put in before the extension (for example
`report.20261111T093000123Z.txt`).

In the backup of a job that encrypts, every file the job wrote is encrypted. A
file there that is not (it was put there by hand, or replaced at the storage)
is not offered as an ordinary download: Browse shows "Not encrypted by this
app, although this job encrypts: it may have been replaced at the storage.
Download it as stored only if you trust it." with **Download as stored**. A previous version
of such a file is refused the same way (its note says it cannot be decrypted
here) and can be downloaded as stored. Browsing the remote itself (not the job)
shows such a file as an ordinary unencrypted file.

**Restore…** (on a folder, a subfolder or a file) opens the job editor with a
new decrypt job filled in (a plain copy when the backup is not encrypted): the
browsed folder as the source, run once, mirror deletions off, no previous
versions. It never saves on its own, and there is no in-place restore: the
destination is a new folder next to the one the job backs up, on the job's
source remote, named `<backed-up folder>-restored-<YYYYMMDD-HHmm>` (your local
time). For a job that backs up a remote's whole top folder, and for a bare
remote, the destination remote is left for you to pick and the folder is
`restored-<YYYYMMDD-HHmm>`. For a job that decrypts (its backup holds plain
files and its source is the encrypted store), the destination remote is left
empty too, and the editor says "This job decrypts: the files here are plain.
Choose where to restore them; to put them back on encrypted storage, choose
Encrypt."
The editor warns when the folder you pick is inside the folder the backup job
backs up (its next run would back up the restored files too), and, on a
destination that may ignore letter case, about names differing only in case:
on OneDrive they cannot both be restored ("Names that differ only in capital
letters cannot both be restored here: the second one fails."); on WebDAV and
SFTP, where only some servers ignore case, the note is conditional ("If this
server treats capital and small letters as the same (some do), two names that
differ only in capital letters become one file: only one of them is
restored."). If you
pick a folder that already has files, a file of the same size that is not
older is kept as it is, not replaced. One file is restored as its folder plus
an include pattern of its stored name; a name the pattern cannot express (with
`*`, `?`, a comma, a control character, a leading or trailing space, or over
1024 characters, which a long encrypted name stored as nested folders reaches
from 603 UTF-8 bytes) offers restoring the folder or downloading instead. A restore
of one file still lists its whole folder tree, then copies only that file. On a
bare remote, whether to decrypt is decided from one file's header; the banner
says so, so check "What should happen to the files?" before saving.

**Decrypt jobs and stray files.** A decrypt job with encrypted names restores
only files whose names are encrypted names of your key. Anything else in the
backup folder (`.DS_Store`, `Thumbs.db`, `desktop.ini`, a README someone put
there) is a *skipped* item, "skipped: not encrypted by
this app with this key …", counted in the run's warning "skipped N files that
this app did not encrypt"; it never fails the run and is never deleted at the
destination. One exception, as in the command-line tool: beside files of your
key, a file whose name (or a folder above it) does not even have the form of an
encrypted name, but whose content starts like an encrypted file, fails instead
(the app reads its first bytes to tell), so a backup file renamed at the storage
never disappears quietly; see its row in
[Names and files the app cannot copy](limits.md#names-and-files-the-app-cannot-copy).
If the run finds files but **none** of them is an encrypted name
of this key, it fails with "none of these files was encrypted by this app with
this key: check MASTER_KEY (its fingerprint) and the job's source folder", so a
wrong key or a wrong folder never looks like success: compare the fingerprint
on the Settings page with the one you noted with the key, and check the job's
source folder. When the files themselves start like encrypted files although
their names are not encrypted names, the run fails with its own message
instead: the backup was most likely made without encrypted names, so untick
Source names are encrypted in the job. A restore to an S3, Google Drive or OneDrive remote with
[Encode special names](limits.md#encode-special-names) on gives back the original names
(an S3 key starting with `/`, a Drive name with `/`); see the table in
[Names and files the app cannot copy](limits.md#names-and-files-the-app-cannot-copy)
for every message a run can show.

### Previous versions in Browse

In a job's backup, **Versions…** on a file lists its previous versions, newest
first, with the time and stored size of each (at most 200 versions per file). Each
version is in one of these states:

- recorded by the job and stored (shown as "Stored"); it can be downloaded;
- recorded, but no longer at the destination ("Missing from storage");
- stored under `.ecs-versions` with no record, a version whose record was lost
  or dropped when the job's destination changed ("Stored (not in the job's
  records)"); it can still be downloaded;
- not checked ("Not checked"): when a file's versions folder holds more than
  three listing pages, the app stops there and says the list was cut short;
  recorded versions it did not reach show this way and can still be
  downloaded (if one is gone, the download says so);
- two stored items share that version's name, on Google Drive ("Two stored
  copies share this name: none can be picked").

A version is restored by downloading it (up to 1 GiB), under the name
`<name>.<UTC time><extension>`, for example `report.20261111T093000123Z.docx`;
nothing in the app writes a version back to storage. For many versions or one
over 1 GiB, use the offline CLI's `versions restore`. **All previous versions**
(on a job's backup) lists every version the job recorded, newest first, with a
filter for deleted files and one for replaced files, so you can find a file
that has no live copy any more.

### Verify

**Verify…** on the Jobs page checks a job's destination against what the job
recorded, without changing anything there. It runs as a run of the job (it
appears on the Run page as "Verifying", then "Verified", "Problems found: N" or
"N not verified", and in amber "Verified · N failed files in last run" or
"Verified · last run failed" when the job's last run before it failed or left
failed files, see below), so it never overlaps a backup of that job. Choose:

- **Quick**: every stored copy exists, is a file, and has the size recorded;
  for an encrypt job, its 96-byte header is read and checked (the key, the
  stated size, the stored size it implies). It proves presence and size, not
  every byte.
- **Full**: the quick checks, then every byte is read. For an encrypted copy
  every chunk is authenticated (AES-GCM), so a full verify proves the copy is
  intact and decryptable with your key. **A copy stored unencrypted (a plain or
  decrypt job) cannot be authenticated**: it is checked for presence, size and,
  in full mode, that it reads to the end at the right length.

Tick **Also check previous versions** to include the job's recorded versions.
Verify looks only at what the job copied: files a run could not copy (failed
items, Google documents that could not be exported) are listed on that run.
When the job's last run before the verify failed or left failed files, the
verify's page says so, by the rule the Jobs page uses for **Needs attention**:
its badge reads "Verified · N failed files in last run" (or "Verified · last
run failed") in amber instead of a green "Verified"; a sentence at the top of
the report ("1 file failed in the last run before this verify (today 17:41). A
file that could not be copied has no backup to verify.") links to that run
("See the run for why and what to do."), whose page lists the failed files and
offers **Retry failed**; and the figure "Failed in last run" gives the count
("Run failed" when the run failed with no failed file, "0" when nothing
failed). A verify that found problems keeps its "Problems found: N" badge, with
the sentence and the figure all the same. The last run is the job's newest
finished backup or copy run started before the verify, so an old report keeps
naming it after later runs, even once one of them has copied the file; a
cancelled run counts only when it left failed files. The Runs list shows the
same badge on a verify row when that run is among the 50 most recent runs it
shows (of all jobs); otherwise the row reads "Verified" while the verify's own
page reads amber. The Jobs page's verify line ("Verified today 08:30 · 1 failed
file in last run") follows the job's latest finished run now, so it clears as
soon as a run copies the file. Two limits: the count is that run's failed
items, so on a mirror job it includes deletions that failed; and the page
claims nothing (the figure reads "—" and the badge "Verified") when the job had
no finished run before the verify, once that run has left the history (5 copy
runs are kept per job, see [Limits](limits.md#limits)), and while the
page has not been able to look it up (it tries again after 2, 4 and 8 seconds,
and whenever the verify's status changes).

A problem is one line in the report (`missing at the destination`, `damaged: its
content failed the check`, `encrypted under another master key`, …); "not
verified" means a copy could not be read, changed while it was checked, or is
too large for this storage, not that it is damaged. A destination that cannot
be read at all ends the run failed ("the destination could not be read: nothing
was verified", "the verify step kept failing"), never as thousands of damaged
files; refused credentials end it with "destination refused access — reconnect
the remote". A storage that refuses every object of a page one by one
(HTTP 403 about the objects, not the account) ends it with "the destination
refused access to the objects being checked (HTTP 403)"; a single refused
object is "not verified". With a wrong S3 secret key, S3 refuses each `HEAD`
with a 403 that names no reason, so on a page of a single object (an object
over 1 GiB in a full verify, or the only object of a page) each is recorded
"not verified" instead of the run ending with "reconnect"; a page of several
objects ends the run with the 403 message above. Only the first 1,000 findings (problems and
"not verified" together) are listed; the run then carries the warning "more than 1,000
findings: only the first are listed".

A verify holds the job's one run slot. A scheduled backup that comes due while
it runs is started at the next 5-minute schedule check after the verify ends,
provided that check comes less than 60 minutes after the backup's scheduled
time; otherwise that occurrence is skipped. The dialog says so ("Scheduled
backups wait while this runs: one that comes due during the verify starts at the
next schedule check after it ends, if that is less than an hour after its time;
otherwise that one is skipped.") and shows the next scheduled time. Problems
found by a job's latest finished verify raise the Jobs page's **Needs
attention** tile, and stay there while a new verify of that job runs (failures
of the latest finished backup run stay counted the same way while a new backup
runs). **A full verify downloads every byte of the backup** from the
destination: your provider bills it as downloads (egress), and it takes as long
as reading that much data through the Worker.

**Progress moves in jumps.** A verify checks the stored files in batches and
adds a batch to the count only when all of it is done: 200 files at a time in a
quick verify, up to 50 files or 1 GiB at a time in a full one. The verify's page
therefore shows "0 / N" until the first batch is done, and says so: "Checking
the first 200 files. The count appears when they are done; on a slow remote this
can take a few minutes." After that it says that the count moves a batch at a
time ("Files are checked 200 at a time, so the count moves in jumps."), and how
long a batch takes on this remote, measured from this run ("Files are checked
200 at a time. On this remote a batch takes about 1 min 45 s (about 0.5 s a
file), so the count moves in jumps."), once five batches are counted, or sooner
if the page was open and visible when a batch landed. A batch time the page did
not watch land is the average of the whole run so far, and can read a little
long: up to a fifth after five batches, less as the run goes on (longer if the
run had to wait for the remote and retry). The time left of a quick verify
is the average of the whole run so far, not of the last seconds; right after
you open the page, or come back to its tab, it can read too long (up to about
double just after the first batch, less as the run goes on) until the next
batch lands. A full verify's time left uses the pace of the kind of file still
to check: small files at the pace of the batches of small files the page saw
finish (or of the whole run, when only small files were checked so far), large
files at the whole run's pace per byte; until that pace is known it shows
none. A backup or copy run's Speed and, until the page has seen files finish a
minute apart, its time left are measured over the last 30 seconds (see
[Progress, speed and time left](#progress-speed-and-time-left)).

**After a verify finds damage.** The verify run's page says "The next run of
this job copies again, from the source, each current copy listed here as
missing or damaged." The verify marks those copies in the job's records, and
the next run of the job (scheduled or started by hand) copies each such file
again from the source instead of skipping it as unchanged; a copy that fails
stays marked for the run after. This covers the current copy of a file reported with
one of these problems: `missing at the destination`, `the stored size is not
the size recorded for this copy`, `not an encrypted file of this app, or its
header is damaged`, `encrypted under another master key` (copied again under
the key in use), `damaged: its content failed the check` and `its header
states another size than the source file had`. The next run does not repair:

- `a folder is where the stored file should be` (a copy never replaces or
  deletes a folder) or `not the stored copy: an exported document or an item
  with no file`: clear those at the storage;
- a damaged previous version: a version cannot be made again; it stays until
  pruning removes it;
- a copy reported "not verified": nothing was learned about it, so it is not
  copied again (verify again later);
- a damaged copy whose source file is gone, renamed or now left out by the
  job's include or exclude patterns: there is nothing to copy it from. It stays
  a problem in every verify until the file is back in the source (the next run
  then copies it) or mirror deletions remove the copy (see what
  [mirror deletions](#mirror-deletions) never touch).

**Needs attention** clears when a later verify of the job finds no damaged
copy, so verify again after the repair run. On a job that keeps previous
versions, the damaged copy the repair replaces is kept as a previous version,
as for any replaced file (a missing copy leaves none): it takes one of that
file's version slots, is listed under **Versions…**, and a verify with **Also
check previous versions** can report it as damaged until pruning removes it, so
**Needs attention** can stay raised for such a verify.

**After changing a job's source or destination** (or a remote's location
fields, such as an S3 endpoint or bucket, a WebDAV address or an SFTP host),
run a **full** verify again: such an edit clears what the job recorded, and the
repair marks of an earlier verify go with it (see "An edit that clears a job's
record also drops its repair marks" under
[Limits](limits.md#limits)).

## Settings export and import

**Settings** → **Export** saves a JSON file with your remotes and jobs, without
any secret: no password, secret access key, private key or passphrase, client
secret, app secret or token, and for Google Drive, OneDrive, Dropbox and pCloud no
account or drive id. It does hold what is not secret: endpoints, hosts, bucket
and folder names, user names, the S3 access key ID, the SFTP host key's
fingerprint and type, the key fingerprint, for Google Drive and OneDrive the client ID,
the tenant, the drive type and the account name, and for Dropbox the app key,
the account name and, for a team account, that it is one, and for pCloud the client ID, the
account name and the region. Keep the file private all the same: it
describes where your data is. **Import** shows a plan first (which remotes are present, present
but different, or missing; which jobs would be created, are already there, have
a name taken, or are blocked by a missing remote), and imports only after you
confirm. Import creates jobs only: it never creates or changes a remote, and
never changes an existing job. Imported jobs are switched off and have mirror
deletions off: review and enable them. A missing remote is added from a form
filled in from the file ("Add this remote…"), where you enter its credentials;
a Google Drive, OneDrive, Dropbox or pCloud remote through **Connect**, where you paste
the client secret (for Dropbox the app secret) and sign in. When its client ID
or app key (and for OneDrive its tenant) is the app of a remote you already have, **Connect** uses that app and you
only sign in, with no secret to paste. Then choose the file again to import
the jobs that use it. Remotes are matched by name: a job uses the remote of that name as it
is here, also when the plan marks it as different, so check those. The plan
also says when the file comes from a deployment with another encryption key.
For an SFTP remote the host key is fetched and confirmed again; the file's
fingerprint is only compared with it. A job's **Email me when this job
finishes** box is in the file and is imported as it is there (a file without
it reads as unticked); the notification addresses are not in the
file. **Settings** also shows the app version.
