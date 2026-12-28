# Changelog

All notable changes to this project are written down here. The layout follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Before `1.0.0`, any release may
include breaking changes; an entry says so when it does.

## [0.1.1] - 2026-12-28

### Changed

- The Deploy to Cloudflare page asks for `ALLOWED_EMAILS` beside the two keys, so one page can
  set the app up with Cloudflare Access.
- `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are optional. Without them, Cloudflare tells the app who
  signed in. See
  [Protect it with Cloudflare Access](docs/deploy.md#protect-it-with-cloudflare-access).
- The "Setup required", "Sign-in required" and "Not allowed" pages, and the Setup and Settings
  pages, describe this way of turning Access on.
- The web UI is served from the Worker's own bundle, without Static Assets.
- The browser keeps the files under `/assets/` and reuses them. An address under `/assets/` that
  does not exist answers 404.
- A batch that has to be tried again copies its files one at a time, so it needs less memory.
- Such a retry starts no new file after 30 minutes; the next batch copies the rest.

### Fixed

- Code scanning fixes in test and build scripts.

### Upgrading from 0.1.0

- There is nothing to set up again: `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` keep working. There is
  no new database migration. See
  [If you deployed v0.1.0](docs/deploy.md#if-you-deployed-v010).
- A copy made with the Deploy to Cloudflare button needs a one-time step before its first update,
  and that update has one conflict to answer. A manual install needs neither. See
  [Updates](docs/deploy.md#with-the-deploy-to-cloudflare-button).

## [0.1.0] - 2026-12-21

First public release, in **beta**: few storage combinations have run on a real account so far;
[What has been tested](docs/tested.md) lists them and what is still
untried.

### Added

**File format and offline CLI**

- The ECS1 encrypted file format ([docs/FORMAT.md](docs/FORMAT.md)): AES-256-GCM in chunks
  (1 MiB by default, at most 4 MiB), a fresh key for every file wrapped under a subkey of the
  master key, and the chunk index and last-chunk flag authenticated, so a truncated, reordered
  or altered file is detected. Deterministic encryption of file and folder names. Known-answer
  test vectors, and negative vectors: altered files and names a decryptor must reject.
- The offline `storagerelay` tool, built from this repository's source (it is not published as a
  package): `fingerprint`, `info`, `encrypt`, `decrypt`, `name encrypt`, `name decrypt`,
  `restore`, `versions list` and `versions restore` (`--at`, `--path`). `restore` and
  `versions restore` never replace a file silently, and the tool never prints a key. `encrypt`
  refuses a folder, and a pipe or device (whose size is not known up front) with a hint to send
  it on standard input with `--size`.
- `restore` reports a temporary upload left by an interrupted run (a file named exactly
  `.ecs-tmp-<8 hex>-<16 hex>`) on a `leftover:` line with its own count, without decrypting it
  or counting it as failed, so a complete backup beside such a file restores with exit 0;
  [Recovering a backup without the app](docs/recovery.md) shows how to open one by hand. A
  restore that exits 0 ends with a note that it only knows the files in the folder: a file the
  app could not copy is not in it.
- Long encrypted names ([docs/FORMAT.md](docs/FORMAT.md) section 6.6, with test vectors of their
  own): an encrypted name longer than the storage's name limit is stored as nested folders
  named `0…` ending in an entry named `1…`, each at most 143 characters. `restore`, `versions`
  and `name decrypt` read it as one name; `name encrypt --max-name-length <n>` gives the path
  such a name has on a storage whose name limit is `n` bytes.

**The app**

- The logo: a relay baton with a keyhole, passed from one storage to another. It is in the app's
  header and browser tab; the vector files are in `docs/brand/`.
- A Cloudflare Worker with a web UI, deployed with the Deploy to Cloudflare button or by hand.
- Cloudflare Access is required: the Worker checks Access's signed token on every request (the
  one exception is the fixed public stylesheet `/setup.css`, see
  [docs/SECURITY.md](docs/SECURITY.md#what-the-app-relies-on)) and fails closed with a "Setup
  required" page until Access is set up. Security headers with a
  strict content security policy, CSRF and cross-site checks, and a development-only bypass for
  requests from `localhost`.
- `ALLOWED_EMAILS`, a required Worker variable: the one email address that may use a
  deployment (a whole address, compared without regard to the case of A-Z, no wildcards or
  domains). A deployment has one user, and its remotes, jobs and backups belong to the
  deployment. Without one valid address every page shows "Setup required" and names the
  problem (for several addresses, how many it found). A signed-in address other than the
  allowed one gets a "Not allowed" page (403, `not_allowed` on the API) with a sign-out link.
  The Setup and Settings pages say the app has one user. See
  [Protect it with Cloudflare Access](docs/deploy.md#protect-it-with-cloudflare-access)
  and [One user](docs/deploy.md#one-user).
- A setup checklist, and the key's fingerprint on the Setup, Jobs and Settings pages. The
  checklist reads the job list: with jobs, "Create your first job" is done and links to Jobs.
- S3-compatible remotes (presets for Amazon S3, Cloudflare R2, Backblaze B2, Wasabi, MinIO,
  DigitalOcean Spaces, Hetzner Object Storage, IDrive e2 and OVHcloud Object Storage) and WebDAV
  remotes (presets for Nextcloud, Hetzner Storage Box, Koofr, ownCloud Server 10/11
  (classic), Fastmail Files, InfiniCLOUD and Yandex Disk), with a connection test and a folder
  picker. Stored credentials are sealed with `APP_SECRET`. A preset only fills in the form; the
  providers that were looked at and left out are listed, with the reason, in
  [docs/providers.md](docs/providers.md#not-offered).
- Jobs: migrate once, or back up on a schedule (cron in the job's time zone); encrypt, decrypt
  or plain copy; file and folder names encrypted unless you turn it off. A new job's
  destination folder starts as a folder named after the job and follows the name until the
  folder is changed (empty is the top of the remote). The job editor warns, and still saves,
  when the destination is the top of the remote or the same folder of the same remote another
  job writes to.
- The transfer engine on Cloudflare Workflows: small files in batches, large files in resumable
  parts, adoption of an existing backup, and long runs that continue in a fresh Workflow
  instance.
- A file sent in one write that is alone in its step gets 50 minutes of the step's hour, on
  every destination. One that is not finished by then on two tries of one run fails with "not
  copied: the file was not finished within the time one step may run (50 minutes) …", whose
  advice depends on the destination (a part size below the file's size, a faster link, or a
  destination that takes parts), and the next run tries it again.
- A file that fails while the clean-up of its upload cannot reach the storage keeps the app's
  record of that upload, so the job's next run that reaches the storage removes the temporary
  upload (a record is kept for the job's next 4 runs).
- The Run page: live progress, speed and time left, failed files, and cancel. Its files figure
  is "Files processed" (copied, skipped or failed, of the total), with **Copied** (files written
  by this run) beside Skipped and Failed; the Deletions card names the destination ("Deletions
  at <remote> (the destination)"). Every page of a cancelled run says that copied files stay
  and a partly sent file starts again in the next run (a verify run has its own note).
- The Data line counts the files the run copies or keeps: the progress bar reaches 100 % when
  nothing is left, failed files included, and a finished run with failed files shows the bytes
  it handled without them (`1.5 / 1.5 GB`); the failed files are still listed.
- Speed and time left for many small files: when the files that finished in the last 30
  seconds average under 1 MiB, Speed shows files per minute beside the bytes per second (`38
  files/min · 2.2 kB/s`, with a note that this is not the network's speed), and the time left
  is the files left divided by that file rate. Otherwise the time left is the longer of the
  byte and file estimates. A large file that has not started yet does not count until it moves.
- How long a run took: the Run page says "Running for 3 h 12 min" while a run is going, and
  "Finished … · took 25 h 26 min" (or "Ended … · ran for …" for a failed or cancelled run) once
  it has ended, counted from the run's start; the list of all runs and the Jobs page's last run
  show the same "took" value. See
  [Progress, speed and time left](docs/using.md#progress-speed-and-time-left).
- Timing counts for whoever runs the deployment: every scan, plan and batch step counts its
  requests and database calls (how many, total and longest time), and a batch step the bytes it
  read and wrote, small and large files apart; a batch step's result holds them as a short string,
  readable with `wrangler workflows instances describe … --step-output=true`. Counts,
  milliseconds and bytes only: no name, path, host, address or token. See
  [How long a run takes](docs/using.md#how-long-a-run-takes).
- History cleanup: each job keeps its 5 most recent transfer runs and its 5 most recent verify
  runs (a run that was cancelled or could not start counts as one of the 5), and the audit log
  keeps 90 days. Only the 2 newest transfer runs keep their whole file list; an older one lists
  only the files it copied, the files that failed and its deletions, and its page says so. Its
  figures stay whole, and verify reports are kept whole. Through the API, `GET /api/runs/:id`
  answers `itemsTrimmed`, true for such an older run, and `GET /api/runs/:id/items` lists
  none of its `pending` items (except one that holds an unfinished upload, until the next run
  aborts it) or its `skipped` items of action `skip` (a cursor that names a dropped item
  answers 400 `invalid_cursor`). See [Limits](docs/limits.md).
- Unchanged files are counted, not stored: a run's scan marks each unchanged file in the job's
  file index and counts it in the run's figures, with no line in the run's file list, on any
  run. Each unchanged file costs about 1 D1 row written per run
  ([D1 rows written](docs/cost.md#d1-rows-written)).

**Speed**

- The scan lists several folders at once: a scan step lists up to 6 folders of the source at
  the same time on S3-compatible storage and OneDrive, and up to 4 on Google Drive, WebDAV and
  SFTP, and records them together. A scan step that is retried lists one folder at a time. Not
  measured on a real account yet.
- Small files are copied several at once. On a batch's first try, files of at most 4 MiB are
  read whole into memory and copied up to 6 at a time: the smaller of the source's and the
  destination's number (S3-compatible and WebDAV 6, OneDrive 6 to read and 4 to write, SFTP 6
  to read and 4 to write, Google Drive 3). Larger files follow, **Parallel transfers** at a
  time; with **Parallel transfers** at 1 every file is copied one at a time. A retried batch
  copies one file at a time, and when 2 of a run's last 10 batches needed a retry, the run does
  so until 10 batches in a row went through without one. The job editor says so under
  **Parallel transfers**. Measured on one OneDrive to Koofr job of about 147,000 small files:
  about 82 files a minute; 2,000 small files from one OpenSSH server to Cloudflare R2: about 91
  a minute reading 6 at once, about 69 reading 4. See
  [How long a run takes](docs/using.md#how-long-a-run-takes).
- To WebDAV, a file the job has not copied before is moved into place without asking for the
  target first, on a server that refuses `MOVE` with `Overwrite: F` onto a file and onto a
  folder. Each run that has a file to copy checks this once, with two small files and an empty
  folder under temporary names in the destination folder, which it then deletes. Measured on
  Koofr, which refuses: 2,000 new small files from Cloudflare R2 at about 189 a minute, one
  `PROPFIND` a file.
- To Dropbox, a file of up to 4 MiB that the job has not copied before is sent without a look
  at its path first; a file already there is then read and replaced by its revision. Measured:
  2,000 new small files from Cloudflare R2 at about 75 a minute, with no "slow down" answer.
- Few requests per file: a file's size and time come with its download from S3-compatible
  storage and WebDAV. From OneDrive a file takes two requests: the item request returns a
  short-lived download address, used at once without the access token and never stored or
  logged (when it is missing or fails, that file takes three requests). Every file is checked
  against the scan before its bytes are used.
- The plan phase of a first backup lists the job's destination folder once: when the folder is
  missing or empty, no file needs a request of its own, and a step plans up to 5,000 files
  (covered by tests only so far). Measured on a job that already had copied files (ten plan
  pages a step): about 2 minutes for about 147,000 files. In a destination that holds files, a
  subfolder is checked for its first file and listed for the next ones, within a bound on
  requests and memory. Measured on Koofr: a new job onto a folder holding 2,000 small files
  copied nothing and planned them with 44 requests in 14 s.
- Files copied at the same time into one new WebDAV or SFTP folder share each folder level's
  creation request.

**Mirror deletions and previous versions** (both off by default)

- Mirror deletions: a run deletes the destination copy of a file that is gone from the source,
  after the copies, with a confirmation and an approval for a large deletion.
- Previous versions: a run keeps the old copy of a file it replaces or deletes, in
  `.ecs-versions`, and prunes them by count and by age.

**SFTP**

- SFTP remotes as source and destination, with password or private-key login and a pinned host
  key that you confirm in the form. Presets for Hetzner Storage Box (port 23) and rsync.net fill
  in the host and port; a preset never carries a host key, which you still fetch and confirm.
- The remote option **This server takes whole files only**, for an SFTP server that refuses a
  file uploaded in parts (it answers "not supported" to the temporary file's exclusive create or
  to a write into it at an offset, while a file written in one go works). With it on, every
  file goes in one write, whatever the job's part size, and is at most 2 GiB as stored (the CPU
  time a step may use bounds it); a larger file is refused before it is read from the source,
  with nothing sent. The run's progress counts such a file when it is in place, and a cancel
  waits for a write in progress to end. The app never turns the option on by itself; without
  it, a refused upload in parts fails with an item message that names the refused request
  (`PartsBeginUnsupported` or `PartWriteUnsupported`) and the option. Saving the option is
  refused while a job that uses the remote is running. See
  [A server that takes whole files only](docs/limits.md#a-server-that-takes-whole-files-only).
- An SFTP server can be given by its IPv6 address (entered without square brackets).
- SFTP key exchange and host keys are asked for in this order: the P-521 and P-384 curves, then
  the Diffie-Hellman groups 14 and 16 (key exchange) or RSA (host keys), and the 256-bit curves
  (P-256, Ed25519) last, for servers that have nothing else. On a deployed Worker, one **Fetch
  host key** used about 10 ms (group 14) or 43 ms (group 16) of Worker CPU time; a full
  connection costs more and was not measured. See
  [SFTP storage](docs/providers/sftp.md#what-cannot-work-and-why).
- The host key's type is saved with its fingerprint, and every connection asks for that type
  first. On an edit, **Use the server's strongest key** asks in the order above and shows the key
  for you to compare. If **Fetch again** was pressed in the same form before it, even without an
  answer, any key it shows that is not the saved one gets the red warning.
- The form shows an RSA host key's size and warns under 2048 bits; the app sets no minimum size
  for a host key.
- SFTP key exchange is classical only: the SSH library the app uses has no post-quantum key
  exchange.
- The guides advise an ECDSA P-384 or P-521 key, or RSA of 4096 bits, for the SFTP login.
- Run on real servers on 2026-12-07: a hosted SFTP service and one OpenSSH server, each as a
  source and as a destination, with files up to 2 GiB in parts and in one write, cancels,
  verifies, previous versions and restores ([What has been tested](docs/tested.md)).

**Google Drive and OneDrive**

- Google Drive and OneDrive remotes as source and destination, connected with an OAuth app you
  register in your own Google Cloud project or Microsoft Entra tenant; Reconnect and Rename on
  the Remotes page. Google Docs files are exported. The scheduler removes expired sign-in states
  and cleans up stale export sizes (those of Google documents not looked up for 90 days).
- One OAuth app serves several accounts, one remote each: **Use the app of another remote**
  in the connect form copies the client ID and secret (and OneDrive's account type) from that
  remote inside the Worker, so the secret is pasted once and never reaches the browser. Remotes
  that share an app say so on the Remotes page, and a settings file's missing remote whose app
  you already have connects without a secret. Not yet tried on a real account.
- Google shows its account chooser on every Connect and Reconnect
  (`prompt=select_account consent`), so a second Google account is not silently connected as
  the account the browser is signed in to. The consent prompt is kept for the refresh token;
  that Google still returns one with both has not yet been tried on a real account.
- A reconnect with a newly typed client secret can save it for every other remote of the same
  app (a box in the Reconnect panel, ticked by default), once the provider accepted it at that
  sign-in; their own sign-ins stay. For a Microsoft secret that expired, one reconnect is enough.
  A reconnect that keeps the saved secret never shares it. Not yet tried on a real account.
- A failed Google Drive or OneDrive sign-in keeps the form: the Remotes page comes back with
  what was typed except the client secret (kept in the browser tab only, for at most an hour),
  and **Try again** starts a new sign-in with the same app and settings without typing anything
  (within 15 minutes, once); **Edit** goes back to the form, where the secret is typed again.
  Going Back from the provider's own error page brings the fields back but not Try again. See
  [When the sign-in fails](docs/providers/gdrive.md#when-the-sign-in-fails). Not yet tried on a
  real account.
- An edit of a remote (**Encode special names** in **Rename**) and a **Reconnect** at the same
  time never undo each other: each writes only onto the stored settings it read. When the
  remote keeps changing through every try, an edit answers 409 `conflict` ("the remote was
  changed meanwhile; try again") and a reconnect returns to Remotes with `oauth_error=conflict`;
  neither changes the remote.
- Google Drive: when two copies of one new file arrive at the same moment (a restarted step of
  the run, or another program), the app keeps the older one and removes its own. If the kept
  copy holds exactly the bytes sent, the file counts as copied; otherwise the item reads
  "another copy of this file reached Google Drive at the same moment …" and the next run copies
  it again.

**Dropbox**

- Dropbox remotes as source and destination, connected with an app you create in your own
  Dropbox App Console (**App folder** for a backup destination, **Full Dropbox** to copy from
  Dropbox or use an existing folder) with its app key and app secret; Reconnect, Rename and the
  app of another remote as for Google Drive and OneDrive. The connect form lists the setup
  steps (the four permissions, the redirect URI, **Allow public clients** on Allow, the "Before
  you connect this app" page). The sign-in uses the app secret and PKCE together; the refresh
  token does not expire, so a remote works until the app is disconnected in the account.
- Files of any size up to about 937 GiB: up to 4 MiB in one request, larger ones in an upload
  session, in parts of at most 96 MiB (each its own step) above the part size; the file at the
  path changes only at the final commit, and a replaced file is committed only if it is still
  the one the app read. Previous versions (server-side copies, up to 100 GiB each), mirror
  deletions with encrypted names (deleted files go to Dropbox's deleted files), Browse,
  downloads, verify and restore.
- Dropbox ignores case: the same rules as OneDrive (a path that differs only in case from what
  is there is refused before anything is written; mirror with plain names is refused). Names
  Dropbox refuses itself (`desktop.ini`, a name ending in a space, …) fail with "the
  destination storage refused this file's name"; names are at most 255 bytes, paths 3,936.
  Paper documents fail as having no downloadable file; a file Dropbox restricts fails with its
  own message; symbolic links are skipped; a team account reaches its own member folder only.
- Small files are written to Dropbox with one commit each, **Parallel transfers** at a time
  rather than up to 6 (each commit takes a lock on the account's files): measured about 64 files
  a minute, 2,000 files in 31 minutes, with no "slow down" answer. A 5 GiB file took about 4
  minutes. Run on one personal account from a deployed Worker; see
  [docs/providers/dropbox.md](docs/providers/dropbox.md) and [What has
  been tested](docs/tested.md).

**pCloud**

- pCloud remotes as source and destination, through pCloud's API in its US and EU regions,
  connected with an app you request under pCloud's **My Apps** (pCloud approves each app by
  hand; **Private** for a backup destination, **All folders** to copy from pCloud; write access
  is part of the app as requested) with its Client ID and Client secret. The sign-in sends no
  password and causes no login email; the region is found by itself. The connect form lists the
  setup steps, says which account the browser will connect, and warns when another remote uses
  the same app: pCloud keeps one sign-in for each app and account. StorageRelay cannot end a
  pCloud sign-in; the texts say where to delete the app (pCloud's Settings, Linked Apps).
- The Reconnect panel of a pCloud remote warns when another remote uses the same app with
  another account: pCloud signs in the account the browser is signed in to, so if that is the
  other remote's account, the other remote stops working until it is reconnected. Not yet tried
  on a real account.
- Files up to about 937 GiB: a file sent in one request goes up under a temporary name and is
  then renamed; a larger one goes in parts of at most 96 MiB into an upload pCloud saves at the
  end. Reads go through pCloud's `readfile` call in pieces of 8 MiB. Previous versions, mirror
  deletions (with plain or encrypted names: pCloud keeps case), Browse, downloads, verify and
  restore. Names up to 1,000 bytes, paths up to 4,000; a folder of more than about 60,000 items
  at a source stops the run before anything is copied. A Crypto folder is not copied (it shows as a failed item).
- Run on one account from a deployed Worker: about 150 small files a minute to pCloud and 90
  from it, a 1 GiB file from SFTP at about 2.9 MiB/s, a 5 GiB file from R2 at about 18.7 MiB/s,
  real folders from OneDrive and from pCloud; see
  [docs/providers/pcloud.md](docs/providers/pcloud.md) and
  [What has been tested](docs/tested.md).

**Browse, verify, restore, settings**

- Browse any remote with names decrypted, and download a file decrypted or as stored, including
  a previous version.
- **Restore…**: a restore job pre-filled from what Browse shows, into a new folder. With
  encrypted names, a file that fails is listed under the name it was being restored under, with
  its stored name on a second line (when the job is unchanged since the run began).
- Verify (quick or full) checks a job's destination without changing it. Its time left is the
  average of the whole run so far; its page says that files are checked a batch at a time (200
  in a quick verify, up to 50 files or 1 GiB in a full one) and, in a quick verify, how long a
  batch takes on this remote.
- A verify run's page points to the failed files of the job's last run: an amber "Verified · N
  failed files in last run" badge, a sentence linking to that run, and a "Failed in last run"
  figure, so a clean verify is not read as a complete backup. The Jobs page's verify line says
  the same, and so does the Runs list when that run is among the runs it shows.
- **Retry failed** on the Run page, and the run's list of deletions.
- Settings export and import, without any secret; the app version on the Settings page.

**Email notifications and access warnings** (see
[Email notifications](docs/notifications.md))

- Optional email notifications through Cloudflare Email Service, off until set up: an opt-in
  `send_email` line in `wrangler.jsonc`, and **Settings → Notifications** with the To and From
  addresses, **Send a test email** (at once, at most one every 20 seconds), the last email sent,
  and the last code Cloudflare refused a send with and what to do about it. Plain text, English,
  times in UTC; a job's or remote's name, counts, a status word, a failed run's reason, times
  and links to the app only: never a path, a file name or a storage provider's text. The reason
  line ("Reason: Dropbox refused access — reconnect the Dropbox remote "Photos" (Remotes →
  Reconnect)") is one of the app's own fixed texts, with codes only; any other error reads "See
  the run page". Each email ends with a link to Settings → Notifications.
- Emails for a run that failed or finished with failed files (a verify that failed or found
  problems), at most one per job and run kind in 24 hours until a run of that kind succeeds;
  reminders before and after a Google Drive or OneDrive remote's reported access end (24 h and
  6 h before, at the end, then daily for 3 days); "Reconnect needed"; a scheduled job skipped 3
  times in a row; a scheduled run not started because a remote needs a reconnect (one email per
  job and remote until it is reconnected). Limits: 5 emails per 5-minute check, 50 in any 24
  hours, retries after 5 min, 15 min, 1 h and 4 h, an email dropped when it is a day old.
- Runs are not started on a remote that needs a reconnect, whether or not email is set up.
  **Run now** and **Verify** answer 409 `reconnect_needed` ("Reconnect Photos first") when a
  Google Drive or OneDrive remote the run would use was refused by its provider or is past the
  access end the provider reported (Verify: the destination only); the scheduler skips such an
  occurrence (audited `schedule.skipped_reconnect`, shown on the job) and does not run it
  later, also after a reconnect. A run already going when the access ends fails.
- A backup or copy run with nothing to copy sends its destination one small request
  that needs the remote's sign-in (the first request of **Test**), so a revoked or expired
  access is found by the next run: it fails "destination refused access — reconnect the
  remote", and an OAuth remote shows "Reconnect needed" with its banner and email. A
  destination that does not answer does not fail such a run.
- **Email me when this job finishes**, a per-job box (both job types, off by default, may be
  changed while a run is going): a run that ends after it was ticked is emailed when it
  succeeds. The settings file carries it; a file without it reads as off.
- A remote of a storage type the app does not know (one a newer release saved in the same
  database) shows on the Remotes page with a note and **Delete** only; the other remotes are
  listed as usual.
- The Remotes page shows when a Google Drive or OneDrive remote's access ends, as the provider
  reported it (Google does for an app in Testing), in red within 2 days; the job editor warns
  under a source or destination whose access ends within 2 days or has ended; a banner on every
  page names the remotes that need a reconnect.
- A skipped scheduled occurrence shows on the job's card and in its editor ("Skipped today
  02:00: the previous run was still running.", or "…: Photos needed a reconnect."), until a
  later backup or copy run of the job starts.
- Audit actions `settings.notifications` (the addresses saved or cleared),
  `settings.notifications_test` (a test email) and `schedule.skipped_reconnect` (a scheduled run
  not started because a remote needs a reconnect). None holds an address or a name.

**Repair after verify**

- A copy that a verify finds missing or damaged is copied again from the source by the job's
  next run.

**Setup page and Settings**

- The "Setup required", "Sign-in required" and "Not allowed" pages have their own stylesheet,
  in light and dark.
- A link to the security policy ([docs/SECURITY.md](docs/SECURITY.md)) on the Settings page.
- The reason the **Mirror deletions** switch is unavailable can be reached with the keyboard
  and is read by screen readers.

**Names the storage holds** (see
[Names and files the app cannot copy](docs/limits.md#names-and-files-the-app-cannot-copy) and
[Encode special names](docs/limits.md#encode-special-names))

- The remote option **Encode special names** for S3-compatible, Google Drive and OneDrive
  remotes: on for new remotes (off when an API request or a settings file creates a remote
  without it; an edit without it keeps the stored value); settings export and import carry it.
  It uses a quote character `‛` (U+201B) and full-width look-alike characters, one reversible
  set per storage type; WebDAV and SFTP have none. Turning it on or off clears what the app
  remembers about the jobs that use the remote: their next run checks every file once more and
  adopts the copies already there.
- S3 keys with an empty part (a key starting with `/`, such as `/backups/db.tar`, or holding
  `//`) and objects whose key ends in `/` and that hold data are copied, and come back with their
  exact keys on an S3 remote with the option on. Keys with a `.` or `..` part stay refused. A
  listed name the app cannot represent (one that still holds `/` below the listed folder, or a
  folder entry that does not end in `/`) fails with the "the server sent this name in a form
  the app cannot address" message, and that run makes no mirror deletions.
- Google Drive names with `/` (`2023/24`) and names `.` and `..` are copied, and come back
  exactly on a Drive remote with the option on.
- OneDrive: names it refuses (`" * : < > ? \ |`, control characters, a dot or space at the end,
  a space at the start, device names such as `con.txt`, `~$…`, `desktop.ini`, `.lock`, `_vti_`)
  are stored under substitutes and read back as the originals.
- Clash detection: with plain names to WebDAV, SFTP or OneDrive, two files whose paths differ
  only in letter case or in Unicode form never overwrite each other: one is copied (the one
  the job already backed up; when none or several were, the first by code point), the others
  fail with a message that names it (or the other folder, when the paths differ at a folder).
  A name of such a group that the destination cannot hold (too long) fails with the limit's
  message instead, and the first name that fits is copied (in a group of up to 16 names).
- With plain names to WebDAV or SFTP, two names that differ only in the dots or spaces at their
  end (`contract.pdf.` and `contract.pdf`) never overwrite each other, as a server on Windows
  takes them for one file: one is copied and the other fails with a message that names it. A
  new file also fails while the job holds the copy of a deleted file under the other name.
- Run warnings for what a scan sees but cannot copy: "N empty folders were not recreated (the
  app copies files only)" and "skipped N files with the app's temporary upload name
  (.ecs-tmp-…)".
- A link loop on the server (a folder that holds itself through a link) stops the scan at once
  with a message saying so.
- A file too large for the job's part size is uploaded with a larger part size, chosen for that
  file (up to 1024 MiB).
- With encrypted names, a name too long for WebDAV, SFTP, Dropbox or OneDrive (over 131 bytes)
  or for Google Drive (over 597 bytes) is stored as nested folders and is copied, skipped when
  unchanged, verified, mirrored, kept as a previous version and restored like any other;
  Browse shows it by its real name ([Long encrypted names](docs/limits.md#long-encrypted-names)).
  Run on real accounts on 2026-12-04 and 2026-12-06: Koofr (WebDAV; copy and unchanged runs)
  and Dropbox (copy, unchanged runs, a quick verify, a restore in the app, mirror deletions, a
  deleted file put back). Previous versions and the offline restore of long names have not run
  on a real account; SFTP, OneDrive and Google Drive are covered by the automated tests only. A
  decrypt job with encrypted names whose source holds one name twice (as one long name and as
  nested folders) restores one and fails the other, and mirror never deletes the copy the other
  one still names.
- Browse shows the original names, and points at the option for a name it would make
  copyable. The folder picker's breadcrumb and the Browse list of all versions show names as
  the storage shows them (a Drive folder `2023/24`); the all-versions list joins folders with
  `›`.

**Messages for files the app cannot copy** (all listed in
[Names and files the app cannot copy](docs/limits.md#names-and-files-the-app-cannot-copy))

- Every message for a refused name, path, type or size says what is wrong, why, and what to do.
- A file's copy never fails with the storage's own error text. Every error a source or
  destination answers with maps to a message that says what happened and what to do: a file
  too large for a WebDAV server's request limit (HTTP 413) or for another destination (HTTP 413
  or S3's `EntityTooLarge`); a full destination (HTTP 507 or the provider's quota error, Ceph's
  403 `QuotaExceeded` included); refused access (HTTP 403) and failed authentication (HTTP 401
  or the storage's credential error, such as S3's `InvalidAccessKeyId`), each naming the side;
  a file locked at the storage (HTTP 423); a conflict (HTTP 409); a folder or upload removed
  during the run (HTTP 404); an archived S3 object; OneDrive's case conflict; a size that
  differs after the upload. Anything else reads as a text with the HTTP status and the
  provider's error code only (never its message, a URL or a path).
- A file whose temporary errors outlast the retries reads "not copied this time: every try met
  a temporary error (CODE) … the next run tries again" (or the locked text for HTTP 423).
- A name a WebDAV destination refuses with HTTP 405 reads "the destination does not accept a
  character in this name (such as an emoji)", with what to do: Koofr refused a name with an
  emoji, in its own web app too (measured with one name).
- A WebDAV server that shows a new folder or file only after a delay (seen on Koofr): a 404
  for a folder or a file the run has just created is tried again (a rename into place after 1,
  2 and 4 seconds, an upload with the file's next attempt). When the 404 outlasts the retries,
  the file fails with "the destination kept answering that a folder or a file this run had just
  created there is not found (HTTP 404, CODE)", and the next run tries it again. Not yet
  confirmed on Koofr.
- One bad item fails only itself: a folder more than 64 levels deep fails as one placeholder
  item (unless the path looks like a link loop), and a WebDAV name the server sends in a form
  the app cannot address (not UTF-8, for example) fails only that item. Both stop that run's
  mirror deletions.
- Decrypt jobs skip files this app did not encrypt (`.DS_Store`, `Thumbs.db`, a README put
  into the backup) as skipped items with a warning, so a strict decrypt job ("Mark the run
  failed if any file fails") is not failed by them. A ciphertext file renamed by hand is such a
  stray too, so a decrypt job with mirror deletions deletes the restored copy of its old name
  (the usual approval and versions rules apply). A decrypt run that finds files but none
  encrypted with this key fails with a message to check `MASTER_KEY` and the source folder.

### Security

- Only the address in `ALLOWED_EMAILS` may use a deployment, whatever the Access policy admits:
  a second gate behind Cloudflare Access, so an Access rule that admits more people (for example
  every member of the Cloudflare account) does not let them in. Nobody gets in while it is
  missing, malformed or lists more than one address. A refused sign-in is recorded in the audit
  log as `access.refused`, at most once per address per hour. The "Setup required" page never
  shows the configured value (for several addresses it says how many, never which), and the
  "Not allowed" page shows only the visitor's own address. A value that could look right but
  never match (an invisible character, a space other than an ASCII one, double quotes, angle
  brackets, `mailto:`) is refused, and a sign-in address holding an invisible character or such
  a space is refused.
- Tests prove that the app's own Access and CSRF checks run on paths that hold an encoded line
  terminator.
- `undici` and `zod`, which only the development tools use, are pinned to fixed versions through
  `overrides`; `npm audit` reports no vulnerabilities.
- Dependency rules: exact pins, every locked version more than 14 days old (checked in CI), no
  install script of any dependency runs, and CI checks the exact list of packages inside the
  Worker bundle.
- The dependency check binds every lockfile entry to its own tarball on the public npm registry
  and to the integrity value the registry publishes, and allows nothing in `.npmrc` but comments
  and `ignore-scripts=true`; it refuses a different registry before it makes any request.
- [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) lists the third-party packages built into the
  deployed app, with version, licence, source and licence text. `npm test` checks that every
  package that ships has a permissive licence (MIT, BSD, ISC, Apache-2.0, Unlicense and the like)
  and that the notices list exactly those packages at their locked versions and licences, each
  with its source and a licence text of that licence with its copyright line. The
  `vendor/cpu-features-stub` package declares Apache-2.0, the licence of this project's own
  code.
- S3 endpoints, WebDAV addresses, SFTP hosts, and the upload, download and copy addresses that
  Google Drive and OneDrive return must name a public host: private, loopback, link-local,
  documentation and other non-public addresses in any spelling, and local names, are refused
  when a remote is saved and again before it is used.
- Every request that reads from a storage service (S3-compatible, WebDAV, Google Drive,
  OneDrive) or a sign-in service bypasses Cloudflare's cache, so the cache never changes such a
  request and no file bytes can be kept in it (confirmed on a deployed Worker on 2026-12-01).
  Requests that write, move or delete, and every Dropbox request, are never cached by
  Cloudflare. When an S3-compatible service refuses a size request without saying why, the app
  asks once more for the file's first byte to read the reason: a wrong key or signature reads
  "authentication failed on source — reconnect the remote".
- While an S3 multipart upload is open, its run item records the exact object key it began
  under, the remote's root prefix included, and the part size, in clear beside the sealed upload
  state (see [docs/SECURITY.md](docs/SECURITY.md)); no endpoint, bucket or credential. The next
  run aborts an upload left open by a stopped run at that key, also after **Encode special
  names** was turned on or off.
- API reads that the browser marks as coming from a sibling host (`Sec-Fetch-Site: same-site`),
  as well as from another site, are refused.
- The Worker refuses a `MASTER_KEY` that is the published example key or has all bytes equal,
  and an `APP_SECRET` equal to `MASTER_KEY` (after sign-in only; the public setup page does not
  say why). The decoded master key is wiped from memory once the subkeys are derived. See
  [Your encryption key](docs/deploy.md#your-encryption-key).
- A retried part of a large file read from Google Drive or OneDrive (or from an S3-compatible
  store whose ETags do not look like content MD5s) restarts the file under a fresh key instead
  of being encrypted again under the key already used, up to 10 times in a run.
- Names holding a NUL character or an unpaired surrogate are refused in every listing (a failed
  item), and a listing cursor holding NUL fails the scan.
- Overlapping attempts of a transfer step never mix two uploads in one file.
- Requests to Google Drive and OneDrive, and token requests, time out instead of waiting for the
  step's hour.
- A OneDrive upload never replaces a folder, a notebook or a shortcut at its path.
- A Google document whose export fails is not treated as deleted, so it never becomes a mirror
  deletion.
- A failed Google Drive or OneDrive sign-in is kept for one **Try again**: its start request,
  sealed with the credential key, for 15 minutes, single use, only for the same Access identity
  and origin, behind a random token of which D1 holds only the SHA-256; the typed client secret
  is in it only when one was typed, and the secret never reaches the browser, the address, a log
  or the audit log. The token appears once in the error redirect's address, so like the
  callback's `code` and `state` it can show in Cloudflare's request logs. See
  [docs/SECURITY.md](docs/SECURITY.md#what-the-app-relies-on).
- The offline `restore` and `versions restore` write each file only into folders they checked
  (macOS and Linux), so an output folder, or a folder inside it, replaced by a link while they
  run cannot send a file outside it. On Windows they do not have this guard
  ([Recovering a backup without the app](docs/recovery.md)).
- A remote of a storage type the app does not know is never unsealed: apart from **Delete**,
  every use of it stops before its saved settings are opened. A job cannot be created with it
  or pointed at it, and a job that uses it cannot be run, verified or browsed (it can still be
  renamed or disabled); the scheduler skips such a job and says why on the Jobs page.
- An S3-compatible or WebDAV server cannot pick another storage type's message with its own
  error code: a code the app's adapters use for a message of their own is ignored, and the
  error is read by its HTTP status alone. Codes with a general meaning (a full destination,
  refused access, a locked file, reconnect) are still taken from the server.
- XML replies from storage servers (S3-compatible and WebDAV) are read in one pass, so a reply
  full of markers that never close takes time in proportion to its size.
- A pCloud call refused for its saved token writes one log line, `pcloud: token refused` with
  pCloud's result number (or `http401`), and nothing else ([docs/SECURITY.md](docs/SECURITY.md)).

### Known limits

- See [Limits](docs/limits.md).
- Emails have their own limits (5 per check, 50 a day, dropped after a day, a rare repeat):
  see [Email notifications](docs/notifications.md). A run that meets an
  expired access while it runs fails rather than waiting for the reconnect, and an occurrence
  skipped for a reconnect is not run later.
- Cloudflare limits each request body a Worker sends to 100 MiB. A WebDAV file can be at most
  96 MiB (WebDAV has no standard upload in pieces) and is refused before anything is sent;
  back larger files up to S3-compatible storage, Google Drive, OneDrive or Dropbox, or exclude
  them. S3-compatible parts and single uploads are at most 96 MiB, whatever the job's part
  size, so the largest file there is about 937 GiB (10,000 parts); the message for a larger
  file names the part size it was measured with. Google Drive, OneDrive and SFTP take parts of
  up to 1024 MiB.
- On an SFTP remote set to take whole files only, a file is at most 2 GiB as stored, starts
  again from its first byte after an interruption, shows no progress until it is in place, and
  a cancel cannot interrupt its write
  ([A server that takes whole files only](docs/limits.md#a-server-that-takes-whole-files-only)).
- **pCloud is not offered over WebDAV.** Its WebDAV access needs your account password, and with
  two-factor login each new sign-in waits for an email confirmation, so scheduled backups over
  WebDAV cannot work. Use the pCloud storage type
  ([docs/providers/pcloud.md](docs/providers/pcloud.md)).
- With plain names, a WebDAV or SFTP server that keeps `Report.txt` and `report.txt` apart
  still gets only one of them (the app cannot tell whether a server does); use encrypted names
  to keep both.
- Every run checks every file of its job, so D1 rows written grow with the number of files and
  folders ([D1 rows written](docs/cost.md#d1-rows-written)). With real file names on a Dropbox,
  OneDrive, WebDAV or SFTP destination, a file renamed only in capital letters costs several
  rows on every later run instead of about 1.
- Long encrypted names
  ([Long encrypted names](docs/limits.md#long-encrypted-names)): on OneDrive, whose whole path is
  limited to 400 bytes, a name of 219 bytes or more cannot be stored with encrypted names; a
  backup that holds whole names over 255 characters (S3, R2, B2, Google Drive) cannot be
  downloaded to a local disk as it is; a backup copied to a storage type with another name
  limit and continued there holds the names between the two limits twice; **Restore…** on one
  file is not available for a long name of 603 bytes or more (restore its folder); mirror
  deletions leave a long name's emptied folders at the destination.
- A run in progress keeps running the version of the app it started with; an update changes
  only the runs started after it (a very long run that goes on in a fresh Workflow instance may
  take up the new version from there; see the deploy guide's
  [update steps](docs/deploy.md#manually-from-your-computer)).
