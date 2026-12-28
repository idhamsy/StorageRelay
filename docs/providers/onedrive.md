# OneDrive storage

StorageRelay reaches OneDrive through Microsoft Graph v1.0, signed in with OAuth 2.0 to an app
you register in your own Microsoft Entra tenant. A OneDrive remote can be a job's source or its
destination, with multipart uploads, previous versions and mirror deletions (with encrypted
names). Personal Microsoft accounts and work or school accounts (OneDrive for Business) both work.

**Status: beta.** As a source, OneDrive has run on a real account: backups to Koofr
(the first cancelled early by the maintainer, later ones timed for speed) and, on 2026-12-01,
one complete backup of a folder of 135 files (4.2 GB) to Dropbox. As a destination, it has run
with files up to 12 MiB. Every other
OneDrive test ran against the app's in-memory fake (`test/fakes/fake-graph.ts`).
[What has been tested](../tested.md) has the list.

A remote has these fields:

| Field | Meaning |
| --- | --- |
| Name | The remote's name in the app |
| Account type | **Personal**, **Work or school**, **Either**, or **One organisation** (then a tenant ID or domain). It must match the app registration's "Supported account types" |
| Client ID | The app's Application (client) ID |
| Client secret | The client secret's **Value**. Stored encrypted; never shown again, never pre-filled |
| Encode special names | Store names OneDrive refuses under look-alike substitutes (see [Names and paths](#names-and-paths)). Ticked for a new remote; change it later under **Rename** |

There is no folder field: a remote is the signed-in account's **default OneDrive**, and each job
picks its folder. After **Connect**, the list shows the remote as "OneDrive · personal · <email>"
(or "work or school").

The client secret and the refresh token Microsoft issues are stored in D1 encrypted (AES-256-GCM
under a key derived from `APP_SECRET`); the short-lived access token is cached in its own table,
encrypted the same way. None of them appears in logs, API responses or error messages.

## What it covers

- **The default OneDrive only** (`/me/drive`). SharePoint document libraries, other drives and
  items shared with you are not covered.
- **Files and folders**, as a source and as a destination.
- **Shortcuts to shared folders** ("Add to my OneDrive") are never followed: each is a skipped
  item, counted in the run's warning "skipped N links or special files".
- **OneNote notebooks** cannot be copied: each is a failed item, `this item has no downloadable
  form`.

## Registering the app

The **Connect** form shows these steps with your app's exact redirect URI and a Copy button;
this section explains them.

1. **Register an app.** In <https://entra.microsoft.com> (or <https://portal.azure.com>), open
   **App registrations → New registration**. Registering an app needs a Microsoft Entra tenant,
   **also for a personal Microsoft account**: for example the one a free Azure sign-up creates.
   Under **Supported account types**, choose the one that matches the Account type you will pick
   in the app:

   | Account type in the app | Supported account types at Microsoft |
   | --- | --- |
   | Personal | Personal Microsoft accounts only |
   | Work or school | Accounts in any organizational directory |
   | Either | Accounts in any organizational directory and personal Microsoft accounts |
   | One organisation | Accounts in this organizational directory only (enter its tenant ID or domain in the app) |

2. **Add the redirect URI.** Under **Redirect URI**, choose the platform **Web** (not "Single-page
   application") and enter exactly:

   ```
   https://<your app's address>/api/oauth/callback/onedrive
   ```

   `<your app's address>` is the host you open the app at. The form shows the exact URI for the
   address you are using: copy it from there. Later changes go under **Authentication → Add a
   platform → Web**.
3. **Create a client secret.** Under **Certificates & secrets → New client secret**, choose an
   expiry and **write the expiry date down** (see [When the client secret
   expires](#when-the-client-secret-expires)). Copy the secret's **Value** (not its Secret ID);
   it is shown only once.
4. **Add the permissions.** Under **API permissions → Add a permission → Microsoft Graph →
   Delegated permissions**, add **Files.ReadWrite** and **offline_access**. Not
   `Files.ReadWrite.All`: the app needs only your own drive. (`User.Read`, added by default, may
   stay.)
5. **Copy the client ID.** On the **Overview** page, copy the **Application (client) ID**. Paste
   it and the client secret into the app's form, pick the Account type, choose **Connect** and
   sign in with the Microsoft account whose OneDrive the remote should use, then accept the
   permissions.

In a work or school tenant, an administrator may have to consent to the app first if users may
not consent to apps themselves.

## Reconnect

**Reconnect** (on the remote's row) signs in again and replaces the stored refresh token. The
type, the client ID and the account type stay; you may paste a new client secret, or leave the
field empty to keep the stored one. You must sign in to **the same drive** (the app compares the
drive's id); another account fails with "You signed in with another account or drive than this
remote uses" and changes nothing.

The row shows **Reconnect needed** when Microsoft refused the stored authorization during a run,
a folder listing or a **Test**:

- "Access was revoked or has expired. Reconnect to sign in again." Microsoft answered
  `invalid_grant` (or asked for a new sign-in: `interaction_required`, `consent_required`): you
  removed the app's access, changed your password, an administrator revoked sessions, or the
  refresh token was unused for 90 days.
- "The provider refused the app's client ID or secret (a Microsoft client secret may have
  expired). Reconnect with a new client secret." See below.

A run that meets a refused authorization ends at once with "source refused access — reconnect the
remote" (or "destination …"), instead of failing file after file. While the row shows
**Reconnect needed**, **Run now** and **Verify** of a job that uses the remote are refused
("Reconnect <name> first"), and its scheduled runs are not started: each skipped occurrence
shows on the job and is not run later. With
[email notifications](../notifications.md) set up, you get one "Reconnect
needed" email for the remote and one email per job whose scheduled run was not started.

**Deleting a remote does not revoke its access at Microsoft.** Remove the app at
<https://account.live.com/consent/Manage> (personal accounts) or <https://myapps.microsoft.com>
(work or school) if you no longer use it.

### When the client secret expires

Entra client secrets expire (at most 24 months after you create one). When it lapses, every
token refresh is refused, runs end with "… refused access — reconnect the remote" and the row
shows the client-refused reason. To fix it:

1. In the app registration, **Certificates & secrets → New client secret**; copy its Value.
2. In the app, **Reconnect** the remote, paste the new secret, and sign in.

Create the new secret before the old one expires to avoid a gap; delete the old one afterwards.

The secret belongs to the app registration, so every remote that uses the registration stops at
the same time. Reconnect one of them with the new secret and leave **Also save the client
secret for …** ticked (it shows once a new secret is typed): when that sign-in succeeds, the
Worker saves the secret into the other OneDrive remotes with the same client ID, whatever their
account type, with no sign-in of their own. The notice after the sign-in says how many were
changed. See [Several accounts with one app](#several-accounts-with-one-app).

Reconnect keeps the remote's client ID and account type. If the app registration itself was
deleted, or the account type chosen at connect was wrong, connect a new remote with the new
registration, point the jobs at it and delete the old remote.

Microsoft refresh tokens last 90 days and are renewed each time they are used, so a scheduled job
keeps its token alive; a remote nothing used for 90 days needs a Reconnect.

## Several accounts with one app

One app registration serves any number of Microsoft accounts of the kinds its "Supported account
types" allow. Each account is its own remote, with its own sign-in and its own refresh token;
you register the app and paste its client secret once.

To add another account: **Add a remote** → **OneDrive**. When a OneDrive remote already holds an
app, the form's **OAuth app** choice starts on **Use the app of another remote**; pick it in
**App used by** (each choice names the remotes that use that app and their account type, and the form
shows its client ID), choose **Connect**, and pick the other account in Microsoft's account
picker. The form then has no client ID, secret or account type field: the Worker copies them
from the chosen remote's stored settings and encrypts them again for the new remote. The secret
is never shown and never sent to the browser. **Enter another app** is one click away, for
another registration. An app whose every remote shows "Reconnect needed" because Microsoft
refused its client is greyed out ("needs a new client secret: reconnect it first").

- **The account type comes with the app.** The new remote gets the same Account type as the
  chosen remote, and the account you sign in with must be of a kind the registration allows. To
  use the other kind with the same registration (one that allows both, "Either"), choose
  **Enter another app** and paste its client ID and secret once with the Account type you want;
  from then on both choices are offered.
- **The copy is independent**: nothing links the two remotes. Deleting or renaming one leaves
  the other as it is, and so does reconnecting one, unless you choose there to save a new client
  secret for the others too. Remotes that share an app say so on their row of the Remotes page
  ("This app is also used by …").
- **A new client secret for an app several remotes use** (see
  [When the client secret expires](#when-the-client-secret-expires)): reconnect one of them, type
  the new secret, and leave **Also save the client secret for …** ticked. The box shows only
  when other remotes use the app and only once a new secret is typed: a reconnect that keeps the
  saved secret never passes it on (it could overwrite a newer secret another remote already
  holds). Once Microsoft accepted the secret at that sign-in, the Worker saves it into every
  other OneDrive remote with the same client ID: their own sign-ins, refresh tokens and account
  types stay, and a "Reconnect needed" that Microsoft's refusal of the client caused is cleared.
  The notice after the sign-in says for how many remotes the secret was saved, and for how many
  it could not be: reconnect those with the same secret, or, if a remote's saved settings cannot
  be read, delete it and connect it again (a OneDrive remote whose settings cannot be read
  counts as "could not be changed" on every share, whatever its app, since its client ID is
  unknown). A mistyped secret changes nothing: the sign-in fails first. Without the box,
  reconnect each remote with the new secret.
- A settings file holds each remote's client ID and account type and no secret. When **Import**
  offers to add a missing OneDrive remote whose client ID and account type are those of a remote
  you already have, its **Connect** form uses that app, so you only sign in.

Not yet tried on a real Microsoft account: connecting a second account this way, and saving a
new client secret for several remotes.

## The connect flow and your logs

- **Connect** posts the client ID, the secret and the account type to the Worker (with
  [another remote's app](#several-accounts-with-one-app), only that remote's id), which answers
  with Microsoft's sign-in address (`login.microsoftonline.com/<tenant>/…`); the browser goes
  there in the same tab, with an account picker. Microsoft sends the browser back to
  `/api/oauth/callback/onedrive?code=…&state=…`, still behind Cloudflare Access.
- The `state` is valid **once**, for **10 minutes**, for the Access user who started the flow, on
  the same address.
- **The authorization code appears once in the Worker's request log**, because it is part of that
  callback address. It is useless after the app redeemed it (single use, bound to the app's PKCE
  verifier and client secret). No token or secret is ever logged.
- **"The provider granted no lasting access (no refresh token)".** Microsoft issues a refresh
  token only with the `offline_access` permission. Check that it is listed under API permissions
  and that you accepted it on the consent screen, then connect again.
- **After a failed sign-in the return address can carry `retry=<token>`** next to the error code
  (`/remotes?oauth_error=…&retry=…`; see [When the sign-in fails](#when-the-sign-in-fails)). The
  token is 32 random bytes made after the failure, unrelated to the `state`, the code or the
  client secret, which cannot be derived from it. The page removes it from the address at once
  and keeps it in the page's memory only. It works once, within 15 minutes, for the Access user
  of the failed sign-in, on the same address. Like the callback's `code` and `state`, that
  request line can appear in the Cloudflare request logs of your own account.

### When the sign-in fails

When Microsoft refuses the sign-in, or you decline on its consent screen, the browser comes back
to the Remotes page with the error and **what you typed, except the client secret**: the name,
the client ID, the account type (and tenant), **Encode special names** and the choice of app.
For a reconnect, the app remembers which remote it was and the **Also save the client secret
for …** box. These fields are kept in this browser tab's storage only, for at most an hour, and
removed when a sign-in succeeds. The client secret is never kept in the browser.

Under the error, two buttons:

- **Try again** starts a new sign-in with the same app and settings; nothing has to be typed.
  The Worker kept the failed sign-in's request, encrypted with the credential key, for **15
  minutes**, **once**, for you only, on the same address. It holds the client secret you typed;
  none when the remote uses [another remote's app](#several-accounts-with-one-app) (the Worker
  copies it from that remote again), and none for a reconnect that left the secret field empty
  (the stored secret is read again). A Try again runs every check of a new Connect: a name
  another remote took meanwhile, or a remote whose app was used and that was deleted meanwhile,
  fails with the usual message. When the request did not reach the app (no network, or the
  Cloudflare Access sign-in expired), Try again stays; any other failure uses the kept sign-in
  up, and the message then points at **Edit**.
- **Edit** deletes the kept sign-in and goes back to the form (for a reconnect, the remote's
  **Reconnect** panel opens), where a client secret you typed must be typed again.

The kept sign-in is also deleted when any sign-in of yours succeeds, when a newer failed one of
yours is kept in its place (only one is kept), and after the 15 minutes. "This sign-in can no
longer be tried again" means one of these happened, or the button was used already (in another
tab, or before going Back): use the form.

Try again is not offered when the sign-in could not be matched to a Connect started here (the
form comes back, but the sign-in cannot be trusted), when another remote took the name meanwhile,
or when the remote being reconnected was deleted: use the form. Going **Back** from
Microsoft's own error page (for example a wrong redirect URI) brings the fields back but not Try
again, because no sign-in reached the app; type the client secret again.

Not yet tried on a real Microsoft account: Try again after a declined consent, and Back from
Microsoft's error page.

### Changing the app's address

The redirect URI is built from the address you open the app at. After moving the app to another
address, add the new redirect URI under **Authentication** (platform Web), and connect or
reconnect from the new address. Connected remotes keep working without a reconnect; only
**Connect** and **Reconnect** need the new URI.

## Names and paths

OneDrive refuses some names that other storage allows:

- the characters `" * : < > ? \ |` and control characters (U+0001 to U+001F);
- a name that ends with a dot or a space, or starts with a space;
- the device names `CON`, `PRN`, `AUX`, `NUL`, `COM0`–`COM9`, `LPT0`–`LPT9`, in any case, alone
  or before an extension (`con.txt`);
- `desktop.ini`, `.lock`, names starting with `~$` (Office lock files such as `~$Report.docx`)
  and names containing `_vti_`.

Encrypted names (lower-case letters and digits) never break any of these rules.

**With Encode special names on** (on by default for a new remote; change it under **Rename**; see
[Encode special names](../limits.md#encode-special-names)), such a name is stored under a
look-alike substitute and read back as the original, so a restore from OneDrive to any other
storage gives the original name, and Browse shows it:

| The name | Stored on OneDrive as |
| --- | --- |
| `" * : < > ? \ \|` | `＂ ＊ ： ＜ ＞ ？ ＼ ｜` (full-width, U+FF02 … U+FF5C): `12:30 notes.txt` is `12：30 notes.txt` |
| a control character U+0001 to U+001F | U+2401 to U+241F (macOS `Icon\r` is `Icon␍`) |
| a dot at the end | `．` U+FF0E (`draft.` is `draft．`) |
| a space at the start or the end | `␠` U+2420 |
| a device name, `~$…`, `desktop.ini`, `.lock` | the name with `‛` (U+201B) in front: `‛con.txt`, `‛~$Report.docx`, `‛desktop.ini` |
| `_vti_` inside a name | `_‛vti_` |
| a name that really holds one of the substitutes above | that character with `‛` in front (`a：b` is stored as `a‛：b`) |
| `‛.` and `‛..` (the app's names for a `.` or `..` from Google Drive) | `．` and `.．` |

**Reading from OneDrive with the option on** applies the table backwards to every name OneDrive
holds, also names a person typed: a real full-width `＂ ＊ ： ＜ ＞ ？ ＼ ｜` (common in Chinese
and Japanese names), a `．` at the end, a `␠` at the start or the end, or U+2401 to U+241F is read
as the ASCII character it stands for (`12：30 notes.txt` is read as `12:30 notes.txt`), and a
`‛` right before such a character is dropped (`a‛：b` is read as `a：b`). Copied or restored to a
**OneDrive remote with the option on**, the name comes back exactly (also from an encrypted
backup). Anywhere else — another storage type, or OneDrive with the option off — the ASCII
character is written, and where that storage refuses it the file fails with its message. To keep
such names exactly as they are on another storage type, leave the option off for the OneDrive
source (a name OneDrive holds is always one OneDrive accepts, so nothing fails on the source side).

Whether Graph accepts the `‛` forms of device names, `desktop.ini`, `~$…` and `_vti_` has not been
checked on a real account yet. Lengths are measured on the stored name.
Turning the option on or off clears what the app remembers about every job that uses the remote
(the previous versions stay listed); the next run checks every file again. A name that really
holds `‛` before a substitute, or a substitute character, is then stored under a new name and
copied once more; its old copy stays.

**With the option off**, the app checks every destination path **before** any request: a name
with `\` fails with `not copied: the name contains \ and this destination cannot hold it in a name.
… Use encrypted names, or rename it at the source. On a OneDrive remote you can also turn on
“Encode special names”` (the same check as for WebDAV, SFTP and Dropbox),
and a name with any other character or form of the first three items above fails with `not copied:
OneDrive refuses this name … Turn on “Encode special names” for the OneDrive remote, use encrypted
names, or rename it at the source`. `desktop.ini`, `.lock`, `~$…` and `_vti_` names are not
checked in advance; they fail when they are uploaded, with Microsoft's error.

**Length.** A name may be at most 255 bytes and a whole path at most **400 bytes** (UTF-8, from the
drive's root, including the job's folder; to be confirmed on a work or school account, where
Microsoft may count the site part of the address too); a longer one fails with `path too long for
this destination: N bytes, the limit is 400. …` (with encrypted names, `path too long for this
destination with encrypted names: …`). With plain names, accented and non-Latin characters take 2–4 bytes each.
**With encrypted names each name grows** to about 1.6 times its length plus 45 characters
(`report.pdf` becomes 61 characters), so a few levels of folders reach 400 bytes quickly: keep the
job's destination folder short and near the top, or keep names in plain text on OneDrive. With
previous versions on, the version path (`.ecs-versions/<path>/<time>`) must fit too.

**Long names with encrypted names.** An encrypted name over 255 characters (a name over 131
bytes) is stored as nested folders named `0…` ending in an entry named `1…`, each at most 143
characters, which the app and the offline tool read as one name (see
[Long encrypted names](../limits.md#long-encrypted-names)). Under the 400-byte path limit that works only in a short
path, and a name of 219 bytes or more cannot be stored on OneDrive with encrypted names at all:
it fails with `name too long for this destination with encrypted names: stored as nested folders
it takes N bytes, and a whole path is limited to 400. …`. A shorter destination folder does not
help such a name: shorten the name, use plain names, or back up to S3, R2 or Google Drive. Long
names on a OneDrive destination are covered by automated tests only, not yet run on a real
account.

**Case.** OneDrive ignores case: `Report.txt` and `report.txt` are one file, and `Docs/` and
`docs/` one folder. **A file whose path differs only in case from what is already at the
destination is refused**, before anything is written, whether the difference is in the file's
name or in a folder above it. With two such source folders (from Google Drive, S3 or SFTP, which
keep both), the first one copied keeps its spelling and files under the other fail with `… an
item whose path differs only in upper/lower case is already there (OneDrive ignores case). …` on
every run, until you rename one of them at the source (two such source *files* are caught before,
by the app's own check described below). A folder keeps the case it was first
created with: every file under the other spelling fails, new files too (`docs/b.txt` is not
written into `Docs/`, where a later `Docs/b.txt` would replace it). The same happens when you
rename a source file or folder only in case: the new spelling fails until you delete the old copy
at the destination by hand (with previous versions on, also delete its old folder under
`.ecs-versions/`, or every later replacement fails the same way). **Type the job's destination folder exactly as OneDrive shows it**
(or pick it in the folder picker): a folder typed in another case than an existing one makes
every file fail this way. With previous versions on, each file's versions stay in its own
version folder: the refused file gets no version (keeping one is refused the same way), and
pruning or a mirror deletion never removes a file whose path differs only in case from the one
it was meant for. Names are
compared in one Unicode form (NFC) here, so OneDrive itself does not refuse two names that differ
only in that form (`café.txt` typed composed and decomposed). With plain names the app checks
both before anything is written: of two source files whose whole paths differ only in case or in
Unicode form, one is copied and the others fail with `not copied: the name differs only in
upper/lower case from “…” in the same folder …` (or `… only in Unicode form …`), so neither
replaces the other. Which one is copied: the one the job already backed up (a twin that appears
later never takes its place); when none or several were, the path that sorts first by code point
(`A.txt` before `a.txt`). Two folders that differ only in case but hold different file names are not refused by
that check; OneDrive refuses the second spelling as above. OneDrive's own case message ends with
"Rename one of the two at the source, delete the old copy at the destination, or use encrypted
names". **Mirror deletions with plain names are refused** on a OneDrive destination (the job editor
says so); with encrypted names (lower-case letters and digits) none of this can happen.

## How files are written

- **Files up to 4 MiB** are written with one request.
- **Larger files** go through an upload session: up to 10 MiB at a time (32 × 320 KiB), buffered
  in the Worker so a failed request can be sent again. A large file is uploaded in parts, one
  Workflow step each, all into the same session; the last piece is held back until the final
  step, so the file at the path changes only when the upload completes.
- **Upload sessions expire** at a time Microsoft sets, extended by each piece sent. A large file
  whose upload is interrupted for longer fails with `not copied this time: the destination no
  longer has the folder or the upload this file was going to (HTTP 404) …`, and the next run
  uploads it again from the start.
- **Checksums.** OneDrive reports a QuickXorHash (and on some accounts a SHA-256). The app uses it
  as the file's validator to tell whether a file changed. It cannot prove that a retried part's
  bytes are the ones read before (the hash is checked in one request and the bytes come in the
  next), so when a part of a large file read from OneDrive must be retried, the file starts again
  from its first part under a fresh key, at most 10 times in a run; after that it fails `upload
  kept restarting …` and the next run starts it again. **Very large files read from OneDrive need
  a steady connection.** A file without either hash restarts the same way (at most 3 times).
- **A folder, a OneNote notebook or a shortcut at a file's path** is never overwritten: the file
  fails `not_a_file` ("an item that is not a file is in the way") before anything is sent, also
  when such an item appears at the name during the upload.
- **Downloads** use the short-lived address Microsoft redirects to, fetched without the access
  token. Upload sessions and copy monitors use addresses Microsoft returns, also without the
  access token.
- **A whole file copied from OneDrive takes two requests.** The app asks for the item (without
  `$select`, the form in which Graph includes the item's `@microsoft.graph.downloadUrl`; with
  `$select` it left that address out) and downloads from that address at once, without the
  access token and without following a redirect. The item's size, time and hash are checked
  against the scan before the bytes are used, as a separate check would. The address is a
  short-lived read capability for that one file: it is asked for fresh for every file and is
  never stored, cached, logged, put in an error or counted in a step's timing. When it is
  missing, unusable, or answers anything but 200, that file is read through a check and
  `…/content` with its redirect (three requests). If Graph refuses the item request without `$select`, the
  file is read through a plain check and `…/content`, and the rest of that step stops asking
  that form. Ranged reads (a large file's parts, Browse, verify, downloads) always go that way.
  Measured on a personal account (2026-11-24): 2.0 requests a file, against 3 that way.
- **Small files at once.** A batch copies up to 6 files of at most 4 MiB from OneDrive at once,
  and writes up to 4 at once to OneDrive (see
  [How long a run takes](../using.md#how-long-a-run-takes)). Graph sent no "slow down"
  (429) answer at 4 reads at once over about 24,000 files on the maintainer's account.

## Previous versions and mirror deletions

- **Previous versions** are server-side copies into `.ecs-versions/<path as stored>/<run time>`.
  Graph copies asynchronously: the app polls the copy for up to 10 minutes; a copy that takes
  longer is retried by the step, and if it still cannot finish, the file fails with `could not
  keep the previous version` and is **not** overwritten.
- **Keep at least 2 previous versions on OneDrive.** If the answer to the final piece of a large
  upload is lost, the new file is in place but the app cannot tell: the file fails `the destination
  no longer has this upload (it may have completed without being recorded) — the next run uploads
  the file again`. The next run then keeps the file already there, which is the new content, as a
  "previous version". With **Previous versions to keep** at 1, that copy would push out the one
  real old version.
- **Mirror deletions** need encrypted names (see [Case](#names-and-paths)). OneDrive's own recycle
  bin keeps deleted files for a while, according to your account's settings.

## Browsing and verifying

- **Permissions.** Browse, downloads and verify only list and read; they never write, move or
  delete anything. They use the access the remote was connected with (`Files.ReadWrite`; there
  is no read-only connection).
- **Downloads** follow the same redirect as a run's ranged reads, to a short-lived address fetched
  without the access token. A file replaced between the download link and the download is
  refused before any byte is sent (its QuickXorHash or SHA-256 no longer matches); a file without
  either hash is not checked that way.
- **Case.** Browse and verify use paths exactly as OneDrive lists them and never fold letter
  case. A restore onto OneDrive cannot hold two names that differ only in capitals: the second
  fails (the restore banner says so).
- **Office files on OneDrive for Business.** A plain (unencrypted) copy of an Office file may be
  reported at another size than it was written with (SharePoint may rewrite such files); a quick
  verify then shows `the stored size is not the size recorded for this copy` for it. Encrypted
  copies are not affected.
- **A full verify downloads every file** of the backup. OneDrive does not bill downloads, but
  a busy verify may be slowed down by Graph's rate limits like any run.

## Limits and rate limits

- **Rate limits.** Graph answers "slow down" (HTTP 429, 503 or 509) when a run sends too much; the
  app waits as Graph asks (`Retry-After`) and retries. The run takes longer but does not fail for
  it. A locked file (HTTP 423, for example open in Office) is retried the same way. A run's scan
  lists up to 6 folders at the same time; a scan step that is retried lists one at a time. A
  batch reads up to 6 small files at once and writes up to 4; a retried batch, and the batches
  after two retried ones in ten, copy **Parallel transfers** files at a time.
- **Storage full** (HTTP 507, or Graph's `quotaLimitReached`) fails the file with `not copied:
  the destination is full or over its quota …`.
- **A 403** (a policy or permission refusal) fails the file with `not copied: the destination
  refused access to this file or folder …` (`the source …` when reading); it never asks for a
  reconnect.
- **File size.** OneDrive accepts files up to 250 GB; the app does not check that in advance (a
  larger file fails with `not copied: the destination refused the file as too large …` if Graph
  answers 413, otherwise with `not copied: the destination answered with an error the app has no
  advice for (DETAIL) …`, never Graph's own text) and has not tried one that large. A file that
  needs more than 10,000 upload pieces at the job's part size gets larger pieces automatically, up to
  1024 MiB.
- **Every API request** goes to `https://graph.microsoft.com` with the access token, and redirects
  are never followed automatically. The upload, download and copy addresses Graph returns must
  name a public host.
- **Timeouts.** A request whose answer does not start within 2 minutes (5 minutes for a piece of
  an upload) is given up and retried; a token request gets 30 seconds. A download that has
  started is never cut by this.

## Error messages

| Message | Meaning |
| --- | --- |
| `not copied: OneDrive refuses this name …` | A name OneDrive refuses, with **Encode special names** off (see [Names and paths](#names-and-paths)) |
| `not copied: the name contains \ and this destination cannot hold it in a name …` | A name with `\`, with the option off |
| `path too long for this destination: N bytes, the limit is 400. …` | The path is over 400 bytes (`… with encrypted names: …` with encrypted names) |
| `name too long for this destination: N bytes, the limit is 255. …` | One name is over 255 bytes |
| `not copied: the name differs only in upper/lower case from “NAME” in the same folder …` | Plain names: another source file's path differs only in case (or `… only in Unicode form …`); one of them is copied |
| `not copied: this item has no downloadable file …` | A OneNote notebook on a source |
| `not copied this time: the destination no longer has the folder or the upload this file was going to (HTTP 404) …` | The upload was interrupted longer than its session lasts, or a folder on the path was removed during the run; the next run starts it again |
| `the destination no longer has this upload … the next run uploads the file again` | A lost answer to the final piece (see above) |
| `not copied: the destination is full or over its quota (HTTP 507 or the provider's quota error) …` | The OneDrive is full |
| `not copied: the destination refused access to this file or folder …` (or `the source …`) | Graph answered 403 for the file or a folder on its path (a policy or permission refusal) |
| `not copied this time: the storage kept answering that the file is locked (HTTP 423) …` | Graph answered 423 (the file is open in Office, for example) on every retry, whatever code Graph gave (the app reads every 423 as `resourceLocked`); the next run tries again |
| `not copied: the destination answered with an error the app has no advice for (DETAIL) …` (or `the source …`) | Any other error; DETAIL is Graph's HTTP status and error code, never its message |
| `not copied this time: every try met a temporary error (Transient) …` | Also a version copy that outlasted the wait (the adapter's `onedrive copy is still running`) on every retry of the step; the next run tries again |
| `not copied: at the destination a file and a folder would need the same name, which only S3 allows …` | A folder, a OneNote notebook or a shortcut is at the file's path, or a file where a folder must go; nothing was written. The run shows this text for every such case; the provider's own text is `… an item that is not a file is in the way` (or `… not a folder …`) |
| `not copied: an item whose path differs only in upper/lower case is already at the destination (the storage ignores case). Rename one of the two at the source, delete the old copy at the destination, or use encrypted names` | The file's name, or a folder above it, differs only in case from what is already there; nothing was written (see [Case](#names-and-paths)) |
| `source refused access — reconnect the remote` (or `destination …`) | The run's error when Microsoft refused the authorization; see [Reconnect](#reconnect) |
| `authentication failed on source — reconnect the remote` (or `destination`) | One file failed because Microsoft answered "not signed in" twice although the token refresh worked. No "Reconnect needed" badge shows then; a Reconnect is still the fix if it keeps happening |
| `not deleted: authentication failed on destination — reconnect the remote` | A mirror deletion refused for the same reason |
| `access was revoked or expired — reconnect the remote` | The folder picker, after Microsoft refused the authorization (Browse says "This remote refused its sign-in or credentials. Reconnect this remote on the Remotes page.") |
| `Microsoft access was revoked or expired — reconnect` | **Test** after Microsoft refused the authorization |
| `Microsoft answered with another drive than the one this remote was connected to — reconnect` | **Test** when the account now has another default drive |
