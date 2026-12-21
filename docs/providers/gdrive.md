# Google Drive storage

StorageRelay reaches Google Drive through the Drive API v3, signed in with OAuth 2.0 to an app
you register in your own Google Cloud project. A Google Drive remote can be a job's source or its
destination, with multipart uploads, previous versions and mirror deletions. Google Docs, Sheets,
Slides and Drawings are exported when Drive is the source.

**Status: beta.** On a real account, with an app in Testing, Google Drive has been connected and
reconnected and, on 2026-12-02, the source of one backup (574 files, 466 MB, to Cloudflare R2;
a full verify passed) and the destination of 6 small files from Dropbox; no large upload to
Drive yet. Every other Google Drive test ran against the app's in-memory fake
(`test/fakes/fake-gdrive.ts`).
[What has been tested](../tested.md) has the list.

A remote has these fields:

| Field | Meaning |
| --- | --- |
| Name | The remote's name in the app |
| Client ID | The OAuth client's ID, from your Google Cloud project (see [Registering the app](#registering-the-app)) |
| Client secret | The OAuth client's secret. Stored encrypted; never shown again, never pre-filled |
| Encode special names | Copy names with `/`, and names `.` and `..` (see [Names with / and dots](#names-with--and-dots)). Ticked for a new remote; change it later under **Rename** |

There is no folder field: a remote is your whole **My Drive**, and each job picks its folder.
After **Connect**, the list shows the remote as "Google Drive · <your email>".

The client secret and the refresh token Google issues are stored in D1 encrypted (AES-256-GCM
under a key derived from `APP_SECRET`); the short-lived access token is cached in its own table,
encrypted the same way. None of them appears in logs, API responses or error messages.

## What it covers

- **My Drive only.** Shared drives, "Shared with me" and anything outside your My Drive are not
  listed or reachable.
- **Files and folders** in My Drive, as a source and as a destination.
- **Google Docs, Sheets, Slides and Drawings** as a source, exported (see
  [Google documents](#google-documents)). Other Google types (Forms, Sites, Maps, …) cannot be
  copied.
- **Shortcuts** are never followed: each is a skipped item, counted in the run's warning
  "skipped N links or special files".

## Registering the app

The **Connect** form shows these steps with your app's exact redirect URI and a Copy button;
this section explains them. You need a Google account and a few minutes; nothing is billed.

1. **Create a Google Cloud project.** In <https://console.cloud.google.com>, create a project (or
   choose one of yours). Under **APIs & Services → Library**, find the **Google Drive API** and
   enable it.
2. **Set up the consent screen.** Open **Google Auth Platform** (APIs & Services → OAuth consent
   screen). Give the app a name and your email. **Audience: External** for a personal Google
   account, **Internal** on Google Workspace (only your organisation's accounts can then sign
   in, and refresh tokens do not expire after 7 days).
3. **Add the Drive scope.** Under **Data Access → Add or remove scopes**, add
   `https://www.googleapis.com/auth/drive` (full Drive access). The app needs it to read
   existing folders as a source and to find an existing backup; the narrower `drive.file` scope
   would show it only files it created itself.
4. **Choose the publishing status** (External only). A new app starts in **Testing**. Either
   leave it there and, under **Audience → Test users**, add every Google account that will
   sign in; or fill the **Branding** page and, under **Audience**, choose **Publish app** to set
   it to **In production**. In "Testing", Google expires access 7 days after each Connect or
   Reconnect; "In production" needs a homepage and a privacy policy on a domain you own. See
   [Testing or In production](#testing-or-in-production) below to choose.
5. **Create the OAuth client.** Under **Clients → Create client**, choose the application type
   **Web application**. Under **Authorized redirect URIs**, add exactly:

   ```
   https://<your app's address>/api/oauth/callback/gdrive
   ```

   `<your app's address>` is the host you open the app at (for example
   `storagerelay.<you>.workers.dev`, or your custom domain). The form shows the exact URI for
   the address you are using: copy it from there. It must match character for character
   (`https`, no trailing slash).
6. **Copy the client ID and secret.** Google shows the client secret **only once**, when the
   client is created: copy it then (or download the JSON). If it is lost, add a new secret to
   the client. Paste both into the app's form, choose **Connect** and sign in with the Google
   account whose Drive the remote should use.

Google then shows its consent screen. For your own app in production it first shows **"Google
hasn't verified this app"**: that is expected (the `drive` scope is a restricted scope, and you
are the developer). Choose **Advanced → Go to <your app> (unsafe)**, then allow access with every
permission ticked. In "Testing", Google may show a warning to test users as well; continue past
it the same way. If you untick the Drive permission, the connect fails with "Not all the access
the app asks for was granted".

On Google Workspace, an administrator may have to allow the app first (Admin console → Security →
API controls).

### Testing or In production

A consent screen with audience **External** has a publishing status, **Testing** or **In
production**; an **Internal** one (Google Workspace only) has none. With a personal Gmail
account you choose between the first two:

| | Testing | In production | Internal (Workspace only) |
| --- | --- | --- | --- |
| Who can sign in | Only the test users you list | Any Google account (only you start a Connect, behind Cloudflare Access) | Only accounts of your Workspace organisation |
| Refresh token | Expires 7 days after each Connect or Reconnect | No timer | No timer |
| Extra setup | The test users list | The Branding page, with a homepage and a privacy policy on a domain you own | None |
| Suits | Trying the app out; backups you start by hand | Unattended scheduled backups | Unattended scheduled backups |

#### Leave the app in Testing

This is the simplest setup.

- Under **Audience → Test users**, add every Google account that will sign in: each Drive account
  you connect, including a second account connected with
  [the app of another remote](#several-accounts-with-one-app). Any other account is refused
  at Google's sign-in.
- Google expires the refresh token **7 days after each Connect or Reconnect**. Google's
  [documentation](https://developers.google.com/identity/protocols/oauth2#expiration): "A Google
  Cloud Platform project with an OAuth consent screen configured for an external user type and a
  publishing status of "Testing" is issued a refresh token expiring in 7 days, unless …" (the exception is for sign-in-only scopes; the `drive` scope is not one).
- Google reports that end time with each token, and the app shows it on the remote's row
  ("Access expires in 3 days 22 h", in red within 2 days). With
  [email notifications](../notifications.md) on, reminders arrive 24 hours and
  6 hours before, when it has ended, and once a day for 3 more days; a reconnect stops them.
- After that, the row shows "Access expired … ago. Reconnect it.", **Run now** and **Verify** of
  a job that uses the remote are refused ("Reconnect <name> first"), and its scheduled runs are
  not started (each skipped occurrence shows on the job and is not run later; one email per job
  says so). Nothing is lost: the files already copied stay at the destination, and the next run
  skips them. A run still going when the token expires ends with "source refused access —
  reconnect the remote" (or "destination …"); run it again after the reconnect.
- To reconnect: **Remotes** → the remote → **Reconnect** → pick the same account in Google's
  account chooser → allow. You do not enter the client ID or secret again (leave the secret field
  empty), and jobs need no change. See [Reconnect](#reconnect).
- Each remote has its own 7-day clock, counted from its own last Connect or Reconnect.

Good for trying the app out and for backups you run by hand; poor for unattended scheduled
backups, which stop working a week after each connect unless you reconnect each week (the
reminder emails tell you when).

#### Publish the app to In production

For unattended backups.

- **"Publish app" stays disabled until the Branding page is filled:** app name, user support
  email, developer contact email, **homepage URL**, **privacy policy URL** and the **authorized
  domain** they are on. Google's tooltip: "Valid app name, support email, homepage url, and
  privacy policy url are required for switching the app to external production mode."
- Google's help ([Manage app branding](https://support.google.com/cloud/answer/15549049)) states
  that the homepage must be on a verified domain you own, describe the app (not only a login
  page) and link the privacy policy, and that the privacy policy must be on the same domain.
- **The app's own address does not fit**: it sits behind Cloudflare Access, so Google (and anyone
  else) sees only a login page there. You need a domain you own, with those two pages on it.
- How strictly Google checks these fields for an app that is **not submitted for verification**
  is not confirmed.
- You do **not** need Google's verification for an app only you use; the "Google hasn't
  verified this app" screen above is the price.
- Refresh tokens then do not expire on a timer. They can still stop working for the reasons
  below.

#### Internal (Google Workspace only)

An Internal app has no publishing status and no 7-day limit, and needs nothing beyond the app
name and emails of step 2. Only accounts of your Workspace organisation can sign in.

#### Other reasons a refresh token stops working

In every status:

- It has not been used for **six months**. A scheduled job keeps its token in use.
- It is one of more than **100** live refresh tokens per Google account per OAuth client: each
  Connect or Reconnect makes a new one, and past 100 the oldest stops working.
- You revoked the app's access in your Google account.
- At sign-in you chose **time-limited access** on Google's consent screen: the token stops when
  that time is up.
- On Google Workspace, an administrator restricted the app's access to Drive, or set a session
  length that ends it.

In each case the fix is a [Reconnect](#reconnect) (on Workspace, once the administrator allows
the access again).

## Reconnect

**Reconnect** (on the remote's row) signs in again and replaces the stored refresh token. The
type, the client ID and the account stay; you may paste a new client secret, or leave the field
empty to keep the stored one. You must sign in with **the same Google account** (the app compares
Google's stable account id, so a changed email address is fine); another account fails with "You
signed in with another account or drive than this remote uses" and changes nothing.

The row shows **Reconnect needed** when Google refused the stored authorization during a run, a
folder listing or a **Test**:

- "Access was revoked or has expired. Reconnect to sign in again." Google answered
  `invalid_grant`: you removed the app's access in your Google account, the consent screen is in
  "Testing" and 7 days passed since the last Connect or Reconnect, the token was unused for six
  months, it was one of more than 100, or the time-limited access chosen at sign-in ran out (see
  [Other reasons a refresh token stops working](#other-reasons-a-refresh-token-stops-working)).
- "The provider refused the app's client ID or secret …. Reconnect with a new client secret."
  The client's secret was disabled or deleted: create a new secret on the client (Clients →
  your client → Add secret) and reconnect with it (when several remotes use the client, one
  reconnect can save it for all of them: see
  [Several accounts with one app](#several-accounts-with-one-app)). **If the OAuth client
  itself was deleted, Reconnect cannot help**: a reconnect keeps the remote's client ID. Create a new client,
  connect it as a new remote, point the jobs at the new remote and delete the old one.

A run that meets a refused authorization ends at once with "source refused access — reconnect the
remote" (or "destination …"), instead of failing file after file. While the row shows
**Reconnect needed**, or once the access end Google reported has passed, **Run now** and
**Verify** of a job that uses the remote are refused and its scheduled runs are not started (see
[Leave the app in Testing](#leave-the-app-in-testing)). Nothing else needs changing after a
successful reconnect; jobs keep using the remote, and a new 7-day clock starts for an app in
Testing.

**Deleting a remote does not revoke its access at Google.** Remove the app at
<https://myaccount.google.com/connections> (Your connections to third-party apps & services) if
you no longer use it.

## Several accounts with one app

One OAuth client serves any number of Google accounts. Each account is its own remote, with its
own sign-in and its own refresh token; you register the app and paste its client secret once.

To add another account: **Add a remote** → **Google Drive**. When a Google Drive remote already
holds an app, the form's **OAuth app** choice starts on **Use the app of another remote**;
pick it in **App used by** (each choice names the remotes that use that app, and the form shows its
client ID), choose **Connect**, and pick the other account in Google's account chooser. The form
then has no client ID or secret field: the Worker copies both from the chosen remote's stored
settings and encrypts them again for the new remote. The secret is never shown and never sent
to the browser. **Enter another app** is one click away, for a client of another Google Cloud
project. An app whose every remote shows "Reconnect needed" because Google refused its client
is greyed out ("needs a new client secret: reconnect it first").

The copy is independent: nothing links the two remotes. Deleting or renaming one leaves the
other as it is, and so does reconnecting one, unless you choose there to save a new client
secret for the others too (below). Remotes that share an app say so on their row of the Remotes
page ("This app is also used by …").

- Google shows its account chooser on every **Connect** and **Reconnect**: pick the account the
  remote is for. A reconnect must still use the remote's own account.
- With the consent screen in **Testing**, only the test users you list can sign in: add each
  account. Each remote's access then expires 7 days after its own Connect or Reconnect (see
  [Leave the app in Testing](#leave-the-app-in-testing)). An **Internal** app takes only
  accounts of your Workspace organisation.
- **A new client secret for an app several remotes use.** Reconnect one of them, type the new
  secret, and leave **Also save the client secret for …** ticked. The box shows only when other
  remotes use the app and only once a new secret is typed: a reconnect that keeps the saved
  secret never passes it on (it could overwrite a newer secret another remote already holds).
  Once Google accepted the secret at that sign-in, the Worker saves it into every other Google
  Drive remote with the same client ID: their own sign-ins and refresh tokens stay, and a
  "Reconnect needed" that Google's refusal of the client caused is cleared. The notice after
  the sign-in says for how many remotes the secret was saved, and for how many it could not be:
  reconnect those with the same secret, or, if a remote's saved settings cannot be read, delete
  it and connect it again (a Google Drive remote whose settings cannot be read counts as "could
  not be changed" on every share, whatever its app, since its client ID is unknown). A
  mistyped secret changes nothing: the sign-in fails first. Without the box, reconnect each
  remote with the new secret.
- A settings file holds each remote's client ID and no secret. When **Import** offers to add a
  missing Google Drive remote whose client ID is the app of a remote you already have, its
  **Connect** form uses that app, so you only sign in.

Not yet tried on a real Google account: connecting a second account this way, and saving a new
client secret for several remotes.

## The connect flow and your logs

- **Connect** posts the client ID and secret to the Worker (with
  [another remote's app](#several-accounts-with-one-app), only that remote's id), which answers
  with Google's sign-in address; the browser goes there in the same tab. After you allow
  access, Google sends the browser back to `/api/oauth/callback/gdrive?state=…&code=…`, still
  behind Cloudflare Access.
- The `state` is valid **once**, for **10 minutes**, for the Access user who started the flow, on
  the same address. An expired or reused one fails with "The sign-in could not be matched to a
  Connect started here".
- **The authorization code appears once in the Worker's request log**, because it is part of
  that callback address. It is useless after the app redeemed it (single use, bound to the app's
  PKCE verifier and client secret). No token or secret is ever logged.
- **"The provider granted no lasting access (no refresh token)".** The Worker asks Google for
  offline access with a consent prompt every time (`access_type=offline`,
  `prompt=select_account consent`), so Google should always issue a refresh token. If it does
  not, remove the app's access at <https://myaccount.google.com/connections> and connect again;
  also check that the client is of type **Web application**. Google shows its account chooser on
  every Connect and Reconnect, so pick the account this remote is for; without it Google could
  use the account the browser is already signed in to. That Google still issues a refresh token
  with the account chooser and the consent prompt together has not yet been tried on a real
  Google account (Google documents the combination, and says a refresh token comes with offline
  access and the consent prompt).
- **After a failed sign-in the return address can carry `retry=<token>`** next to the error code
  (`/remotes?oauth_error=…&retry=…`; see [When the sign-in fails](#when-the-sign-in-fails)). The
  token is 32 random bytes made after the failure, unrelated to the `state`, the code or the
  client secret, which cannot be derived from it. The page removes it from the address at once
  and keeps it in the page's memory only. It works once, within 15 minutes, for the Access user
  of the failed sign-in, on the same address. Like the callback's `code` and `state`, that
  request line can appear in the Cloudflare request logs of your own account.

### When the sign-in fails

When Google refuses the sign-in, or you deny access on its consent screen, the browser comes
back to the Remotes page with the error and **what you typed, except the client secret**: the
name, the client ID, **Encode special names** and the choice of app. For a reconnect, the app
remembers which remote it was and the **Also save the client secret for …** box. These fields
are kept in this browser tab's storage only, for at most an hour, and removed when a sign-in
succeeds. The client secret is never kept in the browser.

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
yours is kept in its place (only one is kept), and after the 15 minutes. "This sign-in can no longer be tried again"
means one of these happened, or the button was used already (in another tab, or before going
Back): use the form.

Try again is not offered when the sign-in could not be matched to a Connect started here (the
form comes back, but the sign-in cannot be trusted), when another remote took the name meanwhile,
or when the remote being reconnected was deleted: use the form. Going **Back** from
Google's own error page (for example a wrong redirect URI) brings the fields back but not Try
again, because no sign-in reached the app; type the client secret again.

Not yet tried on a real Google account: Try again after a denied consent, and Back from Google's
error page.

### Changing the app's address

The redirect URI is built from the address you open the app at. After moving the app to another
address (a custom domain, or back to `workers.dev`), add the new redirect URI to the OAuth
client, and connect or reconnect from the new address. Connected remotes keep working without a
reconnect (refreshing a token does not use the redirect URI); only **Connect** and **Reconnect**
need the new URI.

## Google documents

When Drive is the source, Google-native documents are exported:

| Google type | Copied as |
| --- | --- |
| Docs | `<name>.docx` |
| Sheets | `<name>.xlsx` |
| Slides | `<name>.pptx` |
| Drawings | `<name>.pdf` |

- **The 10 MB limit.** Google exports at most 10 MB per document. A larger one is a failed item,
  `not copied: the provider refuses to export this document because the export is over its limit
  …`, and the run gets the warning "not copied: N documents
  too large to export". The "too large" answer is remembered until the document changes.
- **An export that answers "not found"** is not taken as a deleted document: the app asks Drive
  for the file once more, and leaves it out of the listing only if Drive says it is gone or in
  the trash. Otherwise it is a failed item like the one below, so mirror deletions never remove
  its backup copy.
- **An export that fails** (Google keeps answering an error after the retries, or refuses that
  document for another reason, including the per-file download limit `downloadQuotaExceeded` and
  a 403 Drive gives no readable reason for) is a failed item, `not copied this time: the provider could not
  export this document …`. It does not stop the listing or the run, and is not
  counted in the warning. A rate limit or an account-wide quota (a 403 `rateLimitExceeded`,
  `userRateLimitExceeded`, `dailyLimitExceeded` or `quotaExceeded`) is not such a failure: the app
  waits (as Drive asks, at most 30 seconds per wait) and retries the listing step several times; if Drive still
  refuses, the run stops with `the run stopped: the scan step kept failing (<reason>)`, and a
  later run tries again.
- **Sizes.** An export's size is known only after exporting it. The app remembers the size per
  document and modification time, so an unchanged document is not exported again by every
  listing; a run copies a document again only when Google reports it modified. The first listing
  of a folder with many documents exports them three at a time, which takes a while.
- **Names.** The exported name is the document's title plus the extension. A document whose title
  already ends in that extension gets it twice (`Report.docx.docx`), so it never collides with a
  real file `Report.docx`. A real file `Report.docx` next to a Doc titled `Report` is a duplicate
  name (see below).
- **No checksum.** An export has no checksum to compare, so a large one cannot resume a part after
  an interruption; at 10 MB at most, it is always copied whole.
- **Forms, Sites, Maps and other Google types** have no export: each is a failed item `not
  copied: this item has no downloadable file …`.
- **Google documents at a destination are never touched.** The app never deletes, moves,
  overwrites or replaces a Google-native item: a file the job would write at the exported name of
  a document fails instead, and mirror deletions and version pruning never remove one.

## Duplicate names

Drive allows two files of the same name in one folder; a path cannot then say which one is meant.
The app never picks one:

- On a **source**, every file that shares its exact name with another item of the folder is a
  failed item, `not copied: two items in this folder share this exact name …`. Two folders of one
  name (or a folder and a file) are a failed item `<name>/`, `folder not scanned, nothing inside
  was copied: two folders, or a folder and a file, share this name …`, and that run makes **no mirror deletions** at all, as for a folder
  that could not be listed.
- On a **destination**, a path that runs through a duplicate name fails the file with `not
  copied: the destination folder already holds two items with this name (Google Drive allows
  that) …`.
- They keep failing on every run until you rename one of them in Drive. No data is touched.

Names are compared exactly, with case: `Report.txt` and `report.txt` are two different files on
Drive, so mirror deletions with plain names are allowed on a Drive destination.

If two copies of the same new file reach Drive at the same moment (a step of the run started
again after the platform interrupted it, or another program writing the same name), the app
keeps the older one and removes its own. When the copy kept holds exactly the bytes the app sent,
the file counts as copied. Otherwise the file fails with `not copied: another copy of this file
reached Google Drive at the same moment …`, and the next run copies the file again.

<a id="names-with--and-dots"></a>

## Names with / and dots

Drive allows `/` in a name (`2023/24`, `Invoice 01/2024.pdf`) and names `.` and `..`; the app's
paths cannot hold them. With the remote's option **Encode special names** on (on by default
for a new remote; change it under **Rename**; see [Encode special names](../limits.md#encode-special-names)):

- **`/` in a name** is `／` (U+FF0F) inside the app: `2023/24` is `2023／24`. Written back to a
  Drive remote with the option on, it is `2023/24` again.
- **Names `.`, `..`** are `‛.`, `‛..` inside the app (`‛` is U+201B). An empty name (never
  expected from Drive) is refused with or without the option: `not copied: the name has an empty,
  . or .. part, or a character no path can hold — the app cannot address it. Rename it at the
  source`.
- **A name that really holds `／`**, or `‛` right before `／`, gets extra `‛` inside the app so
  it comes back exactly: a run of n `‛` right before a real `／` becomes 2n + 1 (`a／b` is
  `a‛／b`, `a‛／b` is `a‛‛‛／b`), and a run of n `‛` right before a `/` becomes 2n (`a‛/b` is
  `a‛‛／b`). A run of `‛` before a name `.` or `..` gains one (`‛.` is `‛‛.`). Other characters
  are unchanged.
- **Without the option** such a file fails `not copied: the name holds / or is . or .. — the app
  cannot address it while “Encode special names” is off for the source remote. Turn on …`, and
  such a folder is a failed placeholder (`folder not scanned, nothing inside was copied: its name
  is empty …, holds / or is . or .. …`; nothing inside is copied); the folder picker and Browse
  add "Turn on “Encode special names” for this remote to copy it" (only while the option is off).
- **A file or folder named exactly `‛`** from another storage type cannot be written to a Drive
  remote with the option on (it would be an empty name): `not copied: this name cannot be stored
  on Google Drive …`.
- **With plain names to another storage type** the backup shows `／` (`2023／24` on WebDAV);
  restored to a Drive remote with the option on, `2023/24` comes back. With encrypted names the
  backup shows only encrypted names, and the same restore gives the original name.
- **Turning the option on or off** clears what the app remembers about every job that uses the
  remote (the previous versions stay listed); the next run checks every file again, adopts the copies already there and copies the
  names it can now reach. A name that really holds `‛` or `／` gets a new name inside the app and
  is copied once more; its old copy stays at the destination.

## Deletions go to the trash

Every deletion the app makes on Drive moves the file to the **Drive trash**: mirror deletions,
version pruning, and an existing file replaced by a server-side copy or a move. Trashed files
**count against your Drive storage** until the trash is emptied. Google empties it after 30
days; to free the space sooner, open <https://drive.google.com/drive/trash> and choose **Empty
trash** (or delete single files there). The app never deletes a folder, except an empty one it has
just created itself when another writer created the same folder, or a file of that name, at the
same moment.

## How files are written

- **Resumable upload sessions.** Every file is uploaded through one resumable session: up to
  8 MiB at a time (32 × 256 KiB), buffered in the Worker so a failed request can be sent again.
  A large file is uploaded in parts, one Workflow step each, all into the same session; the last
  piece is held back until the final step, so the file at the path changes only when the upload
  completes. A small file still opens a session (at least two requests); a single-request path for small
  files is not built yet.
- **Replacing a file keeps its Drive id** (a content update); a new path creates a file.
- **The session address** Drive returns must be on `https://www.googleapis.com`; the app refuses
  any other host before sending anything.
- **Upload sessions expire after one week.** A large file whose upload is interrupted for longer
  (for example a paused or repeatedly failing run) fails with `not copied this time: the
  destination no longer has the folder or the upload this file was going to (HTTP 404) …`, and
  the next run uploads it again from the start.
- **Checksums.** Drive reports an MD5 for each file. The app uses it as the file's validator to
  tell whether a file changed. It cannot prove that a retried part's bytes are the ones read
  before (Drive checks the MD5 in one request and sends the bytes in the next), so when a part of
  a large file read from Drive must be retried, the file starts again from its first part under
  a fresh key, at most 10 times in a run; after that it fails `upload kept restarting …` and the
  next run starts it again. **Very large files read from Drive need a steady connection.**

## Previous versions and mirror deletions

- **Previous versions** are server-side copies (`files.copy`) into `.ecs-versions/<path as
  stored>/<run time>` inside the job's destination folder; the bytes do not pass through the
  Worker. Pruned versions go to the trash.
- **Mirror deletions** work with plain or encrypted names (Drive keeps names that differ in case
  apart). Deleted files go to the trash.

## Browsing and verifying

- **Permissions.** Browse, downloads and verify only list and read; they never write, move or
  trash anything. They use the access the remote was connected with (the `drive` scope; there is
  no read-only connection).
- **Google documents in Browse** are listed under their exported names (`Report.docx`,
  `.xlsx`, `.pptx`, `.pdf`), marked "exported when downloaded", with the size as an estimate.
  Opening a folder exports each document whose size the app has not recorded yet, three at a
  time, as a run's listing does: that counts against Google's export quota and is slow in a folder
  of many documents. A document's download is a fresh export, sent without a length (two exports
  may differ in size) and cut off past 1 GiB; Google's own limit is 10 MB per export. A document
  over that limit, a Form or Site, or two items of one name, are listed with the reason and no
  action. A download is refused before any byte is sent when the file changed since the
  download link was made (its MD5 no longer matches); a Google document has no MD5, so its
  export is not checked that way.
- **Verify** looks only at what a job stored. A Google document, or an item with no file, sitting
  where a stored copy should be is reported `not the stored copy: an exported document or an item
  with no file` (the app never writes one); two items of that name are `not verified: the storage
  holds two items of this name`. Documents a run could not export are failed items of that run,
  not part of a verify.
- **A full verify downloads every file** of the backup. Drive does not bill downloads, but they
  count toward Google's download quotas.

## Limits and rate limits

- **Daily upload quota.** Google allows about 750 GB of uploads per account per day. Past it,
  Drive refuses uploads until the next day. If Drive reports it as a rate limit, the app slows
  down and retries; if it answers `dailyLimitExceeded` or `quotaExceeded`, the files fail at once
  with `not copied this time: every try met a temporary error (dailyLimitExceeded) …`. Either
  way a later run copies them (which of the two answers Drive gives has not been checked on a
  real account yet).
- **Rate limits.** Drive answers "slow down" (HTTP 429, or 403 `rateLimitExceeded` /
  `userRateLimitExceeded`) when a run sends too much at once. The app waits as Drive asks and
  retries; the run takes longer but does not fail for it. A run's scan lists up to 4 folders at
  the same time; a scan step that is retried lists one at a time. A batch copies up to 3 files
  of at most 4 MiB at once from or to Drive (the memory held for Google-document exports keeps
  it at 3; see [How long a run takes](../using.md#how-long-a-run-takes)). Any other 403 fails the file
  with a message for its reason, never Drive's own text: storage full (`storageQuotaExceeded`) reads
  `not copied: the destination is full or over its quota …`, a permission problem `not copied:
  the destination refused access to this file or folder …` (`the source …` when reading).
- **Storage full:** Drive refuses the upload with a 403; free space (including the trash) and run
  the job again.
- **Name and path limits.** Drive documents none. The app assumes 1000 bytes per name and 16,000
  bytes per path (to be confirmed on a real account). With encrypted names, an encrypted name
  over 1,000 characters (a name over 597 bytes) is stored as nested folders named `0…` ending in
  an entry named `1…`, each at most 143 characters, which the app and the offline tool read as
  one name (see [Long encrypted names](../limits.md#long-encrypted-names)); covered by automated tests
  only, not yet run on a real account.
- **Every request** goes to `https://www.googleapis.com` with the access token, and redirects are
  never followed.
- **Timeouts.** A request whose answer does not start within 2 minutes (5 minutes for a piece of
  an upload) is given up and retried; a token request gets 30 seconds. A download that has
  started is never cut by this.

## Error messages

| Message | Meaning |
| --- | --- |
| `not copied: two items in this folder share this exact name …` | A duplicate name on a source (item error) |
| `folder not scanned, nothing inside was copied: two folders, or a folder and a file, share this name …` | A duplicate folder on a source; that run makes no mirror deletions |
| `not copied: the destination folder already holds two items with this name (Google Drive allows that) …` | A duplicate name on a destination path |
| `not copied: the name holds / or is . or .. — the app cannot address it while “Encode special names” is off for the source remote …` | A name with `/`, or `.` or `..`, with **Encode special names** off (see [Names with / and dots](#names-with--and-dots)); a folder: `folder not scanned, nothing inside was copied: its name is empty …, holds / or is . or .. …` |
| `not copied: the name has an empty, . or .. part, or a character no path can hold …` | An empty name, with or without the option |
| `not copied: this name cannot be stored on Google Drive (it would become an empty name) …` | A name `‛` from another storage, with the option on |
| `not copied: another copy of this file reached Google Drive at the same moment …` | Two copies of one new file reached Drive at once and the one kept holds other bytes; the next run copies the file again |
| `not copied: the provider refuses to export this document because the export is over its limit …` | A Google document over 10 MB |
| `not copied this time: the provider could not export this document …` | A Google document whose export failed; the next run tries again |
| `not copied: this item has no downloadable file …` | A Form, Site, Map or other Google type with no export |
| `gdrive delete: a Google document is never deleted` | Mirror or pruning reached a Google-native item; nothing was deleted |
| `not copied this time: the destination no longer has the folder or the upload this file was going to (HTTP 404) …` | The upload was interrupted for more than a week, or a folder on the path was removed during the run; the next run starts it again |
| `not copied: the destination is full or over its quota …` | Drive answered 403 `storageQuotaExceeded` |
| `not copied: the destination refused access to this file or folder …` (or `the source …`) | Drive answered 403 for another reason than a rate limit or a quota (a permission problem) |
| `not copied this time: every try met a temporary error (dailyLimitExceeded) …` (or `quotaExceeded`) | Drive's account-wide usage limit; it lifts by itself and a later run copies the file |
| `not copied: the destination answered with an error the app has no advice for (DETAIL) …` (or `the source …`) | Any other error; DETAIL is Drive's HTTP status and reason, never its message |
| `not copied: at the destination a file and a folder would need the same name, which only S3 allows …` | A file stands where the path needs a folder, or the reverse (for example S3 keys `a` and `a/b`): nothing is created |
| `source refused access — reconnect the remote` (or `destination …`) | The run's error when Google refused the authorization; see [Reconnect](#reconnect) |
| `authentication failed on source — reconnect the remote` (or `destination`) | One file failed because Google answered "not signed in" twice although the token refresh worked. No "Reconnect needed" badge shows then; a Reconnect is still the fix if it keeps happening |
| `not deleted: authentication failed on destination — reconnect the remote` | A mirror deletion refused for the same reason |
| `access was revoked or expired — reconnect the remote` | The folder picker, after Google refused the authorization (Browse says "This remote refused its sign-in or credentials. Reconnect this remote on the Remotes page.") |
| `two items share this name on the remote — rename one` | The API's answer when Browse inspects or downloads a name two Drive items share |
| `the remote refuses to export this document: it is too large` | The API's answer when Browse downloads a Google document over the export limit |
| `not the stored copy: an exported document or an item with no file` | Verify: a Google document or an item with no file where a stored copy should be |
| `Google access was revoked or expired — reconnect` | **Test** after Google refused the authorization |
