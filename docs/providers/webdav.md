# WebDAV storage

StorageRelay talks to Nextcloud, ownCloud (classic, Server 10/11), Hetzner Storage Boxes,
Koofr, Fastmail Files, InfiniCLOUD, Yandex Disk and other WebDAV servers over HTTPS with a
username and password (HTTP Basic auth). Each of these has a preset in the remote form, with
its guide in [Provider guides](../providers.md). For pCloud, use the pCloud storage type (see below).

**Status: beta.** Koofr has been the destination and the source of real backups; every other
WebDAV test ran against the app's in-memory fake WebDAV server.
[What has been tested](../tested.md) has the list.

A remote has these fields:

| Field | Meaning |
| --- | --- |
| Folder | Optional. A folder on the server that becomes the remote's root (it must already exist); empty for the whole account |
| Server URL | The server's WebDAV URL, e.g. `https://cloud.example.com/remote.php/dav/files/me/`. Must be `https://` and name a public host (see "Other WebDAV servers"); a trailing `/` is added if missing |
| Username | The WebDAV login (see each provider below) |
| Password | Preferably an **app password** that only this app uses (see below) |

The presets in the remote form build the URL for you: fill in the fields that stand for its
`<…>` placeholders (the URL itself is not editable). With **Custom WebDAV server** you type the
whole URL. Either way, to keep the app inside one folder, enter that folder in the **Folder**
field rather than in the URL.

## Use an app password

Where the provider offers one, create an **app password** (or a sub-account) just for this app
instead of giving it your account password. You can then revoke it at any time without changing
your main password, and it cannot be used to sign in to the provider's website.

The password is stored in D1 encrypted (AES-256-GCM under a key derived from `APP_SECRET`) and
never appears in logs, API responses or error messages.

### pCloud

**Use the pCloud storage type** ([its guide](pcloud.md)), not WebDAV. pCloud's WebDAV access
needs your account password, and with two-factor login each new sign-in waits for an email
confirmation, so scheduled backups over WebDAV cannot work. That email is titled "New login attempt. Is this you?" (headed "Confirm Account Access"); it
must be confirmed within 3 minutes, and one login often brings several. What pCloud does with
two-factor authentication off was not measured. The details are in
[Provider guides: pCloud](../providers.md#pcloud).

### Nextcloud

1. **Settings** → **Security** → **Devices & sessions**.
2. Enter a name (e.g. `StorageRelay`) and click **Create new app password**.
3. Use the **login name** it shows as the username and the generated password (shown once).
4. URL: `https://<host>/remote.php/dav/files/<user>/`, where `<user>` is your **user ID**,
   which can differ from the name you log in with (e.g. with LDAP or email logins). Copy the
   exact URL from **Files** → **Files settings** (bottom left) → **WebDAV** rather than typing
   it. To limit the remote to one folder, enter it in the **Folder** field.

### Hetzner Storage Box

1. In the Hetzner console, open the Storage Box and turn on **WebDAV** support and **External
   reachability**. External reachability is **required**: the app runs on Cloudflare and
   connects over the internet, and without it every request fails.
2. Create a **sub-account** whose home directory is the folder this app may use, with WebDAV
   and **External reachability** on. A sub-account gives the app its own password and keeps it
   out of the rest of the box; avoid using the main account's password.
3. URL: `https://<user>.your-storagebox.de/`, where `<user>` is the account name, e.g.
   `u123456` or, for a sub-account, `u123456-sub1`. The username is that same name.

### Koofr

1. **Preferences** → **Password** → **App passwords**.
2. Enter a name and click **Generate new password**.
3. Username: your Koofr email address; password: the generated app password.
4. URL: `https://app.koofr.net/dav/Koofr/` for your Koofr storage. Connected storages (e.g. a
   linked Dropbox) appear under `https://app.koofr.net/dav/<storage name>/`.

### Other WebDAV servers

Any server that implements RFC 4918 `PROPFIND`, `GET` with `Range`, `PUT`, `MKCOL`, `MOVE` and
`DELETE` over HTTPS should work. Use the URL of a folder (a collection), not a file. The Worker
runs on Cloudflare and cannot reach private or LAN addresses.

**The URL must name a public host**: private, loopback, link-local (with the cloud metadata address `169.254.169.254`), CGNAT,
documentation and other special-purpose addresses in any spelling, local names (`localhost`,
`*.localhost`, `*.local`, `*.internal`, `*.lan`, `*.home.arpa`, any name without a dot), names
with `_` in a label and names ending in a dot are refused when the remote is saved (`must use a
public host — …`) and every time it is used (a remote saved earlier with such an address fails
**Test**, Browse and runs, with nothing sent, until you edit it). The app does not look names up:
a name that resolves to a private address is for the Cloudflare platform to refuse.
`ALLOW_LOCAL_HTTP=true` lets exactly `localhost` and `127.0.0.1` through, for local development
only.

## How the app uses WebDAV

- **Listing** is a `PROPFIND` with `Depth: 1` per folder. Names with spaces, `%`, `#`, `?`, `+`,
  `&` and non-ASCII characters are fully supported. Paths are at most 4096 bytes. WebDAV has no
  paging: a folder is listed in one response, which may be at most 32 MiB (roughly 50,000
  entries). A larger folder fails the run with `webdav PROPFIND response is too large`. Split
  such folders into subfolders. A run's scan lists up to 4 folders at the same time; a scan step
  that is retried (for example after several very large folders at once ran out of memory)
  lists one at a time.
- **A folder that disappears while it is scanned**, or that the server lists but cannot open, is
  a failed item `folder/` with `folder not scanned, nothing inside was copied: it was listed but
  could not be opened …`, so the run ends "Succeeded with errors" instead of quietly leaving
  it out. If the job's own source folder is missing, the run fails with `source folder not
  found`.
- **Names with `\`** are not sent to a WebDAV destination with plain names (a server on Windows
  may take `\` for a folder separator). Such a file fails with `not copied: the name contains \
  and this destination cannot hold it in a name …`. S3 sources can hold
  such names; S3 destinations accept them. Encrypted names never hold `\`.
- **No name substitutes.** WebDAV remotes have no **Encode special names** option (see
  [Encode special names](../limits.md#encode-special-names)): names are written and read as
  they are. With plain names, a backup of another storage's names shows that storage's
  substitutes as ordinary characters (an S3 key `/backups/db.tar` is a folder named `‛`, a Drive
  name `2023/24` is `2023／24`); restored to S3 or Drive with the option on, the originals come
  back.
- **Names are at most 255 bytes** (UTF-8). With plain names a longer one fails `name too long
  for this destination: N bytes, the limit is 255. …`. With encrypted names a name grows to about
  1.6 times its length plus 45 characters, so an encrypted name over 255 characters (a name over
  131 bytes) is stored as nested folders named `0…` ending in an entry named `1…`, each at most
  143 characters; the app and the offline tool read them as one name (see
  [Long encrypted names](../limits.md#long-encrypted-names)).
- **A name the server sends in a form the app cannot address** (an href that is not valid UTF-8
  once decoded, such as a Latin-1 `caf%E9.txt` on an Apache server, a `.` or `..` part, or an
  encoded `/`) fails that one item (`not copied: the server sent this name in a form the app
  cannot address …`, or `folder not scanned …` for a folder); the rest of the folder is listed.
  That run makes no mirror deletions.
- **Names that differ only in case or Unicode form.** Many WebDAV servers treat `Report.txt` and
  `report.txt` as one file. With plain names the app copies one of two such files (the one the job
  already backed up; when none or both were, the path that sorts first by code point,
  `Report.txt` before `report.txt`; also on a server that keeps such names apart, which the app
  cannot tell) and fails the other with `not
  copied: the name differs only in upper/lower case from “…” in the same folder …` (or `… only in
  Unicode form …`), so neither overwrites the other. Two folders that differ only in case but
  hold different file names are not refused; on such a server their files end up in one folder.
- **Names that differ in the dots or spaces at their end** (`report.txt.` and `report.txt`) are
  one file on a server on Windows. The app cannot tell which system a server runs, so on every
  WebDAV destination with plain names it copies one and fails the other with `not copied: the
  name differs in the dots or spaces at its end from “…” …`.
- **That other name may be a copy the job still holds**, of a file deleted or renamed at the
  source: plain-name jobs here make no mirror deletions, so its record stays. Rename the file
  that fails; renaming or deleting the other at the source does not free the name.
- **Folders addressed without a trailing `/`**: the app follows exactly one redirect to the same
  path plus `/` (Apache) and retries in that form after a 409 (nginx). It never follows any
  other redirect.
- **Uploads** are a single `PUT` per file with an exact `Content-Length` (WebDAV has no multipart
  upload). The app uploads to a temporary name and then renames it into place with `MOVE`
  (`Overwrite: T`), so a half-written file never replaces a good one. The temporary file of an
  upload that a run left when it stopped is deleted by the job's next run (the files and folder
  of the overwrite check, below, are not). A `MOVE` onto an existing
  **folder** is refused (with `Overwrite: T` the server would delete that folder first). After
  the `MOVE`, the app checks the file's size at its final name; if it differs, the file fails
  with `not copied: after the upload the destination reported another size than was sent …`
  and is copied again on the next run. A server
  that stores files at a different size than it received (for example one that transparently
  compresses or converts them) fails every file this way; use a different destination for it.
- **A server that does not show a new folder or file at once.** Some servers answer HTTP 404
  for a folder or a file that was created a moment before: seen on Koofr on 2026-11-21, where
  31 files of one run failed this way although nothing had been removed (which request met the
  404, the upload or the rename into place, was not recorded then). The app now tells such a
  404 apart from a folder that is really gone. A `MOVE` that answers 404 for a temporary file
  this run has just uploaded is sent again after 1, 2 and 4 seconds; if it still answers 404,
  the temporary file is removed and the file is uploaded again with its next attempt. A `PUT`
  that answers 404 under a folder this run has just created, or one that a `PROPFIND` shows is
  there, is also tried again with the file's next attempt. These attempts are the same retries
  as for a busy server. When the 404 outlasts all of them, the file fails with `not copied
  this time: the destination kept answering that a folder or a file this run had just created
  there is not found (HTTP 404, CODE) …`, where CODE is `PutNotVisibleYet` (the upload) or `MoveNotVisibleYet` (the rename),
  and the next run tries it again. A 404 for a folder or file this run did not just create
  still means it is gone: the file fails at once with `not copied this time: the destination no
  longer has the folder or the upload this file was going to (HTTP 404, CODE) …`, where CODE is
  `PutNotFound` or `MoveNotFound`. A copy that meets no 404 sends no extra request. Whether
  this cures Koofr's 404s is not yet confirmed: when the job that met them ran again
  (2026-11-23), no `MOVE` was answered 404 in the first 952 files timed.
- **A file can be at most 96 MiB.** There is no standard for uploading a WebDAV file in
  pieces, so the whole file goes in that one `PUT`, and Cloudflare, which runs the app, limits
  each request body a Worker's run sends to 100 MiB
  ([Cloudflare's limits](https://developers.cloudflare.com/durable-objects/platform/limits/#outbound-http-request-body-size),
  "Outbound HTTP request body size"). The app refuses a file whose stored form is over
  100,664,928 bytes (an encrypted file of 96 MiB) before it sends anything, not even the
  folder: the file fails on every run with a message that names both limits (the Limits guide's
  table, below), and the rest of the run goes on. Back such a file up with a job to an
  S3-compatible, Google Drive, OneDrive, Dropbox or pCloud destination, which take a large file
  in pieces, or
  leave it out with an exclude pattern. Cloudflare can raise the limit for an account on
  request, but the app always uses 96 MiB. The remote form says so under its fields
  ("Largest file it can receive: 96 MiB …").
- **The server's own request limit.** A server or a proxy in front of it (nginx
  `client_max_body_size`, a provider's upload limit) may refuse a smaller request with HTTP
  413. The file fails with `not copied: the destination server refused the file as too large
  (HTTP 413 or the storage's size limit) — a WebDAV file is sent in one request …` on every
  run; the rest of the run goes on. Raise the limit if you run the server; otherwise back the
  file up with a job to an S3-compatible, Google Drive or OneDrive destination, or leave it out
  with an exclude pattern.
- **Time and CPU per file**: without multipart upload, each file is copied in one step, which
  must finish within an hour and within the Worker's CPU limit of 5 minutes per step (`cpu_ms`
  300000 in `wrangler.jsonc`). With files of at most 96 MiB, the hour is what a very slow
  server can still run out of: a file whose upload takes longer fails after the step's
  retries, on every run.
- **Previous versions** (with **Previous versions to keep** above 0): after the new file is
  uploaded to its temporary name and before it is moved into place, the old file is moved with
  `MOVE` to `<job folder>/.ecs-versions/<path as stored>/<UTC time of the run>` (the folders are
  created with `MKCOL` first). The server moves it, so it never passes through the Worker and
  costs no upload. Before every upload the app looks with `PROPFIND` at the destination path and
  at the version path, so a versions job costs two extra `PROPFIND`s per file. If something already sits at the version path, the file fails
  with `could not keep the previous version (its name is taken)` and nothing is moved. Pruning
  deletes old versions with `DELETE`, never a folder; empty folders stay under `.ecs-versions`.
  **A window to know about:** the old file is moved aside, and the job's record of it dropped,
  before the new file is moved from its temporary name into place. If that last `MOVE` fails,
  the original path holds no file until a later run copies it again, and the only copy of the
  old file at the destination is the one in `.ecs-versions`.
- **Mirror deletions** need an **Encrypt** job with file and folder names encrypted on a WebDAV
  destination. Many WebDAV servers treat `Report.txt` and `report.txt` as one file, so with plain
  names a rename that changes only the case would delete the only copy; the app refuses to save
  such a job (`mirror deletions on this destination need encrypted names …`). Encrypted names
  differ in more than case, so they are safe. Before each deletion the app checks the path with
  `PROPFIND`: a folder is never deleted (a WebDAV `DELETE` would remove everything in it), and a
  file whose size changed is not deleted. With versions on, the deleted file is moved into
  `.ecs-versions` instead of deleted.
- **Folders** are created with `MKCOL`, one level at a time; an existing folder is fine. Files
  copied at the same time into one new folder share each level's `MKCOL`.
- **Small files at once.** A batch copies up to 6 files of at most 4 MiB at once from and to
  WebDAV (fewer when the other side is Google Drive, an SFTP or OneDrive destination, or a Dropbox or
  pCloud source; see
  [How long a run takes](../using.md#how-long-a-run-takes)); on Koofr, 6 at once ran
  steadily (no failed batch attempt in the first 55 timed, one platform retry, 2026-11-24). A whole file is read with one `GET`, whose `Content-Length` and
  `Last-Modified` are checked against the scan instead of a `PROPFIND` first; an answer without
  them (or a compressed one) makes the step go back to `PROPFIND` then `GET` for its later
  files. Not when the job keeps previous versions on an S3-compatible, Google Drive or OneDrive
  destination.
- **Moving a file into place.** Each file is uploaded to a temporary name, moved to its path
  with `MOVE`, and checked with a `PROPFIND` after it (the size check). Before the `MOVE` the app
  asks for the target with `PROPFIND`, except for a file the job has not copied before on a
  server that refuses `Overwrite: F` (below): that file's `MOVE` goes first, with `Overwrite: F`.
  If the server refuses it, the app asks for the target, fails the file when a folder is there,
  and otherwise moves it with `Overwrite: T`.
- **Measured on Koofr** (2026-12-19, 2,000 new small files from Cloudflare R2, encrypted): Koofr
  refuses such a move; about 189 files a minute, one `PROPFIND` a new file, no retry, no
  temporary name left. Changed files were each asked for first, and a folder in the way of a new
  file failed that file and was left intact.
- **Checking that the server refuses `Overwrite: F`.** Once per run that has a file to copy,
  before that file (and again when a long run goes on in a new Workflow instance), the app writes two small files and
  an empty folder with temporary names (`.ecs-tmp-…`) into the job's destination folder, tries
  `MOVE` with `Overwrite: F` from the first file onto the second and onto the folder, checks all
  three with `PROPFIND`, and deletes them. Only HTTP 412 to both moves, with all three left as
  they were, counts as a refusal; any other answer means every file is asked for first.
- **One check for the whole job folder.** The check is made in the job's destination folder
  only, and the app relies on the server answering the same way in every folder below it.
- **A run cut off during that check** can leave up to two small `.ecs-tmp-…` files and one empty
  `.ecs-tmp-…` folder in the destination folder. They are safe to delete while no run of the job
  is active; the next check uses new names.
- **Downloads** use `Range` requests; servers that ignore `Range` still work (the app skips to
  the requested bytes), only less efficiently.
- **Change detection** uses size and modification time: WebDAV ETags are not trusted as strong
  validators. An interrupted upload restarts from the beginning of the file.
- **Errors**: throttling (429, 503), locked files (423, e.g. while another Nextcloud client
  writes) and server errors are retried with backoff, honouring `Retry-After`; a `207
  Multi-Status` answer to a delete, move, folder creation or upload means part of it failed and
  is reported as an error. Uploads are retried by the engine, not by the request. Apart from the
  trailing-`/` case above, redirects are never followed: if "Test"
  reports a redirect, check the URL (https, exact path). A server whose `PROPFIND` answer does
  not describe the path that was asked for fails with `webdav PROPFIND did not describe the
  requested path` (or `… requested folder`).

## Error messages

A file never fails with the server's own error text; each answer below has its message (the
full texts are in the Limits guide's table
[Names and files the app cannot copy](../limits.md#names-and-files-the-app-cannot-copy)):

| Server answer | Message on the file |
| --- | --- |
| None: the file is over 96 MiB as it would be stored, so the app sends nothing (Cloudflare's limit of 100 MiB per request) | A `not copied` message that names the app's 96 MiB limit for WebDAV and Cloudflare's 100 MiB limit per request, and the other destination types to use (full text in the Limits guide's table) |
| 413 Request Entity Too Large (a server's or a proxy's request limit lower than 96 MiB) | `not copied: the destination server refused the file as too large (HTTP 413 or the storage's size limit) — a WebDAV file is sent in one request …` |
| 404 for a folder or a file this run had just created, through every retry | `not copied this time: the destination kept answering that a folder or a file this run had just created there is not found (HTTP 404, PutNotVisibleYet) …` (or `MoveNotVisibleYet`) |
| 404 for the upload or the rename into place otherwise (the folder is gone) | `not copied this time: the destination no longer has the folder or the upload this file was going to (HTTP 404, PutNotFound) …` (or `MoveNotFound`) |
| 423 Locked on every try (another app, user or sync client holds the file) | `not copied this time: the storage kept answering that the file is locked (HTTP 423) … the next run tries again` |
| 507 Insufficient Storage | `not copied: the destination is full or over its quota (HTTP 507 or the provider's quota error) …` |
| 401 (the username or password was rejected) | `authentication failed on destination — reconnect the remote` (`… on source` when reading); enter the password again in the remote |
| 403 (the account may not access that file or folder) | `not copied: the destination refused access to this file or folder …` (`the source …` when reading) |
| 409 under a file (a file where a folder must go) | `not copied: at the destination a file and a folder would need the same name …` |
| any other 409 (usually a missing parent folder) | `not copied: the destination answered that the file conflicts with what is there (HTTP 409) …` |
| 429, 5xx or a timeout on every try | `not copied this time: every try met a temporary error (CODE) …` |
| anything else | `not copied: the destination answered with an error the app has no advice for (HTTP 400, BadRequest) …` (`the source …` when reading): the status and, when the server sent one, its exception name, never its text |

## Browsing and verifying

Browse, downloads and verify use only `PROPFIND` and `GET` (with `Range`); they never write,
move or delete, so an account that may only read the folder is enough for them (jobs need
write access). WebDAV has no paging and no trusted validator, so:

- each "Load more" in Browse lists the whole folder again and decrypts its names again (one
  `PROPFIND` per page of 200 entries);
- a file replaced between the download link and the download is not refused up front: an
  encrypted file then fails while it streams (its length or a chunk's check), and a plain file
  replaced by another of the same size is sent as it is now.

**A full verify downloads every file** of the backup; your provider may count it against a
download or traffic allowance.
