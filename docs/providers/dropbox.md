# Dropbox storage

StorageRelay reaches Dropbox through its HTTP API v2, signed in with OAuth 2.0 to an app you
create in your own Dropbox App Console. A Dropbox remote can be a job's source or its
destination, with files of any size up to about 937 GiB in parts of at most 96 MiB, previous
versions and mirror deletions (with encrypted names). It is the first destination besides
S3-compatible storage that takes a file over 96 MiB from this app (see
[Limits](../limits.md)).

**Status: beta.** Run on one real personal Dropbox account from a deployed Worker,
2026-11-28 to 2026-12-01, as a destination and as a source; the results are under
[What was run on a real account](#what-was-run-on-a-real-account). Every other Dropbox test ran
against the app's in-memory fake (`test/fakes/fake-dropbox.ts`).
[What has been tested](../tested.md) has the whole list.

A remote has these fields:

| Field | Meaning |
| --- | --- |
| Name | The remote's name in the app |
| App key | The app's **App key**, from the App Console's Settings tab |
| App secret | The app's **App secret**. Stored encrypted; never shown again, never pre-filled |

There is no folder field: a remote is the account's own Dropbox (or the app's folder, see
[Creating the app](#creating-the-app)), and each job picks its folder. There is no **Encode
special names** option for Dropbox. After **Connect**, the list shows the remote as
"Dropbox · <email>" (or "Dropbox · team account · <email>").

The app secret and the refresh token Dropbox issues are stored in D1 encrypted (AES-256-GCM
under a key derived from `APP_SECRET`); the short-lived access token is cached in its own table,
encrypted the same way. None of them appears in logs, API responses or error messages.

## What it covers

- **The account's own Dropbox only.** With a team (Business) account the remote works in your
  own member folder; team folders and team spaces are not reached. **Test** says so for a team
  account, and so does a note under the remote's row.
- **Files and folders**, as a source and as a destination.
- **Dropbox Paper documents** and other files Dropbox does not let anyone download cannot be
  copied: each is a failed item, `not copied: this item has no downloadable file (… a Dropbox
  Paper document) …`. Measured on a real account: a Paper document in a source folder was
  listed this way and the other files were copied.
- **Symbolic links** are never followed: each is a skipped item, counted in the run's warning
  "skipped N links or special files".
- **A file Dropbox restricts** (for example after a copyright claim) cannot be read: it fails
  with `not copied: the source does not allow this file to be downloaded …`.

## Creating the app

The **Connect** form shows these steps with your app's exact redirect URI and a Copy button;
this section explains them. Do every step before the first **Connect**.

1. **Create the app.** In the Dropbox App Console (<https://www.dropbox.com/developers/apps>),
   choose **Create app**, then **Scoped access**. For the access type:
   - **App folder** for a backup destination. The app sees only a folder of its own, which
     Dropbox makes at `Apps/<app name>` in your Dropbox. Dropbox's approval page then says the
     app works "only within the Apps › <app name> folder". Jobs, Browse and the folder picker see
     that folder as the top of the remote, and every file the app writes lands under it.
   - **Full Dropbox** to copy from Dropbox, or to use a folder you already have.

   The access type is chosen at creation and cannot be changed later. Give the app a name.
2. **Add the permissions.** On the **Permissions** tab, tick **account_info.read**,
   **files.metadata.read**, **files.content.read** and **files.content.write**, then click
   **Submit**. A remote keeps the permissions the app had when it signed in: a permission ticked
   later needs a **Reconnect** of every remote that uses the app.
3. **Add the redirect URI.** On the **Settings** tab, under **OAuth 2 → Redirect URIs**, add
   exactly:

   ```
   https://<your app's address>/api/oauth/callback/dropbox
   ```

   `<your app's address>` is the host you open the app at; the form shows the exact URI for the
   address you are using. Without it, Dropbox refuses the sign-in with "Invalid redirect_uri".
4. **Allow public clients.** On the same tab, under **OAuth 2**, set **Allow public clients
   (Implicit Grant & PKCE)** to **Allow**. The app signs in with PKCE as well as the app secret.
   With **Disallow**, Dropbox refuses the sign-in (Connect and Reconnect) before its approval
   page with "PKCE disallowed for this app". Measured: the token refresh of a connected remote
   works with either setting, so only a Connect or Reconnect needs it.
5. **Copy the app key and secret.** On the same tab, copy the **App key** and the **App secret**
   (choose **Show**). Paste them into the app's form, choose **Connect** and sign in with the
   Dropbox account the remote should use. Dropbox may first show a page
   that starts "Before you connect this app": choose **Continue**, then **Allow** on the
   approval page.

**Development status is enough.** A new app is in development status: only the account that
created it can connect to it. To connect another Dropbox account, first click **Enable
additional users** on the app's **Settings** tab. That step was not tried: no second account
was at hand.

## Reconnect

**Reconnect** (on the remote's row) signs in again and replaces the stored refresh token. The
app key stays; you may paste a new app secret, or leave the field empty to keep the stored one.
Dropbox shows its approval page on every Connect and Reconnect, also when the browser is already
signed in (measured). You must sign in to **the same Dropbox account** (the app compares the
account's id); another account fails with "You signed in with another account or drive than this
remote uses" and changes nothing. That refusal is covered by tests only: no second account was
at hand.

**Access does not expire by itself.** Dropbox's documentation says its refresh token lasts until
it is revoked, so a remote left unused needs no reconnect. Measured: a run 12.5 hours after the
connect, and another about 21 hours after the last refresh, got a new access token and worked.
Access ends when you disconnect the app under your Dropbox account's **Connected apps**, or when
the app is deleted in the App Console.

The row shows **Reconnect needed** when Dropbox refused the stored authorization during a run, a
folder listing or a **Test**:

- "Access was revoked or has expired. Reconnect to sign in again." Dropbox refused the refresh
  token (`invalid_grant`), for example after you disconnected the app (measured).
- "Dropbox refused the app key or the app secret. Reconnect with a new app secret." Dropbox
  refused the app's own credentials (`invalid_client` or `unauthorized_client`).

Measured on a real account (2026-11-30): after the app was disconnected in the account, the next
run with something to change at Dropbox failed with "destination refused access — reconnect the
remote", the row showed **Reconnect needed** with the banner on the Remotes and Jobs pages, and
two emails came at the next 5-minute check: "needs a reconnect" for the remote, and the failed
run (since then that email also has a "Reason:" line naming the remote to reconnect).
**Reconnect** cleared it, and the next run succeeded. A run with
nothing to copy also checks its destination with one small request, so a revoked access is found
by the next run whatever it has to do. While the row shows **Reconnect needed**, **Run now** and
**Verify** of a job that uses the remote are refused, and its scheduled runs are not started
(see [Email notifications](../notifications.md)).

**Deleting a remote does not revoke its access at Dropbox.** Disconnect the app under your
account's **Settings → Connected apps** if you no longer use it.

**Permissions changed later.** A permission ticked or unticked in the App Console after a remote
connected does not reach that remote's access: **Reconnect** it. A missing permission shows on
**Test** as "the Dropbox app lacks a permission this app needs — tick it on the app's
Permissions tab, then reconnect".

## Several accounts with one app

One Dropbox app can serve several accounts, one remote each, as for
[OneDrive](onedrive.md#several-accounts-with-one-app): **Add a remote** → **Dropbox** → **Use
the app of another remote**, then sign in with the other account. The Worker copies the app
key and secret from the chosen remote; the secret never reaches the browser. The app must have
**Enable additional users** on first. A reconnect with a newly typed app secret can save it for
the other remotes of the same app (the box "Also save the app secret for …"). Not tried on a
real account (no second account).

## The connect flow and your logs

- **Connect** posts the app key and secret to the Worker, which answers with Dropbox's sign-in
  address (`www.dropbox.com/oauth2/authorize`); the browser goes there in the same tab. Dropbox
  sends the browser back to `/api/oauth/callback/dropbox?code=…&state=…`, still behind
  Cloudflare Access.
- The `state` is valid **once**, for **10 minutes**, for the Access user who started the flow, on
  the same address. **The authorization code appears once in the Worker's request log**, because
  it is part of that callback address; it is useless after the app redeemed it.
- **A failed code exchange writes one log line**, `oauth exchange failed` with the provider, the
  HTTP status and Dropbox's OAuth `error` code, never a description, the code, the secret or the
  redirect URI. Measured with a wrong app secret: `{ provider: "dropbox", status: 400, error:
  "invalid_client" }`, and the page said "The provider did not complete the sign-in. Check that
  the app key, the app secret and the redirect URI match the app registration, then connect
  again."
- **Try again** and **Edit** after a failed sign-in work as for Google Drive and OneDrive (see
  [When the sign-in fails](onedrive.md#when-the-sign-in-fails)). Not tried on a real Dropbox
  account.
- **Changing the app's address.** Add the new redirect URI in the App Console before you connect
  or reconnect from the new address; connected remotes keep working.

## Names and paths

- **`\` in a name** is refused by the app before anything is sent: `not copied: the name
  contains \ and this destination cannot hold it in a name …`. Dropbox's help page says `/` and
  `\` are never allowed in a name; what Dropbox itself answers was not tried.
- **Names Dropbox refuses itself** fail with `not copied: the destination storage refused this
  file's name …`. Measured on a real account: `desktop.ini` and a name ending in a space.
  Others are reported (`thumbs.db`, `.ds_store`); not tried.
- **Accepted on a real account:** names with `:`, `<`, `*`, `?` and an emoji.
- There is no **Encode special names** for Dropbox. Encrypted names (lower-case letters and
  digits) never hit any of these rules.
- **Length.** A name may be at most 255 bytes (UTF-8) and a whole path at most **3,936 bytes**,
  from the remote's top (the app folder for an App-folder app), the job's folder included. A
  longer one fails with `name too long for this destination: …` or `path too long for this
  destination: N bytes, the limit is 3936. …`. Measured with plain ASCII names: a name of 255
  characters was accepted and 256 refused; paths of 4,000 characters were accepted and nothing
  longer was tried. The app keeps 64 bytes for the `/Apps/<app name>` prefix of an App-folder
  app; whether Dropbox counts that prefix was not measured. With encrypted names each name grows
  to about 1.6 times its length plus 45 characters, so an encrypted name over 255 characters (a
  name over 131 bytes) is stored as nested folders named `0…` ending in an entry named `1…`,
  each at most 143 characters, which the app and the offline tool read as one name (see
  [Long encrypted names](../limits.md#long-encrypted-names)). A 255-byte name takes 460 bytes of path that way.
  Dropbox's help page on file names says paths must be fewer than 260 characters: a longer
  path, which the API accepts, may not sync to Dropbox's desktop app on Windows.
- **Unicode form.** Dropbox stores names in composed form (NFC; measured for one character).
  The app compares names in that form, so a name typed decomposed at the source is found again.
- **Case.** Dropbox ignores case: `Report.txt` and `report.txt` are one file, `Docs/` and
  `docs/` one folder. The rules are the same as on OneDrive
  ([Case](onedrive.md#names-and-paths)). With plain names:
  - Of two source files whose paths differ only in case, one is copied and the others fail with
    `not copied: the name differs only in upper/lower case from “…” in the same folder …`.
    Measured: `A.txt` was copied and `a.txt` failed, nothing was overwritten, and the next run
    failed `a.txt` again (it was not taken for a file already copied).
  - A file whose path differs only in case from what is already at Dropbox, in its name or in a
    folder above it, fails before anything is written with `not copied: an item whose path
    differs only in upper/lower case is already at the destination (the storage ignores case).
    Rename one of the two at the source, delete the old copy at the destination, or use
    encrypted names`.
  - **A file or folder renamed only in case at the source** fails that way, with every file
    under a renamed folder, on every run, until you delete or rename the old item at Dropbox.
    Nothing is overwritten or deleted meanwhile. With previous versions on, also delete its old
    folder under `.ecs-versions/`. Covered by tests; not tried on a real account.
  - **Type the job's destination folder exactly as Dropbox shows it** (or pick it in the folder
    picker).
  - **Mirror deletions with plain names are refused** on a Dropbox destination (the job editor
    says so). With encrypted names none of this can happen.

## How files are written

- **Files up to 4 MiB** are written with one upload request. A file the job has not copied
  before is sent at once, as a new file that may not replace anything (each folder on the way is
  read for the case rule: once per step when it is there, again for each file while it is
  missing). A file the job copied before is read first and
  replaced by its revision (below), so it costs two requests.
- **Something already at a new file's path.** When a file with other bytes is there, Dropbox
  refuses the new file; the app then reads the item and replaces it by its revision. A file there
  with the same bytes is left as it is. A file there whose name differs only in case makes the
  file fail, and a folder there is never touched.
- **Measured** (2026-12-19, plain, from Cloudflare R2): each case above, made by hand, ended as
  described, the same bytes under another case included; 2,000 new small files went with one
  look that found nothing per new folder, not per file.
- **Larger files** go through an upload session. A file of at most 96 MiB (and at most the job's
  part size) is one session of its own: a start, one request with the data, a finish. A larger
  file goes up in parts of the job's part size or 96 MiB, whichever is smaller (the job form says
  so under **Part size for big files**), each part its own Workflow step, all into one session.
  Before each part the app asks the session for its offset with an empty request, so a part whose
  earlier attempt landed is never sent twice. **The file at the path changes only at the
  finish**, the last request. The largest file is 10,000 parts of 96 MiB, about 937 GiB.
- **Measured** (2026-11-30 and 2026-12-01): a 289 MB file in 3 parts, a 5 GiB file in 54 parts,
  and 9 files of 128 MB to 978 MB in 2 to 10 parts each, every part on its first try.
- **A replaced file is never overwritten blindly.** A replacement commits only if the file at
  the path is still the one the app read (Dropbox's `rev`); if another app changed it in between,
  the app reads it once more and commits again.
- **Notifications.** Every commit is sent with `mute`, so a backup does not raise notifications
  on your Dropbox desktop apps. The file's modification time at Dropbox is the time of the
  upload, not the source's.
- **An interrupted large upload.** A session lasts 7 days. A file whose parts stop for longer
  (or whose folder is removed during the run) fails with `not copied this time: the destination
  no longer has the folder or the upload this file was going to — something removed it during the
  run. Run the job again` when it meets a part, or `the destination no longer has this upload (it
  may have completed without being recorded) — the next run uploads the file again` when it meets
  the finish. Either way the next run uploads the file again from its first part.
- **A cancelled run.** A file only partly sent starts again in the next run. Measured: the
  unfinished part of a cancelled run did not count against the account's space (read 46 minutes
  after the cancel); a 5 GiB file cancelled while it was being sent showed 0 bytes copied, and
  the next run sent it again from its first part. Dropbox has no request to drop a session; it
  ends by itself after 7 days.
- **A lost answer to the finish.** The app sends the same finish again. Dropbox answered a
  repeated finish with the file the first one made (measured once, for a new file). What is not
  promised: that a lost answer never costs a second copy. When Dropbox no longer knows the upload,
  the file fails with the "no longer has this upload" text above and the next run copies it
  again. With previous versions on, that next run keeps the copy already there as a version, so
  keep at least 2 versions. The longer cases (a repeat with a replacement, a repeat after the
  file changed) were not measured.
- **A file changed while its folder is being listed.** Dropbox can list such a file twice. The
  app keeps the first listing, so the copy finds another file than the one listed and fails
  "source changed" once; nothing of it is written, and the next run copies the new bytes.
- **A folder at a file's path** (or a file where a folder must go) is never overwritten: the file
  fails `not copied: at the destination a file and a folder would need the same name …` before
  anything is sent.

## Previous versions and mirror deletions

- **Previous versions** are server-side copies into `.ecs-versions/<path as stored>/<run time>`.
  Measured: versions were kept for files replaced and for files mirror deleted, and the app's
  Browse listed them with their real names.
- **A version over 100 GiB is not kept.** The app copies a previous version only up to 100 GiB.
  Replacing a larger file at Dropbox, on a job with previous versions on, fails that file with
  `not copied: the copy already at the destination is over 100 GiB, too large to keep as a
  previous version on S3 …` (the text names S3; it applies to Dropbox too) and the file is not
  overwritten.
- **Deletions go to Dropbox's deleted files.** A file the app deletes (mirror, or a version
  pruned) can be restored from **Deleted files** on the Dropbox website for as long as your plan
  keeps it. Dropbox says deleted files do not count against your space. The app never deletes
  permanently. Measured: three mirror deletions showed in Deleted files.
- **Mirror deletions** need encrypted names (see [Names and paths](#names-and-paths)).

## Browsing, verifying and restoring

- **Permissions.** Browse, downloads and verify only list and read; they never write, move or
  delete anything. They use the access the remote was connected with (there is no read-only
  connection).
- **Downloads** check the file's content hash in the same request: a file replaced between the
  download link and the download is refused before any byte is sent.
- **Measured:** a quick and a full verify of an encrypted backup (100 objects, 292 MB, about 1 to
  2 minutes; a 5 GiB file in 6 minutes), every object authenticated; a 289 MB encrypted file
  downloaded from Browse and decrypted in about 3.5 minutes (1.3 to 1.9 MB/s); a restore job
  from an encrypted backup with encrypted names to Koofr, which wrote every file under its real
  name (its 289 MB file failed at Koofr's WebDAV limit of 96 MiB, as expected there).
- **A full verify downloads every file** of the backup. Dropbox does not bill downloads.

## Limits and speed

- **One commit per file.** Each change to a Dropbox account takes a lock on the account's
  files, so the app writes small files to Dropbox **Parallel transfers** at a time (the job's
  **Advanced** setting, 2 by default), not up to 6 as on other storage types, and files over
  4 MiB **Parallel transfers** at a time too. It reads up to 4 small files at once from Dropbox
  and lists up to 4 folders at once.
- **Measured** on one personal account from a deployed Worker:
  - 2,000 small files from DigitalOcean Spaces in 31 minutes, about 64 files a minute (each
    write took about 1.9 s), with no "slow down" answer from Dropbox and no wait;
  - 2,000 new small files from Cloudflare R2 (2026-12-19) at about 75 files a minute, with no
    "slow down" answer;
  - a 5 GiB encrypted file from DigitalOcean Spaces in about 4 minutes, about 22 MB/s;
  - a real folder of 135 files, 4.2 GB, from OneDrive in about 23 minutes: 126 small files in
    about 11 minutes and 9 large ones (2.66 GB) in about 12; the next run found all 135
    unchanged in under a minute.
  Reading many small files from Dropbox was not timed.
- **Rate limits.** Dropbox answers "slow down" (HTTP 429, or a busy lock on the account) when a
  run sends too much; the app waits as Dropbox asks and retries. The run takes longer but does
  not fail for it. None was met in the 2,000-file run.
- **Storage full** fails the file with `not copied: the destination is full or over its quota
  …`.
- **Every API request** goes to `https://api.dropboxapi.com` or `https://content.dropboxapi.com`
  with the access token, and redirects are never followed. No address from an answer is ever
  fetched.
- **Timeouts.** A request whose answer does not start within 2 minutes is given up and retried.
  A request that carries file data gets time by its length, as if sent at 1 Mbit/s and never
  less than 5 minutes (13.4 minutes for 96 MiB), because Dropbox answers only once it has read
  the whole body. A download that has started is never cut by this.
- **Large files read from Dropbox need a steady connection.** Each ranged read is checked
  against the file's content hash in the same answer, but the app does not rely on that
  check to encrypt a retried part again under the same key. So when a part of a large file read
  from Dropbox must be retried, the whole file starts again under a fresh key, at most 10 times
  in a run, as for Google Drive and OneDrive.

## What was run on a real account

On one personal Dropbox account, from a deployed Worker (2026-11-28 to 2026-12-01):

- **Sign-in:** the setup steps above, each problem as described (the redirect URI missing, "Allow
  public clients" on Disallow, a wrong app secret); Connect and Reconnect with the approval page
  each time; an App-folder app, whose files landed under `Apps/<app name>` and whose Browse
  showed only that folder; the token refresh after 12.5 and about 21 hours, with "Allow public
  clients" on Allow and on Disallow.
- **As a destination:** from Koofr (WebDAV), DigitalOcean Spaces and OneDrive; encrypted and
  plain; encrypted names; previous versions and mirror deletions; the names listed above; 2,000
  small files; files of 289 MB to 5 GiB in parts; a cancelled run and the run after it; a quick
  and a full verify; a Browse download; the app disconnected in the account, then reconnected.
- **As a source:** to Koofr, plain, and a restore (decrypt) job with encrypted names; on
  2026-12-02, to Google Drive, plain (6 small files; the Paper document listed as not copied).

**Not tried on a real account:** a second account (Enable additional users, Use the app of
another remote, a reconnect with another account); a team account; Try again after a failed
sign-in; a path near the 3,936-byte limit; a file renamed only in case at the source; a lost
answer to a finish; a session older than 7 days; a version over 100 GiB; reading many small
files from Dropbox at speed.

## Error messages

| Message | Meaning |
| --- | --- |
| `not copied: the name contains \ and this destination cannot hold it in a name …` | A plain name with `\` |
| `not copied: the destination storage refused this file's name …` | A name Dropbox never stores (`desktop.ini`, a name ending in a space, …) |
| `name too long for this destination: N bytes, the limit is 255. …` | One name is over 255 bytes |
| `path too long for this destination: N bytes, the limit is 3936. …` | The path is over 3,936 bytes (`… with encrypted names: …` with encrypted names) |
| `not copied: the name differs only in upper/lower case from “NAME” in the same folder …` | Plain names: another source file's path differs only in case (or `… only in Unicode form …`); one of them is copied |
| `not copied: an item whose path differs only in upper/lower case is already at the destination …` | The file's name, or a folder above it, differs only in case from what is already at Dropbox; nothing was written |
| `not copied: this item has no downloadable file …` | A Paper document or another file Dropbox cannot download, on a source |
| `not copied: the source does not allow this file to be downloaded …` | Dropbox restricts the file (`path/restricted_content`) |
| `not copied this time: the destination no longer has the folder or the upload this file was going to — something removed it during the run. Run the job again` | A part met an upload session that ended (after 7 days), or a folder on the path was removed during the run; the next run starts the file again |
| `the destination no longer has this upload … the next run uploads the file again` | The finish met a session Dropbox no longer knows (see [A lost answer to the finish](#how-files-are-written)) |
| `not copied: the destination is full or over its quota …` | The Dropbox is full |
| `not copied: the destination refused access to this file or folder …` (or `the source …`) | Dropbox answered `no_write_permission` or `access_restricted`, or HTTP 403; it never asks for a reconnect |
| `not copied: at the destination a file and a folder would need the same name …` | A folder is at the file's path, or a file where a folder must go; nothing was written |
| `not copied: the copy already at the destination is over 100 GiB …` | Previous versions on, and the file to replace is over 100 GiB |
| `not copied: the destination answered that the file conflicts with what is there (HTTP 409) …` | Only for a Dropbox error that names a conflict; Dropbox's other errors (all HTTP 409) never read this |
| `not copied: the … answered with an error the app has no advice for (DETAIL) …` | Any other error; DETAIL is Dropbox's error code (its tags joined with `_`, or a bare code such as `locked`), never its message |
| `destination refused access — reconnect the remote` (or `source …`) | The run's error when Dropbox refused the authorization; see [Reconnect](#reconnect) |
| `Dropbox access was revoked or expired — reconnect` | **Test** after Dropbox refused the authorization |
| `Dropbox answered with another account than the one this remote was connected to — reconnect` | **Test** when the access now belongs to another account |
| `the Dropbox app lacks a permission this app needs — tick it on the app's Permissions tab, then reconnect` | **Test** when a permission is missing |
