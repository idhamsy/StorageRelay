# pCloud storage

StorageRelay reaches pCloud through pCloud's API (`api.pcloud.com`, or `eapi.pcloud.com` for an
account in pCloud's EU region), signed in with OAuth 2.0 to an app you request in your own pCloud
account. A pCloud remote can be a job's source or its destination, with files up to about
937 GiB in parts of at most 96 MiB, previous versions and mirror deletions.

**Status: beta.** Run on one real pCloud account (US region) from a deployed test Worker,
2026-12-10 to 2026-12-18, as a destination and as a source, with real data and a 5 GiB file;
the results are under
[What was run on a real account](#what-was-run-on-a-real-account). Every other pCloud test ran
against the app's in-memory fake (`test/fakes/fake-pcloud.ts`).
[What has been tested](../tested.md) has the whole list.

A remote has these fields:

| Field | Meaning |
| --- | --- |
| Name | The remote's name in the app |
| Client ID | The app's **Client ID**, from the app's **Details** in pCloud's My Apps |
| Client secret | The app's **Client secret**, from the same tab. Stored encrypted; never shown again, never pre-filled |

There is no folder field: a remote is what the app may reach in the account (see
[Creating the app](#creating-the-app)), and each job picks its folder. There is no **Encode
special names** option for pCloud. After **Connect**, the list shows the remote as
"pCloud · US · <email>" (or "pCloud · EU · <email>").

The client secret and the token pCloud issues are stored in D1 encrypted (AES-256-GCM under a
key derived from `APP_SECRET`). Neither appears in logs, API responses or error messages.

## Why a pCloud type

pCloud's WebDAV access signs in with your account password, and with two-factor login each new
sign-in waits for an email confirmation, so a scheduled backup cannot use it (see
[Provider guides: pCloud](../providers.md#pcloud)). The pCloud type signs in once, in your
browser, and keeps a token: a token is not a login, so a run sends no password and causes no
confirmation email. Measured: no pCloud login email over a week of test runs (2026-12-10 to
2026-12-17), during which two jobs ran every hour for three days.

## What it covers

- **Files and folders**, as a source and as a destination.
- **Crypto folders** at a source fail: "folder not scanned, nothing inside was copied: it is a
  pCloud Crypto folder …". To copy its files, put copies of them in a folder outside the Crypto
  folder at pCloud. Seen on a real account: the Crypto folder was not copied.
- **Folders shared with you** were not tried. A folder you may only read fails every write into
  it with pCloud's code 2003 (see [Troubleshooting](#troubleshooting)).

## Creating the app

pCloud approves every app by hand, and every copy of StorageRelay needs an app of its own: pCloud
accepts only the redirect URIs entered in the app, and each copy has its own address. The
**Connect** form shows these steps with your app's exact redirect URI and a Copy button; this
section explains them.

1. **Request the app.** Sign in at pCloud and open **My Apps**
   (<https://docs.pcloud.com/my_apps>). Choose **New app** and fill in **Request new
   application**:
   - **App name**: one you will recognise, for example StorageRelay.
   - **Application Type**: **Personal use**.
   - **Folder access**: **Private** for a backup destination, or **All folders** to copy files
     from pCloud (see below).
   - **Write access**: **Yes**.
   - **Website**: a site of your own, or this project's (storagerelay.com).
   - **Expected number of users**: **1**.
   - **Reason**: what the app is for, for example "Encrypted backup of my own pCloud files with
     StorageRelay, a self-hosted open-source backup tool."
2. **Wait for the approval.** pCloud emails "Your app request was approved"; ours came after
   about 4 days. You cannot connect before that. If pCloud refuses the request, the pCloud type
   cannot be used with that account.
3. **Add the redirect URI.** Open the app in **My Apps**. Under **Settings**, paste into
   **Redirect URIs** exactly:

   ```
   https://<your app's address>/api/oauth/callback/pcloud
   ```

   `<your app's address>` is the host you open the app at; the form shows the exact URI. Without
   it, pCloud's page answers "This 'redirect_uri' is not autorized." (pCloud's spelling).
4. **Set "Allow implicit grant" to "Disallow".** It is on **Allow** by default. The app only
   ever asks for a code, so a token handed straight to a browser is never needed.
5. **Copy the client.** Under **Details**, copy the **Client ID** and the **Client secret**
   straight into the app's form (select the whole secret: a double-click can take only a part of
   it). Never screenshot that tab. pCloud offers no way to make a new Client secret for an app:
   if it leaks, request a new app.

**One app is one access kind** (both measured). **Private** lets the app see only a folder of
its own, `Applications/<app name>` in your pCloud. pCloud's approval page then says "A
dedicated folder named after your app is created within the Apps folder", and jobs, Browse and
the folder picker see that folder as the top of the remote. **All folders** lets the app reach
the whole account: choose it to copy files you already keep at pCloud.

**Write access belongs to the app.** An app requested without write access can be read from but
not written to. pCloud's sign-in asks for no permission and its approval page has nothing to
untick (measured), so signing in again does not change it: connect a remote through an app
requested with **Write access: Yes**. Nothing at **Connect** or **Test** checks write access;
the first write of a run shows it (see [Troubleshooting](#troubleshooting)).

## Connecting

- **The account.** pCloud shows no account chooser: it connects the account your browser is
  signed in to at pCloud. To connect another account, sign out at pCloud first. pCloud shows its
  approval page on every Connect and Reconnect (measured).
- **The region** is found by itself from pCloud's answer, and stays with the remote. A reconnect
  with an account of the other region is refused as another account. The EU region was not
  tried on a real account.
- **Several remotes.** One remote is enough for one account, since every job chooses its own
  folder. Another account needs a remote of its own: **Add a remote** → **pCloud** → **Use the
  app of another remote**, then sign in with that account (not tried on a real account). The
  Worker copies the Client ID and
  secret from the chosen remote; the secret never reaches the browser.

## Access, and ending it

**pCloud keeps one sign-in for each app and account.** Connecting a second remote through the
same app with the same account ends the first remote's access, and reconnecting one ends the
other's. Measured three times on one account. The Connect and Reconnect forms warn when another
remote uses the same app. Two apps do not affect each other: with a Private and an All folders
app on one account, connecting through the second ended neither sign-in (measured). Two
accounts were not tried.

**Another install, or another program, is not warned about.** The form sees only this install's
remotes. A second StorageRelay install, or any other program, that signs in through the same
pCloud app with the same account ends this install's sign-in in the same way; the remote then
asks for a reconnect. One pCloud app for each install keeps them apart.

**The token does not expire**, as far as pCloud says and the test runs saw (a remote worked
for seven days without a reconnect, until its app was deleted on purpose). **StorageRelay
cannot end a pCloud sign-in**: pCloud offers an app no way to. Deleting a remote leaves its
sign-in valid at pCloud, and so may a connect that failed after pCloud answered. A new sign-in
of the same app and account ended the earlier one each time it was measured. The one sure way to end every sign-in of an app and account:

1. In pCloud's website, open **Settings → Linked Apps**.
2. Choose the app's ✕, then **Delete**.

That disconnects every remote of that app and account at once (measured: both remotes were
refused at once, and still after 20 minutes). Then connect again (**Reconnect** on each remote
you keep).

**When pCloud refuses the token**, the row shows **Reconnect needed** with "pCloud refused the
saved sign-in, for example because the app was deleted under pCloud's Settings, Linked Apps.
Reconnect to sign in again.", **Test** shows "pCloud refused this remote's access — reconnect"
(measured), and the app sends its reconnect email if email is set up. While the row shows it,
**Run now** and **Verify** of a job that uses the remote are refused.

## Names and paths

- **Case.** pCloud keeps case: `A.txt` and `a.txt` are two files (measured), so mirror
  deletions work with plain names too.
- **Names pCloud keeps exactly** (measured): a name that ends in a space or a dot, an emoji,
  `?`, `<`, `:` and `*`.
- **`\` in a name** is refused by the app before anything is sent (measured).
- **A name** may be at most 1,000 bytes (UTF-8): `name too long for this destination: …`. With
  encrypted names a longer encrypted name is stored as nested folders and read as one name
  (measured with a name of 700 bytes, restored exactly; see
  [Long encrypted names](../limits.md#long-encrypted-names)).
- **A whole path** may be at most 4,000 bytes, from the remote's top, the job's folder included
  (measured: 4,000 accepted, 4,001 refused by the app). Under a Private app the app folder's
  own path does not count: a path of 4,000 bytes below it was copied. Two things need room
  beside it:
  - a file sent in one request goes up first under a working name of 34 bytes in the same
    folder, and the path with that name must fit too (this matters only for a file whose own
    name is shorter than 34 bytes);
  - with previous versions on, a version's path is about 34 bytes longer than the file's.

  Their messages are in [Names and files the app cannot copy](../limits.md#names-and-files-the-app-cannot-copy)
  ("path too long for this destination …"). A folder of a pCloud **source** whose path is over
  the limit fails the run.
- **A folder holds at most about 60,000 items** that the app can list (measured in a test of
  the app's listing, not at pCloud, with names of 24 characters with a non-Latin letter;
  longer names make it fewer). A larger folder at a source stops the run before anything
  is copied or deleted: "the run stopped: a pCloud folder in this job holds more items directly
  inside it than the app can list …". Move some of its items into subfolders.
- **A file and a folder of one name.** pCloud allows both in one folder; the app cannot tell
  which one a path means. At a source, the file fails "not copied: two items in this folder
  share this exact name …" and the folder is not scanned. At a destination, the app never puts
  a file where a folder is: the file fails "not copied: at the destination a file and a folder
  would need the same name …". The app never removes a folder that is in the way, not even an
  empty one: remove or rename it at pCloud. That includes an empty folder that mirror deletions
  left.

## How files are written

- **A file sent in one request** (up to the job's part size) is uploaded under a temporary
  `.ecs-tmp-…` name in its folder and then renamed, because pCloud keeps the part of an upload
  that breaks. The app deletes such a name when an upload fails, best effort; one left behind is
  never copied by a later run ("skipped N files with the app's temporary upload name" in
  [Names and files the app cannot copy](../limits.md#names-and-files-the-app-cannot-copy)), and
  can be deleted while no run of the job is active.
- **A larger file** is sent in parts of the job's part size, at most 96 MiB each, into an upload
  at pCloud, which saves it under its name once every part has arrived. These upload calls are
  not in pCloud's documentation; pCloud's support wrote on 2026-12-08 that they are meant for
  client apps. Measured: files of 300 MiB, 1 GiB and 5 GiB (54 parts of 96 MiB, 3 at a time,
  no retry).
- **An unfinished upload** is kept by pCloud for 10 days after it was last used (pCloud's
  support, 2026-12-08); after that pCloud removes it, and the app copies the file again from its
  start on the next run. A cancelled run deletes its unfinished upload (measured: after a 5 GiB
  upload cancelled at 54 %, nothing was left at the destination).
- **A lost answer to the save.** If the answer to the last call of an upload is lost, the app
  sends it again. If pCloud has removed the upload by then, the file is copied again on the
  next run. Nothing more is promised about that case.
- **A refused write.** Every write (an upload, a folder, a rename, a copy, a delete) that pCloud
  refuses with code 2003 fails the file at once; see [Troubleshooting](#troubleshooting).

## Reading from pCloud

The app reads a file through pCloud's `readfile` call, in pieces of 8 MiB, with the remote's
token in the `Authorization` header. pCloud's download links cannot be used from Cloudflare: a
link works only from the address that asked for it, and a Worker's next request may leave from
another one. Browse, restore, verify and every job that copies from pCloud read this way.

Reading from pCloud uses pCloud's `readfile` call. pCloud's support confirmed in writing
(2026-12-08) that apps may rely on it. pCloud publishes no stability policy for its API: if it
changed that call, browse, restore, verify and copying from pCloud would stop until the app is
changed. The files stay at pCloud. Download them with pCloud's own apps and, when they are
encrypted, decrypt them with the offline tool (see
[Recovering a backup without the app](../recovery.md)).

## Previous versions and mirror deletions

- **Deleted files go to pCloud's Trash**, where they can be restored for as long as your plan
  keeps them (the test account: 60 days). With previous versions on, a replaced or
  deleted file is moved under `.ecs-versions/` instead, and nothing goes to the Trash (measured).
- **Replaced files.** pCloud keeps its own revisions of a replaced file. They are pCloud's: the
  app never deletes them. The replaced copies were neither listed nor counted in the account's
  used space (measured).
- **Used space** (measured): a cancelled run leaves nothing counted, a saved file counts its own
  size and nothing more, and replacing a file three times added nothing. Not measured: whether
  an upload counts while it is unfinished.

## Limits and speed

- **pCloud states no request, rate or size limit for apps** (its support, 2026-12-08). The app
  reads in pieces of 8 MiB and copies a few small files at a time **by its own choice**: up to 6
  at once to pCloud, 4 at once from it, and it lists 2 folders at once. None of these numbers is
  a pCloud limit.
- **Measured** on one account in December 2026, from a deployed Worker; each figure "about", none
  a promise:
  - 2,000 small files from Cloudflare R2 to pCloud at about 150 files a minute;
  - 2,000 small files from pCloud to R2 at about 90 files a minute;
  - a 5 GiB encrypted file from R2 at about 18.7 MiB/s (274 s; the same file from R2 to R2 took
    353 s, about 14.5 MiB/s);
  - a real OneDrive folder of 135 files (3.9 GiB), encrypted with encrypted names, at about
    2.9 MiB/s;
  - a 1 GiB file from an SFTP server at about 2.9 MiB/s, and a 300 MiB file from R2 at about
    13 MiB/s;
  - a 300 MiB file read back from pCloud at between 3 and 7 MiB/s, and a full verify of the
    5 GiB file at about 15.9 MiB/s (323 s);
  - a quick verify of 2,000 files at about 0.26 s a file.
- **An upload that takes longer than a day was not measured.** An unfinished upload was written
  to every hour for 14 hours; the largest upload finished, the 5 GiB file's, took 4 minutes 32
  seconds; the slowest, a 1 GiB file from an SFTP server, took about 6 minutes.
- **Timeouts.** A request that carries file data gets time by its length, as if sent at
  1 Mbit/s and never less than 5 minutes. A part that cannot arrive in that time is stopped
  early and tried again; after repeated slow tries in a run, the file is left for the next run.
- **Rate limits.** If pCloud answers that a run sends too much, the app waits and retries. None
  was met in the runs above.

## The connect flow and your logs

- **Connect** posts the Client ID and secret to the Worker, which answers with pCloud's sign-in
  address (`my.pcloud.com`); the browser goes there in the same tab. pCloud sends it back to
  `/api/oauth/callback/pcloud?code=…&state=…`, still behind Cloudflare Access. pCloud's sign-in
  has no PKCE: the code is bound by the single-use `state` and the Client secret.
- **A failed code exchange writes one log line**, `oauth exchange failed` with the provider, the
  HTTP status and pCloud's result number as `r<number>`, never the code or the secret. Measured
  with a wrong Client secret: `{ provider: "pcloud", status: 200, error: "r2093" }`.
- **A call pCloud refuses for the saved token writes one log line**, `pcloud: token refused`
  with pCloud's result number (`1000`, `2000`, `2094` or `2095`), or `http401` for an HTTP 401.
  Never the token, a path, an id, the account or the host.
- **Every API request** goes to `https://api.pcloud.com` or `https://eapi.pcloud.com`, fixed in
  the code, with the token in the `Authorization` header only, never in an address or a form.
  The app follows no link and fetches no host that an answer names.

## What was run on a real account

On one pCloud account (US region), from a deployed test Worker (2026-12-10 to 2026-12-17, and
the final build on 2026-12-18), with a Private app and, on 2026-12-18, an All folders app
beside it:

- **Sign-in:** a wrong Client secret; Connect; a second remote of the same app and account
  (which ended the first's access); the app deleted under Linked Apps, then each remote
  reconnected in turn; a second app on the same account, which ended neither sign-in.
- **As a destination:** from an SFTP server and Cloudflare R2; encrypted and plain; encrypted
  names; previous versions and mirror deletions; the names above; paths of 4,000 bytes; 2,000
  small files; files of 300 MiB, 1 GiB and 5 GiB in parts; a cancelled run and the run after
  it; two jobs every hour for three days; a real OneDrive folder of 135 files.
- **As a source:** to R2, plain, encrypting and decrypting: 2,000 small files from the Private
  app's folder, and a real folder of 18 files through the All folders app (each run again,
  copying nothing); a quick and a full verify; Browse downloads; the account's Crypto Folder,
  not copied; a restore of the 5 GiB file to an SFTP server that matched the original's
  SHA-256.

**Not tried on a real account:** the EU region; a second account; a file larger than 5 GiB; an
upload that takes longer than a day.

## Troubleshooting

| What you see | Meaning and what to do |
| --- | --- |
| "This 'redirect_uri' is not autorized." on pCloud's page | The redirect URI in the app's **Settings** is not the one the form shows. Paste it exactly, then connect again |
| The form says "The provider did not complete the sign-in …", log `error: "r2093"` | A wrong Client secret. Copy it again from the app's **Details**, then connect again |
| The same, log `error: "r2074"` | The code was used already or is too old. Start the connect again |
| `not copied: pCloud refused the write (its code 2003) …` on every file, while Browse and restore work | The pCloud app has no write access. It is part of the app as requested: connect a remote through an app requested with **Write access: Yes** |
| The same on one folder only | A share you may only read. Leave it out of the job with an exclude pattern |
| **Reconnect needed**, or **Test**: "pCloud refused this remote's access — reconnect" | The sign-in was ended: the app was deleted under Linked Apps, or a newer sign-in of the same app and account replaced it. **Reconnect** |
| **Test**: "pCloud answered with another account than the one this remote was connected to — reconnect" | **Reconnect** with the account the remote was connected to |
| "the run stopped: a pCloud folder in this job holds more items directly inside it than the app can list …" | See [Names and paths](#names-and-paths) |
