# Limits

Part of the StorageRelay documentation: back to the [README](../README.md).

- [Names and files the app cannot copy](#names-and-files-the-app-cannot-copy)
  - [Long encrypted names](#long-encrypted-names)
- [Encode special names](#encode-special-names)
- [SFTP](#sftp)
  - [A server that takes whole files only](#a-server-that-takes-whole-files-only)
- [Google Drive and OneDrive](#google-drive-and-onedrive)
- [Dropbox](#dropbox)

Run one copy of StorageRelay in each Cloudflare account. A second copy takes over the first
copy's background runs, unless you give it another workflow name in `wrangler.jsonc`.

- **One hour per transfer step.** Small files are copied in batches (up to 50
  files or 1 GiB), and each batch must finish within an hour. Large files
  going to S3-compatible storage are uploaded in parts, each its own step, so
  they are not affected. **WebDAV destinations have no multipart upload**: each
  file, at most 96 MiB (next item), goes up in a single request, which must
  finish within that hour. A file that takes longer to upload to WebDAV (a very
  slow server) never arrives: every attempt runs out of time, the file fails
  after the step's retries, and the same happens on every run.
- **A file alone in its step has 50 minutes, on every destination.** A file
  sent in one write that is alone in its step (a file over 1 GiB always is; a
  smaller one when it is the only one left in its batch) must finish within 50
  minutes of that hour. If it does not, the step tries it again; after two such
  tries in one run the file fails, and the next run tries it again. On a
  destination that takes large files in parts, its message advises a part size
  below the file's size, so that it is sent in parts, or a faster link; on
  WebDAV, or SFTP set to take whole files only, a faster link or a destination
  that takes parts. Both messages are in
  [Names and files the app cannot copy](#names-and-files-the-app-cannot-copy).
- **A part that crawls is stopped within minutes.** A file larger than the
  job's part size goes up in parts, each in its own step. From three minutes
  after the destination began to take a part, the app checks every half
  minute whether the rest of the part can still arrive before the part's
  deadline (the destination's own for an upload, where it has one, or the end
  of the step's hour, whichever comes first) without coming more than four
  times faster than the part has come so far. If it cannot, the app stops the
  part and the step tries it again. A part that arrives at a steady pace and
  finishes in time is never stopped. After three such tries of one file in a
  run, or when such a try was the step's last, the file fails with a message
  that says whether the source or the destination was slow, and the next run
  tries it again. Both messages are in
  [Names and files the app cannot copy](#names-and-files-the-app-cannot-copy).
- **Many small files take time, whatever your bandwidth.** Each file costs a
  few requests; at most 6 small files (up to 4 MiB) are copied at once (3 with
  Google Drive, 4 to SFTP or OneDrive or from Dropbox or pCloud, **Parallel
  transfers** to Dropbox), and files over 4 MiB **Parallel transfers** (1 to
  3) at a time. OneDrive to Koofr copied about 82 files a minute, S3 to
  Dropbox about 64. A deploy does not change a run already in progress. See
  [How long a run takes](using.md#how-long-a-run-takes).
- **A WebDAV file can be at most 96 MiB.** There is no standard way to upload
  a WebDAV file in pieces, so each file is sent in one `PUT` request, and
  Cloudflare, which runs the app, limits each request body a Worker's run sends
  to 100 MiB
  ([Cloudflare's limits](https://developers.cloudflare.com/durable-objects/platform/limits/#outbound-http-request-body-size),
  "Outbound HTTP request body size"). The app therefore refuses a WebDAV file
  whose stored form is over 100,664,928 bytes (an encrypted file of 96 MiB)
  before it sends anything: the file fails, on every run, with a message that
  names both limits (see
  [Names and files the app cannot copy](#names-and-files-the-app-cannot-copy)),
  while the rest of the run goes on. Back such a file up with a job to an
  S3-compatible, Google Drive, OneDrive, Dropbox or pCloud destination, which
  take a large file in pieces, or leave it out with an exclude pattern. Cloudflare can raise the
  limit for an account on request, but the app always uses 96 MiB. The
  WebDAV remote form says so under its fields ("Largest file it can receive:
  96 MiB …"). A WebDAV server, or a proxy in front of it, with a lower request
  limit of its own still refuses a smaller file with HTTP 413: that file fails with "not
  copied: the destination server refused the file as too large …"; raise the
  limit if you run the server, or use the same ways round it.
- **At most 96 MiB per request to S3-compatible storage and Dropbox.** The same
  Cloudflare limit applies there and to pCloud: a single upload and each part of
  a multipart upload (on Dropbox, an upload session; on pCloud, an upload) are
  at most 96 MiB, whatever the job's
  part size (the job form says so under **Part size for big files** when a
  larger size is chosen for such a destination). A larger file goes up in parts
  of the job's part size or 96 MiB, whichever is smaller, each its own step: a
  1 GiB file is 11 parts at the default part size of 256 MiB. The largest file
  is 10,000 parts of 96 MiB, about 937 GiB. Measured on Dropbox: a 5 GiB file in
  54 parts in about 4 minutes, about 22 MB/s (from DigitalOcean Spaces).
  Google Drive and OneDrive send a file in requests of their own of 8 and
  10 MiB, and SFTP sends no HTTP request, so the job's part size applies to
  them in full.
- **CPU time per step.** Each step may use at most 5 minutes of CPU time
  (`cpu_ms` 300000 in `wrangler.jsonc`), and encrypting and streaming a file
  costs CPU time for every byte. A file sent to WebDAV is copied in one step,
  but it is at most 96 MiB (above); a larger file goes, to the destination
  types that take one, in parts, and each part is its own step that can be
  retried on its own.
- **Storage hosts must be public.** An S3 endpoint, a WebDAV address and an
  SFTP host must name a public host. Private, loopback, link-local, CGNAT and
  documentation addresses, and the other addresses that are not routed on the
  internet, are refused in every spelling (`https://10.0.0.5`,
  `https://2130706433`, `https://[::ffff:127.0.0.1]`), and so are local names:
  `localhost`, names ending in `.localhost`, `.local`, `.internal`, `.lan` or
  `.home.arpa`, and any name without a dot. A host name with `_` in a label, or
  one that ends in a dot, is refused as not a host name. Saving such a remote
  is refused (`must use a public host — …`), and a stored remote with such an
  address fails **Test** and Browse ("the remote's host is
  not one this app may connect to …") and every run, sending nothing, until
  you edit it. The app does not look names up: a name that resolves to a
  private address (also
  one of the names it does not know as local, such as `.localdomain`,
  `.intranet`, `.corp`, `.home` or `.private`) is for the Cloudflare platform
  to refuse when the Worker connects. Only the local preview, with
  `ALLOW_LOCAL_HTTP=true`, lets exactly `localhost` and `127.0.0.1` through.
- **Large files from Google Drive, OneDrive, Dropbox or pCloud need a steady connection.** A
  large file is sent in parts. When one part fails at the destination with an
  error that outlasts the app's own retries, the part is tried again, and the
  app may encrypt that part again under the same key only when the source can
  prove, in the same request as the read, that the bytes are the ones read
  before. Google Drive, OneDrive and pCloud cannot (they check a file's checksum
  in one request and send its bytes in the next), and the app does not rely on
  Dropbox's check in the same answer, so such a retry starts the whole
  file again under a fresh key. A file may start again 10 times in one run;
  after that it fails "upload kept restarting …" and the next run starts it
  again. Each restart sends the file's parts again, so a very large file over
  a connection that keeps failing costs up to ten times its upload in one run.
  The same holds for an S3-compatible source whose ETags do not look like an
  MD5 (for example a gateway with its own ETag scheme).
- **S3 sources: what a retried part relies on.** A retried part from an
  S3-compatible source is encrypted again under the same key only after the
  store confirmed, in the read itself, that the object still has the ETag
  recorded (an MD5 of the content). This assumes the store changes the ETag
  whenever the object's bytes change; some gateways in front of a file system
  keep the old ETag when a file is changed outside them. MD5 is also not
  collision-resistant: someone who controls the source object can craft a
  replacement with the same ETag, the same size and the same modification
  second, which a retried part would not notice. The result would be the
  nonce reuse [docs/FORMAT.md](FORMAT.md) §9.3 warns of, for that part of
  that one file. Objects encrypted with SSE-KMS or SSE-C have ETags of the
  same shape that are not an MD5 of the content: their parts are encrypted
  again like any other, and the rule then rests on such an ETag changing on
  every write.
- **A Google Drive or OneDrive request that gets no answer within 2 minutes**
  (5 minutes for a piece of an upload) is given up and tried again; once a
  Drive or OneDrive answer has started arriving, its body is not cut. A token
  request gets 30 seconds in all, its answer's body included.
- **A transfer step that overruns its hour.** It is not yet known whether the
  platform stops a step attempt that ran out of its hour before it starts the
  retry. The app assumes it may not, and keeps two attempts of one step from
  writing the same temporary file, and lets only the attempt that holds a
  file record it. What remains, on every
  destination (SFTP, WebDAV, S3-compatible, Google Drive, OneDrive, Dropbox, pCloud): a copy
  written by such a step may be an older complete copy of the file (never a mix
  of two) until the source changes again; on an SFTP server without atomic
  rename (`posix-rename@openssh.com`) such a step can, in rare cases, leave the
  file missing although the run recorded it, which a full verify finds; and an
  `.ecs-tmp-…` file can be left in the destination folder (delete it only
  while no run of the job is active; on SFTP look at it first, it may be the
  previous copy). All of this needs a step that ran over its hour.
- **Names holding a NUL character or an invalid UTF-16 sequence** (an
  unpaired surrogate; a broken or hostile listing can produce both) are not
  copied: each is a failed item ("not copied: the name has an empty, . or ..
  part, or a character no path can hold …") on every run until it is renamed
  or left out. It is recorded under the name with each such
  character replaced by `�` (U+FFFD); if a real file of that exact name sits in
  the same folder, it can show as failed under that name for the run instead
  of being copied (never deleted). Browse's folder listing of a remote still
  shows such names, for display only: they never reach a job's records or a
  transfer.
- **Providers:** S3-compatible, WebDAV, SFTP, Google Drive, OneDrive, Dropbox
  and pCloud, all in **beta**: see [What has been tested](tested.md#what-has-been-tested)
  for what has run on a real account. The limits of SFTP, Google Drive,
  OneDrive and Dropbox are below: [SFTP](#sftp),
  [Google Drive and OneDrive](#google-drive-and-onedrive), [Dropbox](#dropbox);
  pCloud's are in its guide, [pCloud storage](providers/pcloud.md).
- **A previous version is restored in the app only by download, up to
  1 GiB.** Many versions, or a larger one, need the offline CLI's
  `versions restore`.
- **No in-place restore.** **Restore…** always proposes a new folder; there is
  no switch to restore over the original files. If you pick a folder that
  already has files, a same-size file that is not older is kept, not replaced
  (even if it is damaged), so restore into an empty folder.
- **Names that differ only in case, restored to WebDAV or SFTP.** The app
  does not test whether such a server tells capital and small letters apart
  (servers on macOS and Windows usually do not), so the restore banner's note
  is conditional: "If this server treats capital and small letters as the same
  (some do), two names that differ only in capital letters become one file:
  only one of them is restored." The run itself never lets one replace the
  other: it copies one of them and fails the other with "not copied: the name
  differs only in upper/lower case …" (see
  [Names and files the app cannot copy](#names-and-files-the-app-cannot-copy)).
  On OneDrive and Dropbox the second one fails as well (see
  [Google Drive and OneDrive](#google-drive-and-onedrive) and [Dropbox](#dropbox)).
- **Names that differ in the dots or spaces at their end, on WebDAV or SFTP.**
  A server on Windows takes them for one file, so on every such destination
  the app copies one and fails the other.
- A new file also fails when the job still holds the copy of a deleted file
  under the other name. Rename the one that fails.
- **No scheduled verify.** A verify is started by hand from the Jobs page.
- **Damage a verify finds is repaired by the job's next run, not at once**,
  and only for the cases listed under [Verify](using.md#verify) ("After a verify finds
  damage").
- **A repair on WebDAV or SFTP with previous versions on** first moves the
  damaged copy into `.ecs-versions`, and the app drops its record of the file
  (and so the repair mark) just before that. If creating the version folder or
  the move fails, the next run copies the file as a new one, except when the
  job has no other record at all: then it may adopt the damaged copy (adoption
  checks the size, age and header, not every byte) until a later full verify
  reports it again.
- **An edit that clears a job's record also drops its repair marks**: a new
  source remote or folder for the job (same destination), or an edit of a
  remote's location fields. The next run then adopts the copies already at the
  destination (see "First run on a destination that already has files" below),
  so a copy whose content is damaged but whose size and header are right is
  adopted again until a later full verify reports it. After such an edit, run
  a full verify again.
- **A run that meets an expired or revoked Google Drive, OneDrive, Dropbox or
  pCloud access while it runs fails**, and is emailed as a failed run when notifications are on; it does
  not wait for the reconnect. A scheduled occurrence skipped because a remote
  needed a reconnect is not run later; the job runs at its next scheduled time
  (see [Email notifications](notifications.md#email-notifications)).
- **A verify longer than the 60-minute catch-up window can still skip a
  scheduled backup.** A backup that comes due during a verify starts at the
  first 5-minute schedule check after the verify ends, but only if that check
  is less than 60 minutes after its scheduled time; after that, that
  occurrence is skipped.
- **An object over 1 GiB is verified in ranged reads.** Every provider type
  the app has today reads ranges; on storage without ranged reads such an
  object would be reported "not verified: too large for this storage".
- **History keeps 5 transfer runs (backups or copies) and 5 verify runs per
  job**, counted apart, so verifying never pushes a backup's file list out.
  Only the 2 newest transfer runs keep their whole file list; a verify run
  keeps its whole report (see "History is kept for a while" below).
- **Verify does not notice two copies swapped with each other** (or a copy
  replaced by an older copy of itself) by someone who can write to your
  storage: each copy is still a valid encrypted file of your key (see
  [docs/FORMAT.md](FORMAT.md) §9.2). Verify compares each header's stated
  size and the stored size with what the job recorded, which narrows this to
  copies of the same size.
- **A download link lives 120 seconds.** Start the download again if it
  expired. Until then the same link works again for the same signed-in address
  (it is part of the address, so it is in the browser's history); nobody else
  can use it.
- **Settings import creates jobs only.** Remotes are added by hand from a
  pre-filled form, with their credentials, and the file is imported again.
  A remote of a type the app does not know makes the whole file refused.
  A file is at most 1 MiB, 200 remotes and 1000 jobs; a deployment larger than
  that cannot be exported in one file (`the settings are too large for one
  file: …`).
- **Downloads from SFTP and WebDAV have no "file changed" check.** On S3,
  Google Drive, OneDrive and Dropbox a file replaced between the download link and the
  download is refused before any byte is sent ("the file changed since the
  download started — start it again"). SFTP and WebDAV give no validator: a
  replaced encrypted file fails while it streams (its length or a chunk's
  check), but a plain file replaced by another of the same size is sent as it
  is now.
- **An empty S3 folder that is only a `dir/` marker** answers "not found" in
  Browse; a folder with any file in it is a folder.
- **Browse on WebDAV and SFTP** lists the whole folder again, and decrypts its
  names again, for every page of 200 entries ("Load more").
- **A path that is not there** costs one extra listing request (the app checks
  whether it is a folder of an S3-style store before it answers "not found").
- **A file's versions list reads at most three listing pages** of its versions
  folder; past that the list is cut short and the remaining versions show as
  "not checked".
- **Previous versions are off by default.** Until you turn them on for a job,
  a changed file replaces its backup on the next run, so a corrupted or
  ransomware-encrypted source file overwrites a good backup. Turn on
  [previous versions](using.md#previous-versions), or your destination's own
  versioning (S3, R2 or B2 bucket versioning, pCloud Rewind), or both.
- **With versions on, every overwrite keeps what was there.** Before a run
  writes a file, it looks at the destination path and keeps any file it finds,
  also one the job did not write (for example after a job's history was
  cleared). That costs one extra look-up request per copied file (two on
  WebDAV), plus the copy or move when a file is there.
- **Switching versions off deletes nothing.** With **Previous versions to
  keep** at 0, no versions are made and none are pruned, not even by age.
- **Empty folders stay under `.ecs-versions`** after their versions are pruned.
- **`.ecs-versions` is a reserved folder name.** At the destination it holds
  the versions and is never scanned, copied or mirrored. In a source, a folder
  named exactly `.ecs-versions` is skipped at any depth, with no item; the run
  succeeds and shows the warning "skipped a folder named .ecs-versions:
  previous versions are not copied" (a migrate job copying a backup therefore
  leaves its versions behind). A job whose source folder is itself inside one
  is scanned normally. A folder whose name differs from it only by case, Unicode form or
  trailing dots or spaces (`.ECS-Versions`, `.ecs-versions.`) is not scanned
  and shows as a failed item ("not copied: the name .ecs-versions (in any
  spelling a server may fold to it) is reserved …"), and so does a file that
  would be stored under such a name at the top of the destination folder. A job's destination folder cannot be
  inside a `.ecs-versions` folder or one of those variants
  (`dstPath: must not be inside .ecs-versions`).
- **A version's path must fit the destination.** With versions on, a file whose
  version path would be too long fails with "not copied: with previous
  versions kept, the old copy's path inside .ecs-versions would be longer
  than this destination allows …".
- **Large previous versions on S3 and Dropbox.** An old object over 5 GiB is
  copied on S3 in 1 GiB parts, four at a time, inside one step. One over
  100 GiB is not copied at all, on S3 or Dropbox: the file fails with "not
  copied: the copy already at the destination is over 100 GiB, too large to
  keep as a previous version on S3 …" (the same text on Dropbox) and is not
  overwritten.
- **A failed upload on S3 can leave one redundant version.** S3 keeps the old
  object in place until the new one is written, so the version is copied just
  before the upload. If the upload then fails, the version exists while the
  old object is still live. Later runs do not copy that same object again.
- **With versions off, mirror deletions are permanent.** A file mirror deletes
  is gone from the destination (unless the destination's own versioning or
  trash keeps it).
- **Mirror deletions with plain names are not available on WebDAV, SFTP,
  OneDrive or Dropbox destinations.** Such a destination may treat
  `Report.txt` and `report.txt` as one file, so renaming a file by case only
  would delete the only copy. Plain-name mirror is allowed only on a
  destination type known to keep names that differ in case apart
  (S3-compatible storage, Google Drive, pCloud); on WebDAV, SFTP, OneDrive and
  Dropbox, mirror needs an encrypt job with encrypted names. A later version
  may test a server for case-sensitive names and allow plain-name mirror where
  it passes.
- **Renamed files during mirror.** A removed file is not deleted in a run where
  a file of exactly the same size (more than 0 bytes) failed to copy (it may be
  the same file under a new name); the first later run without such a failure
  deletes it. Empty files are never deferred this way.
- **Large deletions need approval above half, with no minimum.** A run that
  would delete more than half of the job's backed-up files needs the one-time
  approval, for that exact count. The count is the files the job had backed up
  before the run, so files the same run copied never raise it. As many as half
  of the backed-up files (rounded down) can go without approval, so a wrong
  but non-empty source folder can still delete that many in one run. The
  approval is tied to the count only: if the job is edited between the run
  that asked and the approval (in another tab or on another device), the
  approved run deletes up to that many files under
  the job's new settings.
- **Include and exclude patterns with many wildcards can be slow.** A pattern
  with many `*` (such as `*a*a*a*a*a*a*a*a*a*a*b`) matched against long names
  can use up a step's CPU time, and the run then fails. Keep patterns to a few
  wildcards.
- **A source subfolder that lists as empty is not a failed scan.** If a
  subfolder answers with an empty listing (for example a network share that is
  not mounted), its files look removed. With mirror on, they are deleted when
  they are at most half of the backup; only more than half needs approval.
- **The day limit also removes the last copy of a mirror-deleted file.** A
  file mirror deleted lives on only as its versions; once they are older than
  **Delete versions older than (days)**, they are pruned and the file is gone.
- **Every S3-compatible store is assumed to keep names that differ only in
  case apart.** Plain-name mirror is allowed on all of them; on a store that
  ignores case, use encrypted names.
- **A failed upload on WebDAV with versions on can leave the path empty until
  the next run.** On WebDAV the new file is uploaded to a temporary name, the
  old file is then moved into `.ecs-versions` and the job's record of it is
  dropped, and only then is the new file moved into place. If that last move
  fails, the original path holds no file until a later run copies it again,
  and the only copy of the old file is the one in `.ecs-versions`.
- **What blocks mirror deletions and what does not.** A folder the source
  cannot list (deleted during the run, or permission denied on WebDAV) blocks
  all of that run's deletions. A file that fails to copy does not: it only
  defers the deletion of removed files of its own size.
- **Two jobs writing one folder** (also through two remotes that reach the same
  bucket or server folder) can delete each other's files with mirror on: each
  job deletes a path it recorded once that file is gone from its own source,
  even if the other job wrote a file of the same size at that path since. Do
  not share a destination folder between jobs. A new job's destination folder
  starts as a folder named after the job (characters some storage types
  refuse become `-`) and follows the name until you change the folder; you
  can type another or empty it (empty is the top of the remote). The job
  editor warns, and saves all the same, when the destination is the top of
  the remote or the same folder of the same remote another job writes to (a
  folder inside another job's folder is not detected). A job whose source and
  destination are on one remote, one folder inside the other, is refused. On a
  WebDAV, SFTP, OneDrive or Dropbox remote the two folders are compared without
  regard to letter case or to how an accented letter is stored, so `Photos` and
  `photos/backup` count as one folder inside the other: OneDrive and Dropbox
  always treat such names as one, a WebDAV or SFTP server may or may not, and
  the app cannot tell. On S3-type storage, Google Drive and pCloud, which keep
  such names apart, the folders are compared exactly as written.
- **A lost "upload complete" answer on S3.** If S3 finished a multipart upload
  but its answer was lost, the next attempt compares the object now at the
  destination with the parts it sent (the standard multipart ETag and the
  size) and, if they match, records the file as done. This relies on the
  store computing that standard ETag; on one that does not (objects encrypted
  with SSE-KMS or SSE-C, or a store with its own scheme), the file fails with
  `the destination no longer has this upload (it may have completed without
  being recorded) — the next run uploads the file again`, and the next run
  copies it again. With versions on, that next run keeps the object already
  there as a version, which can push an older real version out with
  **Previous versions to keep** at 1, so keep at least 2 there.
- **A source change during a retried completion.** If a multipart upload's
  completion is retried after it landed and the source file changed in
  between, the file fails as "source changed" with the new object at the
  destination but not recorded; the next run copies it again.
- **An interrupted WebDAV move can leave an unlisted version.** If a run moves
  an old file into `.ecs-versions` and then stops for good before recording
  it, that version file stays there, and the app never lists or prunes it.
- **Schedules** are checked every 5 minutes, so a job starts up to 5 minutes
  after its time. If the Worker could not run for a while, a missed time is
  caught up only if it was within the last 60 minutes; older ones are skipped
  rather than run in a burst.
- **Platform limits:** each Workflow step may use up to 5 minutes of CPU time
  (`limits.cpu_ms` 300000); a run's Workflow allows 25,000 steps and
  10,000,000 subrequests (`limits.steps`, `limits.subrequests`), and a long
  run continues in a fresh Workflow instance before reaching either.
- **History is kept for a while, not forever.** Each job keeps its 5 most
  recent copy runs (backups or copies) and its 5 most recent verify runs.
  The 2 newest copy runs keep the whole file list (a run still going counts
  as one of the 2). An older one keeps the files it copied, the files that
  failed and its deletions; skipped files and files it did not reach are not
  listed for older runs, and its figures and warning still count them. Its
  page says so under the figures. Unchanged files are counted, never listed,
  on any run. Verify reports are kept
  whole. A run that was cancelled or could not start counts as one of the 5.
  Older finished runs are deleted with their file lists, and the audit
  log keeps 90 days. A run that was removed this way opens as "Run not
  found". Cleanup never touches a running run, what the app remembers about
  your backed-up files, or the record of previous versions.

  Every 5 minutes, after starting the jobs that are due, the app spends up to
  about 10 seconds deleting old history in chunks. Each delete in a chunk
  removes at most 1,000 rows, so a chunk removes at most 3,000 file-list
  rows, and by design a tick at most 600,000. On one test database a chunk
  took about 0.45 seconds, so a tick ran 21 to 25 chunks and removed about
  40,000 to 70,000 file-list rows: about 12 to 20 million a day, more than
  even 200,000 files copied every hour add (4.8 million a day; that many
  copies would be costly in D1 rows written, see [D1 rows written](cost.md#d1-rows-written)).
  Under this rule, that database (994,263 file-list rows, 1.28 GB) was
  cleaned up in about an hour, and its Size fell tick by tick to 0.66 GB: D1
  gave the space back after the deletes. Each deleted file-list row freed
  about 1.1 KB there. With this rule a job run every day, with few files
  changed between runs, holds only the file-list rows of what its 5 kept runs
  copied, failed on or deleted, beside its index, against D1's 10 GB per
  database.
- **A folder listing is at most about 32 MiB.** WebDAV lists a folder in one
  response. A single folder too big for that (roughly 50,000 entries or
  more) fails the run with "webdav PROPFIND response is too large". The limit
  is approximate: a listing close to it with many non-Latin names can run out
  of memory instead. Split such folders into subfolders. Tested on a real
  account up to 16,332 files in one folder (Koofr): the next run checked them
  in one step of 4.7 s.
- **First run on a destination that already has files.** When a job has no
  history yet (its first run, a re-created job, or an edit that clears its
  history), a destination file is trusted as the backup of a source file if
  it has the expected size and is not older than the source. For encrypt jobs
  its header must also open under your key. Plain and decrypt jobs check size
  and age only, and when either side does not report a modification time,
  size alone decides. The age test compares times set by two different
  servers, so a destination whose clock runs ahead can make an older copy
  look recent enough. Two encrypt jobs writing the same destination folder
  can take each other's same-size files.
- **A destination whose folder listing leaves out names it still serves.**
  Such a first run reads the job's destination folder from one listing instead
  of asking for each file (see [How long a run takes](using.md#how-long-a-run-takes)).
  A server that hides some names in its listings (names starting with a dot,
  on some servers) or lists a name without the dots or spaces it ends with
  (some Windows servers) makes the run copy a file directly in that folder, or
  in a subfolder of such a name, again instead of adopting the copy already
  there, which checking the file on its own would have found. The copy there
  is replaced (or kept as a previous version when the job keeps them).
- **Backup runs do not look at the destination again.** After a file is
  backed up, later runs skip it as long as the source has not changed. A
  destination file deleted or replaced outside the app (a lifecycle rule, a
  manual delete) is not noticed by a backup run: run [Verify](using.md#verify) to find
  it. Verify marks a copy it finds missing or damaged, and the job's next run
  copies it again (see "After a verify finds damage" under [Verify](using.md#verify)).
- **Case-insensitive destinations.** Two source files whose names differ only
  by case or Unicode form (`A.txt` and `a.txt`) would become one file on a
  WebDAV or SFTP server that ignores case. With plain names to WebDAV, SFTP,
  OneDrive or Dropbox, the app copies one of them and fails the others with a message
  that names the other file; see
  [Names and files the app cannot copy](#names-and-files-the-app-cannot-copy).
- **Names with `\` are not sent to WebDAV or SFTP.** A server on Windows may
  treat `\` as a folder separator, so with plain names such files fail with
  "not copied: the name contains \ and this destination cannot hold it in a
  name …". Encrypted names never hold `\`.
- **A folder that disappears during a run** (or that the server lists but
  cannot open) is reported as a failed item `folder/` ("folder not scanned,
  nothing inside was copied: it was listed but could not be opened …"), so
  the run ends "Succeeded with errors" (or failed, with "Mark the run failed
  if any file fails" on) instead of silently leaving it out.
- **Large files from WebDAV sources restart from zero** after any
  interruption: WebDAV gives no way to prove that the file did not change, so
  a retried part is never encrypted again under the same key and nonce. After
  three restarts the file fails.
- **S3 objects stored with `Content-Encoding: gzip` or `br`** cannot be
  copied: the Worker decompresses them on download, so they fail as "source
  changed".
- **Abandoned multipart uploads.** If a run stops without finishing (the
  Worker was stopped, a deploy replaced it), the next run of the same job
  aborts the uploads and temporary files it left. As a safety net, add a
  lifecycle rule that aborts incomplete multipart uploads after 7 days on S3,
  R2 and B2 buckets the app writes to (see
  [docs/providers/s3.md](providers/s3.md#abandoned-uploads)); apply it to
  the whole bucket, or to a prefix that holds the job's folder (keys under a
  folder with an empty name, `out//…`, still start with `out/`). One abandoned
  upload of a large file can hold up to 10,000 parts of 96 MiB (about
  937 GiB), a lot of storage until the rule removes it. The
  multipart copy of a previous version over 5 GiB that a crash interrupts is
  never aborted by the app: only that rule removes it. The clean-up at the
  start of a run stops after 60 seconds; what it did not reach is retried by
  later runs until the stopped run leaves the history (after 5 further copy
  runs of the job). After that the lifecycle rule removes an upload, and a
  temporary file stays until you delete it. A Dropbox upload session left
  unfinished needs no rule: Dropbox has no request to drop one, and it ends by
  itself after 7 days (the unfinished part of a cancelled run did not count
  against the account's space when measured). A pCloud upload left unfinished
  is deleted by a cancel; one left otherwise pCloud removes 10 days after it
  was last used (its support, 2026-12-08).

## Names and files the app cannot copy

Every file the app does not copy shows on the run's page with a message that
says what is wrong, why, and what you can do; the run's list links here. A
failed file makes the run "Succeeded with errors" (or "Failed" with **Mark the
run failed if any file fails** on) and is tried again by every later run,
**Retry failed** included, so a refusal for a name comes back until the name or
a setting changes. A *skipped* item is not a failure. A message about a folder
is shown on a placeholder item `folder/`: nothing under that folder was
copied, and mirror deletes nothing below it in that run (some, such as a
folder that could not be listed, stop all of that run's deletions; see
[Mirror deletions](using.md#mirror-deletions)). In the table, N, L and M stand
for numbers, “NAME” for the other file's name, DETAIL for the reason the
file format check gave (or, for a provider error, the HTTP status and error
code) and CODE for a temporary error's status or code; “source” and
“destination” name the remote that answered. **“Encode special names”** is
the remote option described in [Encode special names](#encode-special-names).

<table>
<thead><tr><th>Message in the run</th><th>When</th><th>What to do</th></tr></thead>
<tbody>
<tr><td>not copied: the name holds / or is . or .. — the app cannot address it while “Encode special names” is off for the source remote. Turn on “Encode special names” for the source remote, or rename it at the source</td><td>A Google Drive source file named <code>.</code> or <code>..</code>, or whose name holds <code>/</code>, with the option off for the source remote.</td><td>Turn on the option for the Drive source remote (the name is then copied, <code>/</code> shown as <code>／</code>), or rename it.</td></tr>
<tr><td>folder not scanned, nothing inside was copied: its name is empty (an S3 key with // or a leading /), holds / or is . or .. — the app cannot address it while “Encode special names” is off for the source remote. Turn on “Encode special names” for the source remote, or rename it at the source</td><td>The same for a folder, with the option off: an S3 folder with an empty name (a bucket whose keys start with <code>/</code> shows one placeholder <code>/</code>; a key holding <code>//</code> shows <code>dir//</code>), or a Drive folder whose name holds <code>/</code> or is <code>.</code> or <code>..</code>. None of the files inside is copied.</td><td>Turn on the option for the S3 or Drive source remote, or rename the folder.</td></tr>
<tr><td>not copied: the name has an empty, . or .. part, or a character no path can hold — the app cannot address it. Rename it at the source</td><td>A source file whose name, or a folder above it, the option cannot help with: an S3 key with a <code>.</code> or <code>..</code> part (with or without the option), an empty Google Drive name (also with the option on), a name with U+0000 or a lone surrogate, or such a name from a storage that has no option (SFTP, OneDrive).</td><td>Rename the file at the source. S3 keys with <code>.</code> or <code>..</code> parts can never be copied (see below).</td></tr>
<tr><td>folder not scanned, nothing inside was copied: its name has an empty, . or .. part, or a character no path can hold — the app cannot address it. Rename it at the source</td><td>The same for a folder.</td><td>As above.</td></tr>
<tr><td>not copied: an S3 object that holds data and whose key ends in / — no file path can name it. Turn on “Encode special names” for the source remote, or rename the object</td><td>An S3 object <code>dir/</code> with more than 0 bytes. (Without data it is a folder marker, never a file.)</td><td>Turn on the option: the object is then a file named <code>‛</code> inside <code>dir</code>, and an S3 destination with the option on gets <code>dir/</code> back.</td></tr>
<tr><td>not copied: the server listed this file without a valid size — a copy cannot be checked without it. Check the file at the storage; the next run tries again</td><td>The listing gave no size, or not a whole number of bytes.</td><td>Look at the file at the storage; if the server lists a size later, the next run copies it.</td></tr>
<tr><td>not copied: two items in this folder share this exact name — the app cannot tell which one a path means. Rename one of them at the source</td><td>Two Google Drive items of one name in one folder (also a file next to a Google document that exports to the same name).</td><td>Rename one in Drive.</td></tr>
<tr><td>folder not scanned, nothing inside was copied: two folders, or a folder and a file, share this name — the app cannot tell which one a path means. Rename one of them at the source</td><td>Two Drive folders, or a folder and a file, of one name.</td><td>Rename one in Drive.</td></tr>
<tr><td>folder not scanned, nothing inside was copied: it is a pCloud Crypto folder, and the app cannot read the files in it (pCloud keeps them encrypted). To copy these files, put copies of them in a folder outside the Crypto folder at pCloud</td><td>A Crypto folder in a pCloud source. pCloud keeps its files encrypted, and the app does not read them. Each run reports it again.</td><td>Put copies of the files in a pCloud folder outside the Crypto folder, or choose a job source folder that does not contain it.</td></tr>
<tr><td>not copied: this item has no downloadable file (a Google Form, Site or Map, a OneNote notebook, a Dropbox Paper document) — the provider offers no export, or the app does not support its export in version 1. Nothing can be done in the app</td><td>A Google type with no export, a OneNote notebook, or a Dropbox file that cannot be downloaded (a Paper document; Dropbox's <code>unsupported_file</code>).</td><td>Nothing in the app; export it by hand if you need it.</td></tr>
<tr><td>not copied: the source does not allow this file to be downloaded (Dropbox restricts some files, for example after a copyright claim) — the app cannot read it. Nothing can be done in the app</td><td>A Dropbox source answered <code>path/restricted_content</code>: Dropbox blocks downloads of this file.</td><td>Nothing in the app.</td></tr>
<tr><td>not copied: the provider refuses to export this document because the export is over its limit (10 MB for Google documents). Make the document smaller, or download it by hand</td><td>A Google document whose export is over 10 MB. The run also shows "not copied: N documents too large to export".</td><td>Make it smaller, or download it from Google by hand.</td></tr>
<tr><td>not copied this time: the provider could not export this document. Nothing to do: the next run tries again</td><td>Google kept refusing one export.</td><td>Nothing: the next run tries again.</td></tr>
<tr><td>skipped: a link to a folder, a broken link, a shortcut or a special file — the app copies files and does not follow links to folders. Back up the link's target itself if you need it</td><td>An SFTP link to a folder, a broken link or a special file; a Drive shortcut; a OneDrive item shared from another drive. Skipped, not failed; counted in "skipped N links or special files".</td><td>Back up the target with its own job if you need it.</td></tr>
<tr><td>not copied: the server listed this name but would not describe it — usually the account may not read it. Fix its permissions at the server</td><td>A WebDAV or OneDrive child the server named but did not describe.</td><td>Give the account read access to it.</td></tr>
<tr><td>folder not scanned, nothing inside was copied: the server listed this name but would not describe it — usually the account may not read it. Fix its permissions at the server</td><td>The same for a folder.</td><td>As above.</td></tr>
<tr><td>folder not scanned, nothing inside was copied: it was listed but could not be opened (deleted meanwhile, or the server cannot open the name). Run the job again; if it stays, check the folder at the server</td><td>A subfolder that disappeared during the run, or one the server lists but cannot open.</td><td>Run the job again; if it stays, look at the folder.</td></tr>
<tr><td>not copied: the name .ecs-versions (in any spelling a server may fold to it) is reserved — the app keeps previous versions in a folder of that name. Rename it at the source</td><td>A source folder whose name only folds to <code>.ecs-versions</code> (<code>.ECS-Versions</code>, <code>.ecs-versions.</code>), or a file that would be stored under such a name at the top of the destination folder. A folder named exactly <code>.ecs-versions</code> is skipped with a warning instead.</td><td>Rename it at the source.</td></tr>
<tr><td>folder not scanned, nothing inside was copied: it lies more than 64 folders below the job's source folder — the app stops there to stay safe from link loops. Add a job whose source folder is a folder inside this tree</td><td>A folder more than 64 levels below the job's source folder. Only that folder fails; the rest of the run goes on.</td><td>Add a second job whose source folder is deeper in that tree.</td></tr>
<tr><td>the run stopped: a pCloud folder in this job holds more items directly inside it than the app can list (about 60,000; fewer when names are long or use non-Latin letters). Nothing was copied or deleted. Move some of its items into subfolders at pCloud, or choose a job folder that does not contain it</td><td>The run's error, not an item: a folder of the job's pCloud source holds more items directly inside it than the app can list in one answer (about 60,000; fewer when names are long or use non-Latin letters). The run stops while it reads the source's folders, before anything is copied or deleted.</td><td>Move some of the folder's items into subfolders at pCloud, or choose a job source folder that does not contain it.</td></tr>
<tr><td>the scan stopped: a folder inside the source folder contains itself through a link (a link loop on the server), so the scan could never finish. Remove or change the link on the server, or pick a source folder that does not hold it</td><td>The run's error, not an item: a too-deep folder whose path repeats (its last 32 folder names are one cycle of 1 to 8 names), or more than 16 too-deep folders in one run. Nothing is copied.</td><td>Remove the link on the server, or choose another source folder.</td></tr>
<tr><td>not copied: the server sent this name in a form the app cannot address (not valid UTF-8, a . or .. part, an encoded /, or a / inside the name from an S3 server that ignores the folder delimiter). Rename it at the server with UTF-8 characters, or for S3 check that the server lists folders by the / delimiter</td><td>A WebDAV child whose address does not decode (for example a Latin-1 name <code>caf%E9.txt</code>). Only that item fails; the rest of the folder is listed. Also an S3 source with “Encode special names” on whose listing sends a name holding <code>/</code> below the listed folder (a server that ignores the listing's delimiter); that run makes no mirror deletions.</td><td>Rename it on the server with UTF-8 characters. For an S3-compatible server that ignores the delimiter, check its settings or version: the app lists folders by <code>/</code>.</td></tr>
<tr><td>folder not scanned, nothing inside was copied: the server sent its name in a form the app cannot address (not valid UTF-8, a . or .. part, an encoded /, or a / inside the name from an S3 server that ignores the folder delimiter). Rename it at the server with UTF-8 characters, or for S3 check that the server lists folders by the / delimiter</td><td>The same for a WebDAV folder, or for such an S3 folder name (one not ending in <code>/</code>, or holding <code>/</code>).</td><td>As above.</td></tr>
<tr><td>N empty folders were not recreated (the app copies files only)</td><td>The run's warning: folders below the source folder whose listing was empty (a zero-byte S3 <code>dir/</code> marker with nothing under it counts as one).</td><td>Nothing; create them by hand after a restore if you need them.</td></tr>
<tr><td>skipped N files with the app's temporary upload name (.ecs-tmp-…)</td><td>The run's warning: source files named exactly <code>.ecs-tmp-&lt;8 hex&gt;-&lt;16 hex&gt;</code>, the app's own temporary name, are never copied.</td><td>Nothing; such a file is a leftover of an interrupted upload (delete it only while no run is active).</td></tr>
<tr><td>not copied: the name contains \ and this destination cannot hold it in a name. Dropbox and OneDrive refuse \ in names, and a WebDAV or SFTP server may take it for a folder separator and put the file in another folder. Use encrypted names, or rename it at the source. On a OneDrive remote you can also turn on “Encode special names”</td><td>A plain name with <code>\</code> to a WebDAV, SFTP, Dropbox or pCloud destination, or to a OneDrive destination with the option off.</td><td>Use encrypted names, rename it, or (OneDrive) turn on the option: <code>\</code> is then stored as <code>＼</code>.</td></tr>
<tr><td>not copied: OneDrive refuses this name (one of " * : < > ? \ |, a control character, a dot or space at the end, a space at the start, or a device name such as CON or LPT1). Turn on “Encode special names” for the OneDrive remote, use encrypted names, or rename it at the source</td><td>A plain name OneDrive refuses, to a OneDrive destination with the option off.</td><td>Turn on the option for the OneDrive remote, or use encrypted names.</td></tr>
<tr><td>name too long for this destination: N bytes, the limit is L. Shorten the name, or back up to S3, R2 or Google Drive</td><td>One name over the destination's limit in UTF-8 bytes, as stored: 255 on WebDAV, SFTP and OneDrive, 1000 on Google Drive and pCloud, 1024 minus the prefix on S3.</td><td>Shorten the name, or use a destination with longer names.</td></tr>
<tr><td>name too long for this destination with encrypted names: N bytes, the limit is L. Shorten the name, use plain names, or back up to S3, R2 or Google Drive</td><td>The same with encrypted names on S3-compatible storage, where one name may take the whole key (1024 bytes less the prefix): with no prefix, a name of 613 UTF-8 bytes or more. The other storage types store a longer encrypted name as nested folders (see Long encrypted names below).</td><td>Shorten the name, use plain names, or back up to S3, R2 or Google Drive.</td></tr>
<tr><td>path too long for this destination: N bytes, the limit is L. Use a shorter destination folder or fewer folder levels, or back up to S3, R2 or Google Drive</td><td>The whole stored path over the limit: 400 bytes on OneDrive, 4096 on WebDAV, 4096 minus the remote's folder on SFTP, 16,000 on Drive, 4000 on pCloud, 1024 minus the prefix on S3.</td><td>A shorter destination folder, or fewer levels.</td></tr>
<tr><td>path too long for this destination with encrypted names: N bytes, the limit is L. Use a shorter destination folder or fewer folder levels, use plain names, or back up to S3, R2 or Google Drive</td><td>The same with encrypted names (on OneDrive only about 5 to 6 levels of short names).</td><td>As above, or plain names.</td></tr>
<tr><td>path too long for this destination: in the encoded form the storage receives it takes N bytes, the limit is L (encoded, each "/" takes 3 bytes and each accented or non-Latin letter 6 or more). Use a shorter destination folder or fewer folder levels, or back up to S3, R2 or Google Drive</td><td>Not expected on any storage type today. Only pCloud limits a path in its encoded form, and every path within pCloud's path limit fits that limit.</td><td>A shorter destination folder, or fewer levels.</td></tr>
<tr><td>path too long for this destination with encrypted names: in the encoded form the storage receives it takes N bytes, the limit is L (encoded, each "/" takes 3 bytes and each accented or non-Latin letter 6 or more). Use a shorter destination folder or fewer folder levels, use plain names, or back up to S3, R2 or Google Drive</td><td>The same with encrypted names.</td><td>As above, or plain names.</td></tr>
<tr><td>path too long for this destination: the app first uploads the file under a temporary name of 34 bytes in the same folder and then renames it; with that temporary name the path is N bytes, the limit is L. Use a shorter destination folder or fewer folder levels, or back up to S3, R2 or Google Drive</td><td>A pCloud destination. The file's own path fits, but the app uploads each file under a temporary name of 34 bytes in the same folder and then renames it, and the path with the temporary name is over pCloud's path limit. Only a file whose name is shorter than 34 bytes, in a path within 33 bytes of the limit, meets it.</td><td>A shorter destination folder, or fewer levels.</td></tr>
<tr><td>path too long for this destination with encrypted names: the app first uploads the file under a temporary name of 34 bytes in the same folder and then renames it; with that temporary name the path is N bytes, the limit is L. Use a shorter destination folder or fewer folder levels, use plain names, or back up to S3, R2 or Google Drive</td><td>The same with encrypted names.</td><td>As above, or plain names.</td></tr>
<tr><td>name too long for this destination with encrypted names: stored as nested folders it takes N bytes, and a whole path is limited to L. Shorten the name, use plain names, or back up to S3, R2 or Google Drive</td><td>With encrypted names, a WebDAV, SFTP, Dropbox, OneDrive or Google Drive destination stores an encrypted name longer than its name limit as nested folders; this one name, stored so, is longer than the whole path the destination allows. On OneDrive (400 bytes) that is any name of 219 UTF-8 bytes or more.</td><td>Shorten the name, use plain names, or back up to S3, R2 or Google Drive. A shorter destination folder or fewer folder levels cannot help.</td></tr>
<tr><td>not copied: with previous versions kept, the old copy's path inside .ecs-versions would be longer than this destination allows (about 34 bytes more than the file's own path). Use a shorter destination folder, or turn off previous versions for this job</td><td>A job with previous versions on, a file whose version path breaks the limits above.</td><td>A shorter destination folder, or versions off.</td></tr>
<tr><td>not copied: the copy already at the destination is over 100 GiB, too large to keep as a previous version on S3. Turn off previous versions for this job, or move the old copy away by hand</td><td>S3 with versions on, the old object over 100 GiB. The new file is not written.</td><td>Versions off, or move the old copy away by hand.</td></tr>
<tr><td>not copied: a folder already sits at the destination where this file would go — only S3 lets a file and a folder share one name. Rename the file or the folder at the source, or remove the folder at the destination</td><td>A first run (or one after an edit that cleared the job's memory) finds a folder at the file's destination path.</td><td>Rename one at the source, or remove the folder at the destination.</td></tr>
<tr><td>not copied: at the destination a file and a folder would need the same name, which only S3 allows (the source holds both “x” and “x/…”), or something that is not a file already sits there. Rename one at the source, or remove the item at the destination</td><td>An S3 source holds both a key <code>a</code> and keys <code>a/…</code>, which no other destination type can hold both (for example an S3 object <code>dir/</code> holding data next to keys <code>dir//…</code>, copied to WebDAV with the option on); or the destination already has a folder or another item that is not a file where this file goes.</td><td>Rename one of them at the source, or remove the item at the destination.</td></tr>
<tr><td>not copied: the destination folder already holds two items with this name (Google Drive allows that), so the app cannot tell which one to replace. Rename or remove one of them in Google Drive</td><td>A Drive destination folder already holds two items of the file's name, or a folder on its path does.</td><td>Rename or remove one in Drive.</td></tr>
<tr><td>not copied: another copy of this file reached Google Drive at the same moment, so the app kept the first one and removed this one. The next run copies the file again.</td><td>A Google Drive destination where two uploads of one name completed at the same moment, for example when a step of the run was started again after the platform interrupted it, or another program wrote the same name, and the copy kept does not hold exactly the bytes sent.</td><td>Nothing: the next run copies the file again.</td></tr>
<tr><td>not copied: the source has no file under this name — the name holds U+FFFD, so the server probably stores it in another encoding than UTF-8. Rename it at the server with UTF-8 characters</td><td>An SFTP (or other) name in another encoding than UTF-8: it is listed with <code>�</code> and cannot be opened under that name.</td><td>Rename it on the server with UTF-8 characters.</td></tr>
<tr><td>not copied: the name differs only in upper/lower case from “NAME” in the same folder; this destination may ignore case and would overwrite one with the other. Rename one, use encrypted names, or back up to S3, R2 or Google Drive</td><td>Plain names to a WebDAV, SFTP or OneDrive destination: two source files whose paths differ only in case (<code>A.txt</code>, <code>a.txt</code>). One of the group is copied (see below); every other one fails.</td><td>Rename one, use encrypted names, or back up to a destination that keeps them apart.</td></tr>
<tr><td>not copied: the name differs only in Unicode form (the same letters stored as other code points) from “NAME” in the same folder; this destination may treat them as one name and would overwrite one with the other. Rename one, use encrypted names, or back up to S3, R2 or Google Drive</td><td>The same for two paths that differ only in Unicode form (<code>café</code> typed composed and decomposed).</td><td>As above.</td></tr>
<tr><td>not copied: a folder on this file's path differs only in upper/lower case from the folder “NAME” beside it; this destination may ignore case and would merge the two folders, overwriting files of the same name. Rename one folder, use encrypted names, or back up to S3, R2 or Google Drive</td><td>The same when the two paths first differ at a folder: two folders whose names differ only in case hold a file of the same name (<code>Docs/a.txt</code>, <code>docs/a.txt</code>). One of the group is copied; every other one fails, naming the other folder.</td><td>Rename one folder, use encrypted names, or back up to a destination that keeps them apart.</td></tr>
<tr><td>not copied: a folder on this file's path differs only in Unicode form (the same letters stored as other code points) from the folder “NAME” beside it; this destination may treat them as one folder and would merge the two, overwriting files of the same name. Rename one folder, use encrypted names, or back up to S3, R2 or Google Drive</td><td>The same for two folders whose names differ only in Unicode form.</td><td>As above.</td></tr>
<tr><td>not copied: the name differs in the dots or spaces at its end from “NAME” in the same folder; a WebDAV or SFTP server on Windows drops them and would overwrite one with the other. Rename this file, use encrypted names, or back up to S3, R2 or Google Drive</td><td>Plain names to any WebDAV or SFTP destination (a server on Windows drops the dots and spaces at the end of a name, and the app cannot tell which system a server runs): two source files whose names differ in them. One of the group is copied; every other one fails. A new file also fails when the job holds the copy of such a file that was deleted at the source.</td><td>Rename the file that fails, use encrypted names, or back up to a destination that keeps them apart. Renaming or deleting the other file at the source does not free the name: such a job makes no mirror deletions, so the copy and the job's record of it stay.</td></tr>
<tr><td>not copied: a folder on this file's path differs in the dots or spaces at its end from the folder “NAME” beside it; a WebDAV or SFTP server on Windows drops them and would merge the two folders, overwriting files of the same name. Rename the folder on this file's path, use encrypted names, or back up to S3, R2 or Google Drive</td><td>The same when the two paths first differ at a folder.</td><td>Rename the folder on the failing file's path, use encrypted names, or back up to a destination that keeps them apart. Renaming or deleting the other folder at the source does not free the name.</td></tr>
<tr><td>not copied: the source holds this name twice, once as one long name and once as nested folders named 0… and 1…; the other one is copied. Remove one of the two at the source</td><td>A decrypt job with encrypted names whose source holds one name in both of its stored forms: as one long name, and as nested folders named 0… and 1… (the form an encrypted name longer than the destination's name limit takes on WebDAV, SFTP, Dropbox, OneDrive and Google Drive). That happens when a backup is copied as it is to a storage of another type and continued there. Both forms restore to one destination path, so one of them is restored: the one an earlier run of the job restored, else the first in the order of the stored names; every other one fails.</td><td>Remove one of the two at the source.</td></tr>
<tr><td>skipped: not encrypted by this app with this key — a decrypt job restores only what this app encrypted. Nothing to do for a stray file (.DS_Store, Thumbs.db); otherwise check MASTER_KEY</td><td>A decrypt job with encrypted names: a source file (or a folder above it) whose name is not an encrypted name of this key. Skipped, never deleted at the destination; failed only in the case of the next row.</td><td>Nothing for a stray file; if real backup files show this, check <code>MASTER_KEY</code>.</td></tr>
<tr><td>not restored: the stored name is not a valid encrypted name, but the content starts like a file this app encrypted — the storage may have renamed it, damaged its name or moved it out of its folder. Put its stored name back, or download it and restore it with the command-line tool and --plain-names</td><td>A decrypt job with encrypted names whose source folder also holds files of this key: a source file whose stored name, or a folder above it, does not even have the form of an encrypted name, and whose content starts like an encrypted file. The app reads the first bytes of such a file to tell; a stray file of any other content is skipped as above. The offline command-line tool fails the same file the same way, so a backup file renamed at the storage never disappears from a restore as a stray.</td><td>Give the file its stored name back at the storage, or download it and restore it with the command-line tool and --plain-names.</td></tr>
<tr><td>skipped N files that this app did not encrypt</td><td>The run's warning for those skipped files.</td><td>As above.</td></tr>
<tr><td>none of these files was encrypted by this app with this key: check MASTER_KEY (its fingerprint) and the job's source folder</td><td>The run's error: a decrypt run found files, but none is an encrypted name of this key. Nothing is written.</td><td>Compare the key's fingerprint (Settings) with the one you noted, and check the job's source folder.</td></tr>
<tr><td>none of these files has a name this app encrypted with this key, but their content starts like a file this app encrypted: the backup was probably made without encrypted names. Untick Source names are encrypted in the job and run it again; otherwise the storage renamed the files</td><td>The run's error in place of the one above: a decrypt run with encrypted names found files, none of them an encrypted name of this key, and the largest file whose name does not have the form of an encrypted name (files a system adds aside: .DS_Store, Thumbs.db, desktop.ini, names starting with ._ and anything inside a __MACOSX folder) starts like an encrypted file (the app reads its first bytes). Nothing is written; no file fails on its own.</td><td>If the backup was made with plain names, untick Source names are encrypted in the job. Otherwise give the files their stored names back at the storage, or restore them with the command-line tool and --plain-names.</td></tr>
<tr><td>not restored: not a valid encrypted file (DETAIL) — it is cut short or was not made by this app. Restore an earlier version, or copy it again from where the backup came from</td><td>A decrypt job: a file whose name decrypts but whose content is not a whole encrypted file (0 bytes, cut short, or a size no encrypted file can have, such as 145 bytes).</td><td>Restore an earlier version, or copy the backup file again.</td></tr>
<tr><td>not copied: the file is larger than this destination accepts (M parts of P MiB; the part size was already raised to its maximum for this file). Split the file, or back up to another destination</td><td>A file over 10,000 parts of the largest part size: 96 MiB on S3-type storage (about 937 GiB), 1024 MiB on Google Drive, OneDrive and SFTP (about 9.77 TiB). Smaller files that need more than 10,000 parts at the job's part size get a larger part size automatically.</td><td>Split the file, or use another destination.</td></tr>
<tr><td>not copied: this name cannot be stored on S3 (it would become an empty name) — with “Encode special names” on, a name that is only ‛ stands for an empty name, which S3 cannot hold or would not list back. Rename it at the source</td><td>A file literally named <code>‛</code> (from a WebDAV, SFTP or OneDrive source) to an S3 destination with the option on: at the top of a remote without a prefix (the empty key), or with 0 bytes anywhere (a key ending in <code>/</code> without data is a folder marker).</td><td>Rename it at the source, or turn the option off for that destination.</td></tr>
<tr><td>not copied: this name cannot be stored on Google Drive (it would become an empty name) — with “Encode special names” on, a name that is only ‛ stands for an empty name, which Google Drive cannot hold or would not list back. Rename it at the source</td><td>A file, or a folder above it, literally named <code>‛</code> to a Drive destination with the option on.</td><td>As above.</td></tr>
<tr><td>not copied: the file is larger than this app can send to a WebDAV destination (96 MiB) — a WebDAV file goes in one request, and Cloudflare, which runs this app, limits each request it sends to 100 MiB. Nothing was sent. Back this file up to an S3-type, Google Drive or OneDrive destination (they take a large file in pieces), or exclude it from the job</td><td>The file, as it would be stored, is over 100,664,928 bytes and the destination is WebDAV. Cloudflare limits each request a Worker's run sends to 100 MiB; the app refuses the file before sending it.</td><td>Another destination type for this file, or an exclude pattern.</td></tr>
<tr><td>not copied: the destination server refused the file as too large (HTTP 413 or the storage's size limit) — a WebDAV file is sent in one request, and the server or a proxy in front of it limits how large a request may be. Raise that limit at the server if you run it, back this file up to S3, R2, Google Drive or OneDrive, or exclude it from the job</td><td>A WebDAV destination answered HTTP 413. WebDAV has no multipart upload: the whole file goes in one request, so the server's or a reverse proxy's request limit applies. Files over 96 MiB are refused by the app first (the row above), so this is a server whose own limit is lower.</td><td>Raise the request limit if you run the server, back the file up to an S3, R2, Google Drive or OneDrive destination, or leave it out with an exclude pattern.</td></tr>
<tr><td>not copied: the destination refused the file as too large (HTTP 413 or the storage's size limit). It is over the largest file this storage, or a proxy in front of it, accepts. Split the file, back it up to another destination, or exclude it from the job</td><td>Any other destination type answered HTTP 413 or its own too-large error: a file over the largest object it takes (5 TiB on S3 and R2, where S3 answers <code>EntityTooLarge</code>), or over a proxy's limit in front of an S3-compatible server.</td><td>Split the file, back it up to another destination, or leave it out with an exclude pattern.</td></tr>
<tr><td>not copied: the file is larger than this SFTP server can take in one write (L) — the remote is set to "whole files only", so a file goes up in one write that cannot be resumed. Nothing was sent. Back this file up to a destination that takes a large file in pieces, or exclude it from the job</td><td>An SFTP destination whose remote has <b>This server takes whole files only</b> on, and a file whose stored size is over L, 2 GiB. With encryption the stored size is the encrypted file's, a little larger than the file itself; a decrypt job counts the restored file. The app refuses the file before it is read from the source, except in a decrypt job (which reads only the file's header first) and for a Google document (whose size is known only once it is exported); nothing is sent.</td><td>Another destination type for this file (S3-type storage, Google Drive, OneDrive and Dropbox take a large file in pieces), or an exclude pattern.</td></tr>
<tr><td>not copied: the file was not finished within the time one step may run (50 minutes) — it is sent in one write, which cannot be resumed. Use a faster link, or a destination that takes a large file in parts. The next run tries again</td><td>A file that is alone in its step did not finish in 50 minutes on two tries of one run (on one try, when the step's other tries were used up by other errors), on a destination that takes a file in one write only (WebDAV, or SFTP with <b>This server takes whole files only</b> on). Every file over 1 GiB sent in one write is alone in its step; a 2 GiB file needs about 0.7 MiB/s between the two storages to finish in time.</td><td>A faster link between the source and the destination, or a destination that takes large files in parts (S3-type storage, Google Drive, OneDrive and Dropbox). The next run tries the file again.</td></tr>
<tr><td>not copied: the file was not finished within the time one step may run (50 minutes) — it is sent in one write, which cannot be resumed. Lower the job's part size (Advanced settings) below this file's size so it is sent in parts, or use a faster link. The next run tries again</td><td>A file that is alone in its step did not finish in 50 minutes on two tries of one run (on one try, when the step's other tries were used up by other errors), on a destination that takes large files in parts: there a file goes in one write when it is at most the job's part size.</td><td>Edit the job and, under Advanced, set <b>Part size for big files</b> below the file's size (at least 16 MiB) so it is sent in parts, or use a faster link between the source and the destination. For a file under 16 MiB only the faster link applies.</td></tr>
<tr><td>not copied: the source sent this file too slowly for a part of it to arrive in time. The next run tries again; if it keeps happening, check the source's connection</td><td>A file sent in parts, one of whose parts came so slowly that it could not arrive before its deadline (the destination's own for an upload, where it has one, or the end of the step's hour, whichever comes first) without coming more than four times faster than it had come so far, while the app was mostly waiting for the source to send it. The app stops such a part from three minutes after the destination began to take it and tries it again; the file gets this message after three such tries in one run, or when such a try was the last of its step's tries.</td><td>Nothing now; the next run tries the file again. If it keeps happening, check the source: its connection, or a server that is busy.</td></tr>
<tr><td>not copied: the destination took this file too slowly for a part of it to arrive in time. The next run tries again; if it keeps happening, check the destination's connection</td><td>The same, while the app was mostly waiting for the destination to take the part's bytes: the source sent them in time.</td><td>Nothing now; the next run tries the file again. If it keeps happening, check the destination: its connection, or the storage service's status.</td></tr>
<tr><td>not copied: this SFTP server does not accept a file uploaded in parts (CODE) — a file larger than the job's part size is written in parts, and the server refused that. Edit the remote and turn on "This server takes whole files only": each file is then sent in one write, up to 2 GiB</td><td>An SFTP destination answered "not supported" (<code>OP_UNSUPPORTED</code>) on the path a file larger than the job's part size takes: it is written in parts into one temporary file. CODE names the refused request: <code>PartsBeginUnsupported</code> (creating that empty temporary file) or <code>PartWriteUnsupported</code> (opening it again, writing a part into it at its offset, or closing it after a part). Some hosted servers that keep files in object storage accept only a file written in one go. Smaller files are written in one go and are not affected.</td><td>Edit the remote and turn on <b>This server takes whole files only</b>; the next run sends each file in one write, up to 2 GiB. A larger file cannot go to such a server: use another destination, or leave it out with an exclude pattern.</td></tr>
<tr><td>not copied: the destination is full or over its quota (HTTP 507 or the provider's quota error) — it accepts no more data. Free space or raise the quota there; the next run copies the file</td><td>HTTP 507 (WebDAV), or the provider's quota error (Google Drive <code>storageQuotaExceeded</code>, OneDrive <code>quotaLimitReached</code>, an S3-compatible <code>QuotaExceeded</code> such as Ceph's, which comes with HTTP 403).</td><td>Free space or raise the quota at the destination; the next run copies the file.</td></tr>
<tr><td>not copied: the source refused access to this file or folder — the account has no permission for it there. Give the account read permission, or exclude it from the job; if every file fails this way, check the remote's credentials</td><td>The source answered HTTP 403 (or the provider's access-denied code) for this file or a folder above it: the account is signed in but may not read it. Also when the refusal comes while the file is being read (an SFTP server refusing a read midway). A 401, or an S3 credential error (the sign-in itself failed), shows the authentication message below instead.</td><td>Give the account read permission there, or leave the item out with an exclude pattern. If every file fails this way, check the remote's credentials.</td></tr>
<tr><td>not copied: the destination refused access to this file or folder — the account has no permission for it there. Give the account write permission, or exclude it from the job; if every file fails this way, check the remote's credentials</td><td>The same at the destination: HTTP 403 on the file or a folder on its path (a read-only share, a folder the account may not write to). An S3 credential error or a quota code that comes with a 403 shows the authentication or the full-destination message instead.</td><td>Give the account write permission there, or leave the item out. If every file fails this way, check the remote's credentials.</td></tr>
<tr><td>not copied: pCloud refused the write (its code 2003) — either the pCloud app this remote is connected through has no write access, or this folder cannot be written to (a share that you may only read, for one). Write access belongs to the app as it was requested at pCloud ("Write access: Yes"); signing in again adds it only if the app has it. If every file fails this way, connect a remote through a pCloud app that has write access; if only this folder does, exclude it from the job</td><td>A pCloud destination refused a write (an upload, making a folder, a rename, a copy or a delete) with its code 2003, while reading works. Either the pCloud app the remote is connected through has no write access, which is part of the app as it was requested at pCloud and not of the account, or the folder cannot be written to, such as a share you may only read. The message is given for a pCloud destination only.</td><td>If every file fails this way, connect a remote through a pCloud app whose request has write access; signing in again with the same app adds it only if the app has it. If only one folder fails, leave it out with an exclude pattern.</td></tr>
<tr><td>authentication failed on source — reconnect the remote</td><td>The source answered HTTP 401, or its sign-in (an OAuth refresh token, a key or password) no longer works: also an S3 credential error, whatever its status (<code>InvalidAccessKeyId</code>, <code>SignatureDoesNotMatch</code>, <code>ExpiredToken</code>, <code>InvalidToken</code>, <code>RequestTimeTooSkewed</code>, <code>AccountProblem</code>, <code>InvalidClientTokenId</code>).</td><td>Reconnect the source remote (or enter its credentials again), then run the job again.</td></tr>
<tr><td>authentication failed on destination — reconnect the remote</td><td>The same for the destination, S3 credential errors included.</td><td>Reconnect the destination remote, then run the job again.</td></tr>
<tr><td>not copied this time: the storage kept answering that the file is locked (HTTP 423) — another app or user has it open, or a sync client is writing it. Close it there or wait: the next run tries again</td><td>A WebDAV server, or OneDrive, answered HTTP 423 (Locked) on every try: another app, user or sync client holds a lock on the file (a OneDrive file open in Office, for example; Graph's <code>resourceLocked</code>, or a 423 with any other code or none).</td><td>Close the file in the other app, or wait; the next run tries again.</td></tr>
<tr><td>not copied this time: every try met a temporary error (CODE) — a busy or unreachable server, a rate limit, or a timeout. Nothing to do now: the next run tries again; if it stays, check the storage</td><td>A temporary error that outlasted the retries: HTTP 429 or 5xx, a provider's rate-limit code, a dropped connection or a timeout. CODE is its HTTP status or code (a database error that outlasted the retries reads its D1 code, such as <code>D1_ERROR_SQLITE_BUSY</code>). Google Drive's account-wide usage limits (<code>dailyLimitExceeded</code>, <code>quotaExceeded</code>) read this at once, without retries: they lift by themselves.</td><td>Nothing now; the next run tries again. If it stays over several runs, look at the storage's status.</td></tr>
<tr><td>not copied: the destination answered that the file conflicts with what is there (HTTP 409) — usually a folder on its path is missing or was changed during the run, or another app is writing the file. Run the job again; if it stays, check the folder at the destination</td><td>HTTP 409 from the destination that is not a file and a folder under one name (that one shows the “a file and a folder would need the same name” message above): on WebDAV usually a missing parent folder.</td><td>Run the job again; if it stays, look at the folder at the destination.</td></tr>
<tr><td>not copied this time: the destination no longer has the folder or the upload this file was going to (HTTP 404) — something removed it during the run. Run the job again</td><td>The destination answered HTTP 404 for a folder or an upload session the write needed: removed by someone else during the run, or an upload session that expired (Google Drive and OneDrive).</td><td>Run the job again.</td></tr>
<tr><td>not copied this time: the destination no longer has the folder or the upload this file was going to — something removed it during the run. Run the job again</td><td>The same, when the destination said so without an HTTP status: Dropbox (its not-found errors come without a 404), the SFTP server's <code>NoSuchFile</code>, or a Google Drive folder or file its lookup no longer found.</td><td>Run the job again.</td></tr>
<tr><td>not copied this time: the destination no longer has the folder or the upload this file was going to (HTTP 404, CODE) — something removed it during the run. Run the job again</td><td>A WebDAV destination answered HTTP 404 to the upload (<code>PutNotFound</code>) or to the rename into place (<code>MoveNotFound</code>), and the folder or file was not one this run had just created.</td><td>Run the job again.</td></tr>
<tr><td>not copied this time: the destination kept answering that a folder or a file this run had just created there is not found (HTTP 404, CODE) — some storage services show a new item only after a delay. Nothing to do now: the next run tries again; if it stays, check the storage</td><td>A WebDAV destination answered HTTP 404 for a folder (<code>PutNotVisibleYet</code>) or an uploaded file (<code>MoveNotVisibleYet</code>) the run had just created, on every try. The app waits and tries again first; this text means the retries ran out.</td><td>Nothing now; the next run tries again.</td></tr>
<tr><td>not copied: the object is archived at the source (S3 Glacier or a similar storage class) and cannot be read until it is restored. Restore it at the storage, then run the job again</td><td>An S3 source object in an archive storage class (Glacier Flexible Retrieval, Deep Archive): S3 answers <code>InvalidObjectState</code> until it is restored.</td><td>Restore the object at the storage (it takes minutes to hours), then run the job again.</td></tr>
<tr><td>not copied: an item whose path differs only in upper/lower case is already at the destination (the storage ignores case). Rename one of the two at the source, delete the old copy at the destination, or use encrypted names</td><td>A OneDrive or Dropbox destination already holds an item (or a folder on the path) whose path differs from this file's only in case, and the app refuses the second spelling: the storage would take it for the same item.</td><td>Rename one of the two at the source, delete the old copy at the destination, or use encrypted names.</td></tr>
<tr><td>not copied: this file's path at the destination is longer than the destination accepts in a request. Use a shorter destination folder or fewer folder levels</td><td>A pCloud destination: the app did not send a request because the path in it is over pCloud's path limit. The app checks each file's destination path when it plans the run, so this is not expected for a file's own path.</td><td>A shorter destination folder, or fewer levels.</td></tr>
<tr><td>not copied: this file's path at the source is longer than the source accepts in a request. Rename it or move it to a shorter path at the source</td><td>A pCloud source: the file's path is over pCloud's path limit, so the app cannot ask pCloud for the file by its path. Nothing was sent.</td><td>Move or rename it at the source so that its path is shorter.</td></tr>
<tr><td>not copied: the destination storage refused this file's name — a name it never stores (such as desktop.ini, thumbs.db or .ds_store), one ending in a space, or one it cannot hold. Rename it at the source, or use encrypted names</td><td>A Dropbox destination refused the name (<code>disallowed_name</code> or <code>malformed_path</code>).</td><td>Rename it at the source, or use encrypted names.</td></tr>
<tr><td>not copied: the destination does not accept a character in this name (such as an emoji). Rename it at the source, or use encrypted names</td><td>A WebDAV destination answered HTTP 405 to the write of a file whose name holds a character beyond the Basic Multilingual Plane (4 bytes in UTF-8, such as an emoji). Koofr refused a name with an emoji, in its own web app too (measured with one name). Any other HTTP 405 reads “an error the app has no advice for”.</td><td>Rename it at the source, or use encrypted names (they hold only letters and digits).</td></tr>
<tr><td>not copied: after the upload the destination reported another size than was sent, so the copy cannot be trusted and was not recorded. Run the job again; if it stays, check the destination server</td><td>After the upload the destination listed the file with another size than the bytes the app sent (a server or proxy that changed or cut the body).</td><td>Run the job again; if it stays, look at the destination server or the proxy in front of it.</td></tr>
<tr><td>not copied: the source answered with an error the app has no advice for (DETAIL). Check the file and the account at the source; the next run tries again</td><td>Any other error the source answered with. DETAIL is the HTTP status and, when the server sent one, its error code (<code>HTTP 400, InvalidRequest</code>), the code alone when there is no status (an SFTP <code>SftpFailure</code>), or <code>no HTTP status</code>; never the server's own text, a URL or a path.</td><td>Look at the file and the account at the source; the next run tries again.</td></tr>
<tr><td>not copied: the destination answered with an error the app has no advice for (DETAIL). Check the file and the account at the destination; the next run tries again</td><td>The same at the destination, for example a provider limit the app does not check in advance and that comes with neither HTTP 413 nor an error code the app knows, or a name Graph still refuses.</td><td>Look at the file and the account at the destination; the provider's guide lists its limits.</td></tr>
<tr><td>the step's timeout or CPU limit, after its retries</td><td>A file of tens of GiB to WebDAV, which has no multipart upload: one request per file, within one step's hour and 5 minutes of CPU.</td><td>Use an S3-compatible destination for very large files.</td></tr>
</tbody>
</table>

**Things that are never copied, and other limits on names:**

- **Empty folders are never recreated**, by a backup or by a restore (the
  offline CLI does not restore them either). The run counts them in its
  warning; a zero-byte S3 `dir/` marker is a folder, never a file.
- **S3 keys with a `.` or `..` part** (`a/./b`, `x/..`) can never be copied,
  with or without the option: the Worker's HTTP client resolves `.` and `..`
  (and `%2E`, `%2E%2E`) in a request's path before it leaves, so no request
  can name such a key. Google Drive names `.` and `..` are copied with the
  option on.
- **64 folder levels.** A folder more than 64 levels below the job's source
  folder fails as one placeholder item and the run goes on. When the path
  looks like a link loop on the server (it repeats itself), or more than 16
  folders are too deep, the run stops with the link-loop message instead, so a
  loop is never copied over and over.
- **WebDAV names that are not UTF-8** (a Latin-1 name on an Apache server)
  fail that one item; the rest of the folder is listed and copied. Such a
  name blocks that run's mirror deletions, as a folder that could not be
  listed does.
- **Names are at most 255 bytes on WebDAV, SFTP, OneDrive and Dropbox**
  (UTF-8, as stored). With encrypted names a name grows to about 1.6 times its
  length plus 45 characters, so there any name over about 131 bytes is stored
  as nested folders (see [Long encrypted names](#long-encrypted-names)).
  OneDrive also limits a whole path to 400 bytes, Dropbox to 3,936. pCloud
  allows 1,000 bytes for a name and 4,000 bytes for a whole path (see
  [pCloud storage](providers/pcloud.md#names-and-paths)).
- **`\` in a plain name** is refused on WebDAV and SFTP (a Windows server
  takes it for a folder separator), on Dropbox (which never allows it in a name)
  and on pCloud (whose documentation forbids it; the app refuses it before
  sending), and has no substitute there: use encrypted names or rename the file.
  OneDrive with the option on stores it as `＼`.
- **A file and a folder with one name.** Only S3 can hold a key `a` and keys
  `a/…` at once. Copied to any other type, one of them fails ("a file and a
  folder would need the same name" or "a folder already sits at the
  destination").
- **A decrypt job and a file that cannot be an encrypted file** (0 bytes, cut
  short, or a size no encrypted file can have) fails with "not a valid
  encrypted file"; a stray file the app did not encrypt (`.DS_Store`) is
  skipped instead (see [Restore…](using.md#browse)).
- **Names that differ only in case or Unicode form** (`A.txt` and `a.txt`, or
  `café` composed and decomposed), with plain names to a WebDAV, SFTP,
  OneDrive or Dropbox destination, which may treat them as one name: the app compares
  each file's whole destination path folded to one case and one form. Of each
  group, the one the job already backed up is copied, so a name that appears
  later beside it never takes its place; when none or several were backed up,
  the path that sorts first by code point (capital letters come before small
  ones: `A.txt` before `a.txt`). A name the destination cannot hold (too long)
  fails with that message, not this one, and is never written: when it would
  have been the one copied, the first of the group in that order that the
  destination can hold is copied instead (in a group of up to 16 names; in a
  larger one every other name still fails). Every other one fails with the
  message above, naming the other file, or the other folder when the two
  paths differ at a folder (a name over 100 characters is cut and ends with
  "…"), on every run, until one is renamed. This holds for every WebDAV and
  SFTP server, also one that keeps such names apart: there the app cannot tell, so
  of a pair that such a server holds as two files, one is copied and the other
  fails. A file whose
  partner failed in the scan still counts. Two folders that differ only in
  case but hold different file names (`Docs/a.txt`, `docs/b.txt`) are not
  failed: nothing is overwritten, and a server that ignores case puts both
  files in one folder (OneDrive and Dropbox refuse the second spelling with the
  case-conflict message above, see [Google Drive and OneDrive](#google-drive-and-onedrive)
  and [Dropbox](#dropbox)).
  S3, R2, Google Drive and pCloud keep such names apart, and encrypted names
  never clash.
- **A file literally named `‛`**, going to S3 or Google Drive with the option
  on, fails with the empty-name message above: with the option on, `‛` stands
  for an empty name there.
- **The largest object a destination takes is not checked in advance**
  (5 TiB on S3 and R2, 250 GB on OneDrive): such a file fails at the upload.
  On S3 and R2 it reads "the destination refused the file as too large"
  (above); elsewhere the too-large or the generic provider-error message. The
  run never shows the provider's own text.

### Long encrypted names

With encrypted names, a name too long for the storage is stored as nested
folders named 0… ending in an entry named 1…, each at most 143 characters;
the app and the offline tool read them as one name. On a 255-byte destination
(WebDAV, SFTP, Dropbox, OneDrive) that is an encrypted name over 255
characters, a name over about 131 UTF-8 bytes (132 ASCII characters, 44 CJK
characters); on Google Drive and pCloud one over 1,000 characters, a name over
597 UTF-8 bytes. S3, R2 and B2 keep whole names. The limits that remain:

- **OneDrive's whole path of 400 bytes.** With encrypted names a name of 219
  UTF-8 bytes or more cannot be stored on OneDrive at all, and a shorter long
  name only in a short path. A shorter destination folder does not help such a
  name: only a shorter name, plain names, or another storage.
- **A backup downloaded to a local disk.** A backup that holds whole names
  over 255 characters (from S3, R2, B2, Google Drive or pCloud) cannot be downloaded
  to a local disk as it is; restore those files with a decrypt job in the app.
- **A backup copied to a storage type with another name limit** is read
  normally. A job pointed at it, though, copies again the files whose names
  lie between the two limits, and the backup then holds those names twice,
  once in each form. A restore of it copies one of the two and fails the
  other with the message above (the source holds this name twice); the
  offline tool fails the second as a duplicate output path.
- **Restore… on one file** whose long name is stored as nested folders, for a
  name of 603 UTF-8 bytes or more, answers that the name can't be used as a
  restore filter: restore its folder, download the file, or use the offline
  tool.
- **Mirror deletions** leave the emptied folders of a long name at the
  destination. Browse does not show them, and a restore does not count them
  as empty folders.
- **A restore or decrypt job cannot start inside a long name.** Its source
  folder cannot be one of the folders named 0… (saving such a job is
  refused): choose the folder above it, or the folder named 1… that ends the
  name. Any folder named 0 followed by exactly 142 characters of a to z and 2
  to 7 counts as such a folder.
- **A plain copy job** (no encryption) over an encrypted backup carries those
  folders as they are; emptied ones are not recreated, as any empty folder.

## Encode special names

**Encode special names** is an option of each S3-compatible, Google Drive and
OneDrive remote. It lets the app copy names that the storage holds but the
app's paths cannot (S3 keys with an empty part, Google Drive names with `/`),
and store names that a destination refuses (OneDrive's forbidden characters)
under a look-alike substitute that is turned back into the original when it is
read again. It is **on for new remotes** (the box is ticked in the form). An
API request or a settings file that creates a remote
without the option leaves it off (a later edit without it keeps the stored
value); settings export and import carry it. For an S3 remote it is in
the remote's form; for a Google Drive or OneDrive remote, in the Connect form
and, once connected, under **Rename** in the remote's row. WebDAV and SFTP
remotes have no such option and no substitutes.

The substitutes are a quote character `‛` (U+201B) and full-width look-alike
characters:

| Storage | Name as the storage holds it | Name inside the app |
| --- | --- | --- |
| S3-compatible | an empty part of a key: a key starting with `/` (`/backups/db.tar`), `//` inside, or a `dir/` object holding data | `‛` (`‛/backups/db.tar`; `dir/‛`) |
| Google Drive | `/` in a name (`2023/24`) | `／` U+FF0F (`2023／24`) |
| Google Drive | a name `.` or `..` | `‛.`, `‛..` (an empty Drive name is refused: "not copied: the name has an empty, . or .. part, …") |
| OneDrive | `＂ ＊ ： ＜ ＞ ？ ＼ ｜` | `" * : < > ? \ \|` (the original) |
| OneDrive | U+2401 to U+241F | control characters U+0001 to U+001F |
| OneDrive | `．` U+FF0E at the end | a dot at the end |
| OneDrive | `␠` U+2420 at the start or the end | a space there |
| OneDrive | `‛` before a device name (`‛con.txt`, `‛LPT1`), before `~$…`, `desktop.ini` or `.lock`; `_‛vti_` | the name without that `‛` (`con.txt`, `~$Report.docx`, `_vti_`) |
| OneDrive | `．` and `.．` | `‛.` and `‛..` |

On S3 and Google Drive the storage keeps the original name and the app's name
holds the substitute; on OneDrive the app keeps the original name and the
storage holds the substitute. So that every name maps back exactly, the side
that holds substitutes (the app's name on S3 and Drive, the stored name on
OneDrive) marks the real ones with `‛`: a run of n `‛` right before a real
substitute character becomes 2n + 1 (a Drive name `a／b` is `a‛／b` inside the
app, `a‛／b` is `a‛‛‛／b`), and a run of n `‛` right before a character that was
substituted becomes 2n (a Drive name `a‛/b` is `a‛‛／b`). On S3, a name made
only of n `‛` becomes n + 1 inside the app (`‛` is `‛‛`); on Drive, so does
the run of `‛` before a name `.` or `..` (`‛.` is `‛‛.`). Each storage type reads only its own substitutes: a `：` on
S3, or a `‛` in a WebDAV name, is just a character.

**What you see.** Browse shows the original names. In a job's backup with
encrypted names, the decrypted names are shown as the job's source stores
them; an empty S3 name is shown as `‛`. With plain names, a backup on a
storage of another type holds the app's names: an S3 key `/backups/db.tar`
backed up to WebDAV sits in a folder named `‛`, a Drive file `2023/24` is
`2023／24`.

**Turning the option on or off** asks for a confirmation whenever the box
differs from the saved value, and saving is refused while a job that uses the
remote is running. Saving clears what the app remembers about every job that
uses the remote, as any edit of a remote's location does; the job's previous
versions stay listed (a version whose name changed form shows as missing and
is pruned as usual). On the next run each file is
checked again: copies already at the destination are recognised (by size, age
and, for an encrypted copy, its header) and not copied again; names the app
could not reach before are copied. Names that hold `‛` or a substitute of that
storage get a new name inside the app and are **copied once more; their old
copies stay** at the destination, and mirror deletions do not remove them.
With plain names, find them by searching the destination for `‛` and for the
full-width characters above; with encrypted names their stored names do not
show it. Only names that hold such a character are affected, so there are
usually none. Turning the option off again makes the names it reached
unreachable: they fail again, each with its message, and nothing is
deleted.

**Restoring.** A restore (a decrypt job, or a plain copy back) to a remote of
the source's type **with the option on** gives back the exact original name:
`‛` becomes the empty S3 key part again, `／` the Drive `/`, and OneDrive's
substitutes are read back as the originals. With **encrypted names** (the
default) the app's name travels inside the encrypted name, so this holds
whatever storage kept the backup. With **plain names** the same holds, but a
restore to a remote of another type, or to one with the option off, keeps the
visible substitute: from that WebDAV folder `‛`, a restore to S3 with the
option off gives the key `‛/backups/db.tar`, with the option on
`/backups/db.tar`. The other side of the same rule: a WebDAV folder that is
really named `‛`, or a file that really holds `／`, copied to S3 or Drive
with the option on, becomes an empty key part or a `/`. And on a **OneDrive
source** with the option on, a name that really holds a full-width
`：？＂＊＜＞｜＼` (common in Chinese and Japanese names), a `．` at its end or a
`␠` at its start or end is read as the ASCII character (`12：30` is read as
`12:30`); it comes back exactly only on a OneDrive remote with the option on
(also from an encrypted backup), and anywhere else the ASCII character is
written. **When exact names matter, use encrypted names, or back up to a
destination of the same type** (for a OneDrive source whose names hold such
characters, a OneDrive destination with the option on, or leave the option off
on the source).
The offline CLI restores the app's names (see
[Recovering a backup without the app](recovery.md#recovering-a-backup-without-the-app)).

## SFTP

SFTP is in **beta**: it has run on a hosted SFTP service and on one OpenSSH
server, as a source and as a destination; see [What has been tested](tested.md#what-has-been-tested).
Details, setup and every error
message: [docs/providers/sftp.md](providers/sftp.md).

- **The server must be reachable from the internet.** A Worker cannot connect
  to private, loopback, link-local or Cloudflare addresses, so a NAS on your
  home network needs a forwarded port or a public address. The app refuses such
  hosts when a remote is saved and before every connection: private and local
  IP addresses in any spelling, the NAT64, 6to4 and Teredo prefixes, local
  names (`localhost`, `.local`, `.lan`, …), Cloudflare's published ranges (a
  snapshot taken 2026-11-12) and port 25.
- **The host key is pinned.** Saving a remote needs its host key fetched in the
  form and confirmed. That fingerprint arrives before the server has proved
  anything, so compare it out of band first (`ssh-keygen -lf` on the server,
  or `ssh-keyscan -p <port> <host> | ssh-keygen -lf -` from a computer you
  trust). Changing the host, port or host key of a saved remote needs the
  password or key entered again.
- **A wrong host key or a refused login stops the run at once.** A server that
  shows another host key ends the run with "the SFTP server's host key changed
  — nothing was sent; …" after that one refused connection, with no item
  failed; nothing secret is sent to it. A wrong password or key, and a server
  that closes the connection or stops answering during the login, end the run
  too ("source refused access — reconnect the remote", or "destination …") and
  are never retried, because a retry would send the credentials again. The run
  does not connect to that server again, not even to clean up: a large file's
  partial upload stays as an `.ecs-tmp-…` file until the next run that can log
  in removes it.
- **Algorithms.** The app offers only AES-CTR ciphers with SHA-2 MACs and
  NIST-curve or Diffie-Hellman group 14/16 key exchange. AES-GCM is broken in
  workerd today, chacha20-poly1305 cannot run in a Worker and curve25519 is
  off, so a server that allows only those answers "no encryption method in
  common". OpenSSH's default settings allow these. The app asks for the P-521
  and P-384 curves first, then the Diffie-Hellman groups (key exchange) or RSA
  (host keys), and the 256-bit curves last. One **Fetch host key** used about
  10 ms of Worker CPU time with group 14 and about 43 ms with group 16,
  measured on a deployed Worker; a full connection costs more and was not
  measured. **The key exchange is classical
  only**: the SSH library has no post-quantum key exchange, so someone who
  records the traffic and later breaks that exchange could read the login
  password and files a job copies without encryption. The app sets no minimum
  size for an RSA host key; the form warns under 2048 bits.
- **Keys:** prefer ECDSA P-384 or P-521, or RSA of 4096 bits; ed25519, ECDSA
  P-256 and RSA of 2048 bits or more are accepted too. DSA and shorter RSA keys
  are refused. An RSA key cannot log in to a server that does not announce
  `server-sig-algs` (the app never signs with SHA-1). No keyboard-interactive
  or two-factor login, agent or jump host.
- **Links and special files are skipped with a warning.** On an SFTP source, a
  link to a file is copied as that file; a link to a folder, a broken link and
  a special file are skipped items, counted in the run's warning "skipped N
  links or special files", and mirror never deletes the copies under such a
  path.
- **Mirror deletions with plain names are not available** on an SFTP
  destination (see above); with encrypted names they work.
- **A lost rename answer re-uploads the file on the next run.** If the final
  rename of a large file landed but its answer was lost, the file fails "the
  destination no longer has this upload … the next run uploads the file
  again" although it is in place. The next run uploads it again; with versions
  on, it keeps the copy already there as one redundant version. No data is
  lost.
- **Servers without atomic rename.** A server without the
  `posix-rename@openssh.com` extension replaces a file in three steps (the old
  file is renamed aside, the new one renamed into place, the old one removed),
  and puts the old file back if the second step fails; **Test** says so. In
  rare interruptions the previous copy can be left under an `.ecs-tmp-…` name.
  A server that answers such a rename with "file already exists" (status 11)
  instead of "failure" (status 4) fails every file that replaces another.
- **Leftover `.ecs-tmp-…` files.** Removing temporary files is best effort (a
  cancel, a crash or a dropped connection can leave one, and a changed host key
  or a refused login leaves a large file's partial upload; the next run that can
  log in removes the ones the app recorded, among them the upload of a file that
  failed while its clean-up could not reach the server; such a record is kept for
  the job's next 4 runs). A leftover may be the previous complete copy of a
  file: look at it before deleting it, and delete it only while no run of the
  job is active. The offline CLI's `restore` reports such a file and does not
  restore it; **Leftover temporary uploads** under
  [Recovering a backup without the app](recovery.md#recovering-a-backup-without-the-app)
  shows how to open one by hand.
- **Names must be UTF-8.** A file or folder whose name is in another encoding
  cannot be opened and fails ("not copied: the source has no file under this
  name — the name holds U+FFFD …").
- **Names on an SFTP destination**: at most 255 bytes each (about 131 with
  encrypted names, beyond which a name is stored as nested folders: see
  [Long encrypted names](#long-encrypted-names)), no `\` with plain names,
  and no substitutes: SFTP has no
  [Encode special names](#encode-special-names) option. With plain names, two
  names that differ only in case or Unicode form are not both copied (the
  server may ignore case). See
  [Names and files the app cannot copy](#names-and-files-the-app-cannot-copy).
- **A folder of `/`** means the server's top folder (the chroot's top on a
  chrooted account); an empty folder means the folder you land in after login.
- **Large files from SFTP sources restart from zero** after an interruption,
  as from WebDAV: SFTP gives only a size and a modification time, never a
  checksum.
- **CPU:** SSH costs about 10–12 ms of CPU per MiB on each SFTP side, measured
  locally: about 3 s for a 256 MiB part with SFTP on one side, 6 s with SFTP on
  both. On a deployed Worker, a file copied whole with SFTP as both source and
  destination, encrypted, used about 39 to 55 ms of CPU per MiB in all (both
  SSH sides and the encryption).

### A server that takes whole files only

- **The option.** **This server takes whole files only**, in the SFTP remote's
  form under the folder, is for a server that refuses a file uploaded in parts
  (some hosted servers that keep files in object storage): without it, a file
  larger than the job's part size fails there with `PartsBeginUnsupported` or
  `PartWriteUnsupported`. With it on, every file goes in one write, whatever the
  job's part size (the job form says the part size is not used). The app never
  turns it on by itself, and it cannot be changed while a job that uses the
  remote is running.
- **At most 2 GiB per file, as stored.** With encryption that is the encrypted
  file, a little larger than the file itself; a decrypt job counts the restored
  file. A larger file is refused before it is read from the source (a decrypt
  job reads only the file's header first; a Google document is exported first,
  as its size is known only then), and nothing is sent; its message is
  in [Names and files the app cannot copy](#names-and-files-the-app-cannot-copy).
  The bound is CPU time: a step may use at most 5 minutes of it, and a 2 GiB
  write stays under half of that at the rate measured above.
- **An interrupted file starts again from its first byte.** After a dropped
  connection, or when a step is tried again, the whole file is sent again. A file that is not
  finished within 50 minutes on two tries in one run fails, and the next run
  tries again: a 2 GiB file needs about 0.7 MiB/s between the two storages.
- **Progress counts such a file when it is complete.** The run's figures move
  when the file is in place, so a large file shows no progress while it is
  sent.
- **A cancel waits for a file being written.** A cancel cannot interrupt the
  write: the run shows **Cancelling** until the write ends. The file is then
  put in place and counted as copied, the previous copy is kept as a version
  when versions are on, and no temporary file is left.
- **Measured** on a deployed Worker (2026-12-07): 2 GiB in about 8 minutes
  between two folders of an OpenSSH server, encrypted (about 4.2 MiB/s, about
  79 s of CPU); 300 MiB in about a minute to a hosted SFTP service.

## Google Drive and OneDrive

Both are in **beta**: Google Drive has run on a real account as a source and
as a destination of small files, OneDrive as a source and as a destination of files up to
12 MiB; see [What has been
tested](tested.md#what-has-been-tested). Setup, details and every error message:
[docs/providers/gdrive.md](providers/gdrive.md) and
[docs/providers/onedrive.md](providers/onedrive.md).

- **You register the OAuth app yourself**, in your own Google Cloud project
  or Microsoft Entra tenant (one is needed also for a personal Microsoft
  account), and paste its client ID and secret into the app. The redirect
  URI to register is `https://<your app's address>/api/oauth/callback/gdrive`
  (or `/onedrive`); the form shows the exact one.
- **Google: "Testing" or "In production"** (or "Internal" on Workspace). In
  "Testing" (the simplest: add each account as a test user), Google expires
  access 7 days after each connect and the remote must be reconnected; fine
  for backups run by hand. The Remotes page shows when it ends, and
  [email notifications](notifications.md#email-notifications), when set up, remind you before
  it does. "In production" has no such limit but needs a
  homepage and a privacy policy on a domain you own; see
  [Testing or In production](providers/gdrive.md#testing-or-in-production).
  The "Google hasn't verified this app" screen is expected for your own app. The app asks for full Drive access (the
  `drive` scope): it must read existing folders to back them up.
- **One app, several accounts.** Each Google account or OneDrive is its own
  remote; to add another, choose **Use the app of another remote** in the
  form and sign in with the other account (Google always shows its account
  chooser). The app copies the client ID and secret inside the Worker, so the
  secret is pasted only once and never reaches the browser; see
  [Google Drive](providers/gdrive.md#several-accounts-with-one-app) and
  [OneDrive](providers/onedrive.md#several-accounts-with-one-app). Not
  yet tried on a real account.
- **Microsoft: the client secret expires** (at most 24 months). When it does,
  create a new one and use **Reconnect** with it. When several remotes use the
  app, that reconnect can save the new secret for all of them (the box
  "Also save the client secret for …", shown once a new secret is typed).
- **Reconnect.** When the provider refuses the stored access (revoked, an
  expired secret, Google's 7-day "Testing" limit, six months unused on Google,
  90 days unused on Microsoft), the remote shows "Reconnect needed" and a run
  using it ends at once with "source refused access — reconnect the remote"
  (or "destination …"). From then on, and once a reported access end has
  passed, **Run now** and **Verify** are refused ("Reconnect Photos first")
  and scheduled runs that use the remote are not started (each skipped
  occurrence shows on the job; see
  [Email notifications](notifications.md#email-notifications)). A reconnect must use the same
  Google account or the same OneDrive. Deleting a remote does not revoke its
  access at the provider.
- **A failed sign-in keeps the form.** When the provider refuses the sign-in
  or you deny access, the Remotes page comes back with what you typed except
  the client secret (kept in this browser tab only, for at most an hour), and
  **Try again** starts a new sign-in with the same app and settings without
  typing anything: the Worker keeps that sign-in encrypted for 15 minutes,
  once, for you only. **Edit** deletes it and goes back to the form, where the
  secret is typed again; see
  [Google Drive](providers/gdrive.md#when-the-sign-in-fails) and
  [OneDrive](providers/onedrive.md#when-the-sign-in-fails). Not yet tried
  on a real account.
- **My Drive and the default OneDrive only.** Shared drives, "Shared with
  me" and SharePoint libraries are not reachable. Shortcuts are skipped and
  counted like links.
- **Google documents are exported** from a Drive source: Docs as `.docx`,
  Sheets as `.xlsx`, Slides as `.pptx`, Drawings as `.pdf`. A document over
  Google's 10 MB export limit fails ("not copied: the provider refuses to
  export this document because the export is over its limit …", with the run
  warning "not copied: N documents too large to export"); Forms,
  Sites and other Google types cannot be copied; a failed export is retried by
  the next run. Google documents at a destination are never deleted, moved or
  overwritten.
- **Duplicate names on Drive fail until renamed.** Drive allows two files of
  one name in a folder; the app never picks one, so each fails on every run
  until you rename one, and two folders of one name also stop that run's
  mirror deletions.
- **Drive deletions go to the trash** and count against your storage until
  the trash is emptied (Google empties it after 30 days).
- **Drive names with `/`, and names `.` or `..`.** Drive allows them; the app
  copies them only when the Drive remote has
  [Encode special names](#encode-special-names) on (on by default for a new
  remote). Without it, such a file or folder fails with "not
  copied: the name has an empty, . or .. part …". With plain names, a backup of
  such a name on another storage type shows `／` for `/` (`2023／24`).
- **OneDrive names and paths.** OneDrive refuses `" * : < > ? \ |`, control
  characters, a trailing dot or space, a leading space, device names such as
  `CON` or `con.txt`, names starting with `~$`, `desktop.ini`, `.lock` and
  names containing `_vti_`. With [Encode special names](#encode-special-names)
  on (on by default for a new remote) such names are stored under
  look-alike substitutes and read back as the originals; with it off, a plain
  name with one of the characters or forms the app checks fails with "not
  copied: OneDrive refuses this name …" (a `\` with "not copied: the name
  contains \ …"), and `desktop.ini`, `.lock`, `~$…` and `_vti_` names fail
  with Microsoft's own error. Paths over 400 bytes fail too. Encrypted names
  are longer than plain ones, so deep folders reach that limit quickly; they
  never break the name rules. With encrypted names a name of 219 UTF-8 bytes
  or more cannot be stored on OneDrive at all (see
  [Long encrypted names](#long-encrypted-names)).
- **OneDrive ignores case:** with plain names, a file whose path differs only
  by case from what is already there (`Report.txt` and `report.txt`, or
  `Docs/a.txt` and `docs/a.txt`) is refused and fails on every run until you
  rename one at the source; a file or folder renamed only in case fails until
  you delete its old copy at the destination (and, with versions on, its old
  folder under `.ecs-versions/`). Type a job's destination folder
  exactly as OneDrive shows it. Mirror deletions need encrypted names, which
  avoid all of this.
- **Keep at least 2 previous versions on OneDrive.** If the answer to the last
  piece of a large upload is lost, the file fails "the destination no longer
  has this upload … the next run uploads the file again" although it is in
  place, and with versions on the next run keeps that new copy as a version.
- **Rate limits and quotas.** Both providers slow down busy runs; the app
  waits and retries, so a run takes longer. Google allows about 750 GB of
  uploads per account per day.
- **Interrupted large uploads expire.** A Drive upload session lasts a week,
  a OneDrive one a shorter time Microsoft sets; an upload interrupted for
  longer fails and the next run starts that file again.
- **Changing the app's address** (a custom domain) needs the new redirect URI
  registered at the provider before you connect or reconnect from there;
  connected remotes keep working.
- **The authorization code appears once in the Worker's request log** (it is
  part of the callback address); it cannot be used again.
- **Google documents in Browse.** A Google document is listed under its
  exported name (`Report.docx`, `.xlsx`, `.pptx`, `.pdf`) with an estimated
  size. Opening a Drive folder in Browse (or in the folder picker) exports
  each document whose size the app has not recorded yet: that counts against
  Google's export quota and can be slow in a folder of many documents. A
  document's download is a fresh export, sent without a length (two exports
  may differ in size) and cut off if it passes 1 GiB.
- **Verify on Google Drive.** A Google document, or an item with no file, at
  the path of a stored copy is reported `not the stored copy: an exported
  document or an item with no file` (the app never writes one); two Drive items
  of that name are `not verified: the storage holds two items of this name`.
  Documents a run could not export are failed items of that run, not part of a
  verify.
- **The settings file and cloud remotes.** For a Google Drive or OneDrive
  remote the file holds the client ID, the tenant, the drive type and the
  account name, never
  the client secret, a token, or the account or drive id. Import adds such a
  remote only through **Connect** (paste the client secret and sign in; no
  secret when a remote you already have uses the same app).
- **Restoring to OneDrive.** Two names that differ only in capitals cannot both
  be restored to OneDrive: the second fails.
- **Office files on OneDrive for Business.** A plain (unencrypted) copy of an
  Office file may be reported with another size than it was written with (the
  provider may rewrite such files), which a quick verify shows as `the stored
  size is not the size recorded for this copy`. Encrypted copies are not
  Office files to OneDrive and are not affected.

## Dropbox

In **beta**: run on one personal account as a destination and as a source; see
[What has been tested](tested.md#what-has-been-tested). Setup, details and every error
message: [docs/providers/dropbox.md](providers/dropbox.md).

- **You create the Dropbox app yourself**, in your own Dropbox App Console:
  **Scoped access**, **App folder** for a backup destination (the app sees only
  `Apps/<app name>`) or **Full Dropbox** to copy from Dropbox or use an existing
  folder; the four permissions, then **Submit**; the redirect URI
  `https://<your app's address>/api/oauth/callback/dropbox` (the form shows the
  exact one); and **Allow public clients (Implicit Grant & PKCE)** on **Allow**,
  which the app's sign-in needs. Paste the app key and app secret into the app.
  A new app admits only its owner's account until **Enable additional users**
  is clicked (not tried: no second account).
- **Access does not expire.** It lasts until you disconnect the app in the
  Dropbox account or delete it. Then a run that uses the remote fails "…
  refused access — reconnect the remote" (a run with nothing to copy finds it
  too), the remote shows "Reconnect needed", and **Reconnect** fixes it. A
  reconnect must use the same Dropbox account.
- **Your own folder only.** A team account reaches your own member folder, not
  team folders or team spaces. **Paper documents** cannot be downloaded: each is
  a failed item. Symbolic links are skipped and counted like links.
- **Dropbox ignores case:** with plain names, a file whose path differs only by
  case from what is already there is refused; a file or folder renamed only in
  case at the source fails until you remove its old copy at Dropbox. Mirror
  deletions need encrypted names. Dropbox also refuses `\`, `desktop.ini` and
  names ending in a space; names are at most 255 bytes and paths 3,936.
- **Small files go Parallel transfers at a time** to Dropbox (2 by default,
  not up to 6; each commit locks the account's files): about 64 a minute were
  measured, and about 75 from Cloudflare R2 (2026-12-19). A file the
  job has not copied before goes up without a look at its path; one it copied
  before is looked at first and replaced by its revision. Large files go in parts of at most 96 MiB into one upload session,
  which lasts 7 days; the file at the path changes only when the last part is
  committed.
- **Deletions go to Dropbox's deleted files**, where they can be restored for as
  long as your plan keeps them. The app never deletes permanently.
- **Keep at least 2 previous versions on Dropbox.** If the answer to the last
  request of a large upload is lost and Dropbox no longer knows the upload, the
  file fails "the destination no longer has this upload … the next run uploads
  the file again", and with versions on the next run keeps the copy already
  there as a version.
- **The settings file** holds a Dropbox remote's app key and account name (and,
  for a team account, that it is one), never the app secret, a token or the
  account id. Import adds it through **Connect**.
