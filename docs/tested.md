# What has been tested

Part of the StorageRelay documentation: back to the [README](../README.md).

- [Status by storage type](#status-by-storage-type)
- [Run on real accounts](#run-on-real-accounts)
- [Not tested on a real account yet](#not-tested-on-a-real-account-yet)

StorageRelay is in **beta**. The automated tests run against the project's own test servers
and in-memory imitations of the providers' APIs.

Few real accounts have been used so far, so expect rough edges, run **Verify** after a backup,
and keep another copy of anything you cannot lose.

## Status by storage type

| Storage type | Status | Run on a real account |
| --- | --- | --- |
| S3-compatible | Beta | Cloudflare R2, as a source and as the destination of backups from Google Drive (574 files, 466 MB, a 289 MB file in parts) and Koofr (16,332 files in one folder, 6.2 GB); DigitalOcean Spaces, as the source of test copies to Dropbox (up to 2,000 files and one 5 GiB file). No other S3 service. |
| WebDAV | Beta | Koofr, as a destination and as a source. No other WebDAV server. |
| SFTP | Beta | A hosted SFTP service and one OpenSSH server, each as a source and as a destination (files up to 2 GiB, in parts and in one write). |
| Google Drive | Beta | As a source (574 files to Cloudflare R2) and as a destination (6 small files from Dropbox), connected and reconnected with an app in Testing (below). |
| OneDrive | Beta | As a source: backups to Koofr (below), the first cancelled early, later ones timed for speed; one complete backup of a folder of 135 files to Dropbox, and a backup of a folder of 135 files (3.9 GiB) to pCloud. As a destination: 5 files in a plain job and 5 in an encrypted one, the largest 12 MiB (below). |
| Dropbox | Beta | One personal account, as a destination (from Koofr, DigitalOcean Spaces and OneDrive; files up to 5 GiB; previous versions, mirror deletions, verify) and as a source (below). |
| pCloud | Beta | One account in the US region, as a destination (from SFTP, Cloudflare R2 and OneDrive; files up to 5 GiB; previous versions, mirror deletions, verify) and as a source (below). |

## Run on real accounts

By the maintainer, on a deployed Worker:

- **2026-11-18 and 2026-11-19:** a backup from a Cloudflare R2 bucket to Koofr over WebDAV,
  with encrypted names, about 6,100 files.
  - A full verify passed.
  - The job ran again on a development build that fixed what the first run found.
- **2026-11-21:** Koofr to SFTP on a hosted test server (not confirmed to be OpenSSH).
  - Connecting, the host key and the login.
  - Encrypted names; a quick and a full verify; a downloaded file decrypts.
  - Unchanged files are skipped on the next run.
  - Replacing a file on a server without atomic rename.
  - A file larger than the job's part size was refused by that server: the app says so, and the
    remote's option **This server takes whole files only** is the way round it
    ([SFTP](providers/sftp.md)).
- **2026-11-21, partial:** a first backup from OneDrive to Koofr over WebDAV, with encrypted
  names.
  - The scan listed about 146,900 files (130.7 GB) and took about 5.5 hours.
  - The next phase (checking the destination) took more than 2 hours.
  - The maintainer cancelled the run after 218 files were copied.
  - It found:
    - names over Koofr's 255-byte limit once encrypted (about 215 files);
    - 31 files that Koofr answered HTTP 404 for although nothing had been removed (the app
      retries such a 404, not yet confirmed on Koofr: see [WebDAV](providers/webdav.md));
    - one 190 MiB file refused with HTTP 413 (Cloudflare's limit of 100 MiB per request, not
      Koofr's: see [Limits](limits.md#limits));
    - one OneNote item.
  - No complete OneDrive run and no verify of one yet.
- **2026-11-23 and 2026-11-24:** the same OneDrive to Koofr job again, on development builds
  that time each step, before and after small files were copied several at once.
  - Before: about 22 files a minute (2 at once, about 5.3 s a file), the plan phase about
    14 minutes.
  - After: about 82 files a minute (6 small files at once, two OneDrive requests a file, about
    4.1 s a file).
  - After, too: the plan phase about 2 minutes (ten plan pages a step; the job already had
    copied files, so the plan asked the destination nothing), the scan about 1½ hours.
  - OneDrive sent no "slow down" (HTTP 429) answer, at 4 files at once over about 24,000 files
    nor at 6 at once.
  - Koofr answered no `MOVE` with HTTP 404 in the first 952 files timed.
  - The runs were restarted for each new build (a running run keeps its version), so no
    complete OneDrive run and no verify of one yet.
- **2026-11-26 and 2026-11-27:** [email notifications](notifications.md#email-notifications) on
  a deployed Worker.
  - A Google Drive remote connected with an app in Testing (no files copied) showed its access
    ending 7 days after the first sign-in, and a reconnect started a new 7 days.
  - Email, on an account whose domain is onboarded under Email Sending:
    - the test email, to a confirmed destination address and to another address;
    - a From address Cloudflare refused, with its hint;
    - the emails for a failed run and for a run that finished with a failed file, with their
      links (which asked for the Access sign-in);
    - a second failure of the same job held back, and the next one after a success emailed;
    - a job name with accents, an emoji and double quotes;
    - "finished" only for a run that ended after the box was ticked;
    - nothing emailed for a failure while email was off.
- **2026-11-28 to 2026-12-01:** [Dropbox](limits.md#dropbox) on one personal account.
  - The setup steps, Connect and Reconnect, an App-folder app, and the token refresh after 12.5
    and about 21 hours.
  - As a destination:
    - Koofr to Dropbox encrypted with encrypted names (96 files, 292 MB, a 289 MB file in
      3 parts), with previous versions and mirror deletions, a quick and a full verify, and a
      Browse download that decrypts;
    - 2,000 small files from DigitalOcean Spaces in 31 minutes (about 64 a minute, no "slow
      down" answer);
    - a 5 GiB encrypted file from DigitalOcean Spaces in 54 parts in about 4 minutes, after a
      cancelled run (the partly sent file started again), with a full verify;
    - a real folder of 135 files, 4.2 GB, from OneDrive in about 23 minutes, 9 of its files
      128 MB to 978 MB in parts, and the next run found all of them unchanged;
    - names: `:`, `<`, `*`, `?` and an emoji accepted, `desktop.ini` and a name ending in a
      space refused, `A.txt` beside `a.txt` failed as a case clash.
  - As a source: Dropbox to Koofr, plain (a Paper document listed as not copied) and as a
    restore of the encrypted backup with its real names.
  - The app disconnected in the Dropbox account: the next run failed "destination refused
    access — reconnect the remote", with the banner and the "Reconnect needed" and failed-run
    emails, and a Reconnect fixed it.
  - Details: [docs/providers/dropbox.md](providers/dropbox.md#what-was-run-on-a-real-account).
  - These runs also found that Cloudflare's cache changed some requests to storage: the app
    bypasses that cache for every request that reads from storage
    ([CHANGELOG.md](../CHANGELOG.md)).
- **2026-12-02:** a backup from Google Drive to Cloudflare R2 (S3-compatible), encrypted with
  encrypted names, the Google Drive app in Testing.
  - 574 files, 466 MB, all copied and none failed, in 10 minutes.
  - One file of 289 MB went in 3 parts: the first upload over 96 MiB to S3-compatible storage
    from a deployed Worker.
  - 35 empty folders were not recreated: the app copies files only
    ([Names and files the app cannot copy](limits.md#names-and-files-the-app-cannot-copy)).
  - A full verify passed the same day: 574 of 574 objects checked, 0 problems, 467 MB
    authenticated, in 3 minutes.
- **2026-12-02:** Dropbox to Google Drive, plain, a backup of a folder of test names.
  - 6 files copied: names with `:`, `<`, `*`, `?` and an emoji, all accepted by Google Drive;
    the files open in Drive.
  - The Dropbox Paper document listed as not copied (no downloadable file).
  - The next run found the 6 files unchanged.
- **2026-12-03:** runs on a test Worker that measured the D1 rows written
  ([D1 rows written](cost.md#d1-rows-written)).
  - 2,000 small files, DigitalOcean Spaces to Dropbox, plain, run again unchanged.
  - Cloudflare R2 to Koofr, encrypted with encrypted names: about 35,000 files in about 5,000
    folders.
  - Koofr to Cloudflare R2, encrypted with encrypted names: 16,332 files in one folder, 6.2 GB,
    all copied and none failed; the next run found them all unchanged.
  - Mirror deletions to Dropbox with encrypted names, from DigitalOcean Spaces (20 files): a
    file removed at the source was deleted; 15 removed at once were deleted only after the
    large deletion was approved.
- **2026-12-04:** long encrypted names, stored as nested folders
  ([Long encrypted names](limits.md#long-encrypted-names)), on a test Worker, encrypted with
  encrypted names.
  - A test folder of 33 files, 12 of them with a name too long to store whole: names of 238,
    239 and 255 bytes, an 85-character CJK name, a folder of 180 bytes, and a 255-byte name
    three folders deep.
  - Cloudflare R2 to Koofr, a job of 34,358 files: the 33 files copied, 34,324 files unchanged,
    none copied again.
  - Koofr to Dropbox: the 33 files copied; the next run found them unchanged; a quick verify
    checked 133 objects with no problem; Browse showed every long name decrypted.
  - OneDrive to Koofr, a backup of 146,915 files: 257 files copied, 216 of them with a long
    name; none failed for its name's length.
- **2026-12-06:** long encrypted names on Dropbox, the Koofr to Dropbox job above with mirror
  deletions on and previous versions off.
  - Restore in the app, to a new folder on Koofr: a file with a long name, and the folder of
    180 bytes with its 4 files (one with a long name). All 5 files arrived under their names,
    none failed.
  - Mirror deletions: a file with a long name and a normal file, removed at the source, were
    deleted at Dropbox; Browse showed every other long name; the next run found nothing to do.
  - The file with a long name, put back at the source, was copied again into the same place:
    one copy only.
- **2026-12-07:** large files over SFTP on a test Worker, encrypted.
  - A rented Linux VM (OpenSSH 9.2), reached by its IPv6 address, as source and destination:
    a 300 MiB and a 2 GiB file in parts of 256 MiB. A run cancelled during a part left no
    temporary file; the next run sent the file again.
  - On that server: a quick and a full verify, a previous version kept, and a restore with the
    offline tool whose files matched the originals by SHA-256.
  - With **This server takes whole files only** on: a file of exactly 2 GiB as stored, the
    limit, copied in one write in about 8 minutes (78,962 ms of CPU; 2 s from its last byte to
    the file in place). One byte more was refused before it was read.
  - A hosted SFTP service (one that refuses writes in parts and has no atomic rename):
    a 300 MiB file refused with the option off, and copied in one write with it on, in about a
    minute.
  - There too: a quick and a full verify; a replace that kept 1 version; a restore in the app
    whose file matched the source by SHA-256.
  - On both servers, a cancel during a write in one go: the write ended, the file was put in
    place and counted as copied, the previous copy was kept as a version, no temporary file
    was left.
- **2026-12-08:** an [access-end reminder](notifications.md#email-notifications) on a test
  Worker.
  - One Google Drive remote whose app is in Testing (its access ends 7 days after each Connect
    or Reconnect): the reminder due 24 hours before the end arrived, "Google Drive access for …
    ends in 23 h".
- **2026-12-10 to 2026-12-18:** pCloud on a test Worker, one account in the US region,
  mostly through an app with **Private** folder access.
  - Sign-in: a wrong Client secret; a second remote of the same app and account, which ended
    the first remote's access; the app deleted under pCloud's Linked Apps, then reconnected.
  - As a destination, from SFTP and Cloudflare R2: encrypted and plain, encrypted names,
    previous versions, mirror deletions, paths of 4,000 bytes, files of 300 MiB and 1 GiB in
    parts, a cancelled run.
  - 2,000 small files from R2 to pCloud at about 150 a minute, and from pCloud to R2 at about
    90; a quick and a full verify; Browse downloads; a decrypting job to R2.
  - Two jobs every hour for three days, with no pCloud login email.
  - Real data: a OneDrive folder of 135 files (3.9 GiB) to pCloud, encrypted with encrypted
    names, at about 2.9 MiB/s; a pCloud folder of 18 files to R2 through an app with
    **All folders** access, plain and encrypted.
  - A 5 GiB encrypted file from R2 at about 18.7 MiB/s (a run cancelled midway left nothing
    behind); a full verify of it, and a restore that matched the original.
  - Two apps on one account, **Private** and **All folders**: connecting the second ended
    neither sign-in; the first reached only its own folder, the second the whole account.
- **2026-12-18:** SFTP host keys and key exchange on a test Worker.
  - An OpenSSH 10.0 server with three host keys, one on each port: RSA of 3072 bits, ECDSA
    P-384 and ECDSA P-521. **Fetch host key** showed each key's type and the same fingerprint
    the server prints for it.
  - On that server, a remote pinned to the RSA key signed in with a private key, passed
    **Test** and received a small backup whose file matched the source.
  - A hosted SFTP service: with the app's lists it agrees on the ECDH P-521 key exchange and an
    RSA host key. A remote pinned to its Ed25519 key connected and matched on **Fetch again**;
    **Use the server's strongest key** then showed its 4096-bit RSA key with the warning.
- **2026-12-18:** small files read at once, on a test Worker, plain, 2,000 small files a run.
  - SFTP to Cloudflare R2, from the rented OpenSSH server above: about 69 files a minute
    reading 4 at once (three runs), about 91 reading 6 (one run, the number the app uses); no
    retry and no lost connection.
  - Cloudflare R2 to that server: about 73 files a minute, writing 4 at once.
  - Google Drive to Cloudflare R2, reading 3 at once: about 68 and about 74 files a minute in
    two runs.
- **2026-12-19:** WebDAV and Dropbox on a test Worker, 2,000 small files from Cloudflare R2 a
  run.
  - Koofr, encrypted: the run's check found that Koofr refuses a move with `Overwrite: F` onto a
    file or a folder. About 189 files a minute, one `PROPFIND` a new file, no retry, no
    temporary name left.
  - The same files on a build without these changes: about 53 a minute, while Koofr answered
    some uploads with HTTP 524 and some deletions with 423, so the two are no fair comparison.
  - On Koofr: 20 files changed at the source were each asked for first, then moved; a quick
    verify was clean. A folder in the way of a new file: that file failed, the folder and its
    file intact.
  - A new plain job onto the Koofr folder holding those 2,000 small files: nothing copied, planned with
    44 requests in 14 s.
  - Dropbox, plain: about 75 files a minute (about 58 on a build without these changes), 20
    looks that found nothing (one per new folder; 1,980 on that build), no "slow down" answer.
  - At Dropbox: 20 files changed at the source were each looked at first and replaced; a full
    verify of the folder was clean; a run with nothing changed copied nothing.
  - Made by hand at Dropbox: other bytes at a new file's path were replaced by the source's; the
    same bytes were left as they were; a name differing only in case failed that file, the
    existing file unchanged; a folder at the name failed it, the folder intact.
- **2026-12-21:** names that differ only in a dot at their end, on a test Worker: Cloudflare R2
  to Koofr, plain names.
  - `report.txt` was copied, and `report.txt.` failed with its message
    ([Names and files the app cannot copy](limits.md#names-and-files-the-app-cannot-copy)).
- **2026-12-22:** OneDrive as a destination, on a test Worker: Cloudflare R2 to one personal
  account, a plain job and an encrypted job with encrypted names.
  - 5 files each, the largest 12 MiB. A full verify found no problem.
  - One file changed at the source was replaced, the other 4 were not copied again, and a second
    full verify found no problem.
- **2026-12-23 to 2026-12-28:** Cloudflare Access without `ACCESS_TEAM_DOMAIN` and
  `ACCESS_AUD`, on a test Worker on `workers.dev`.
  - With the scope **All traffic**: signing in opened the app, reading and changing requests
    worked, and signing out asked for a new sign-in.
  - With Access off or on **Previews only**: every request was refused ("Setup required"), also
    with made-up sign-in headers and with an old sign-in cookie.
  - Requests without a sign-in, or with a made-up one, were sent to the Access sign-in.
  - Another address that the policy allows saw "Not allowed", and the audit log got one row.
    With `ALLOWED_EMAILS` empty the app stayed closed.
  - With a **Bypass** policy for everyone, every request was refused.
  - `DEV_BYPASS_ACCESS=true` on the deployed Worker had no effect.
- **2026-12-28:** updating a copy made with the Deploy to Cloudflare button from v0.1.0 to
  v0.1.1, and going back, on `workers.dev`.
  - The update needed the one-time step and one conflict answered. It built, and the app opened
    with `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` and `ALLOWED_EMAILS` kept, and the same key.
  - With only `ACCESS_AUD` deleted: "Setup required". With both Access variables deleted: the app
    opened with the normal sign-in.
  - Back on v0.1.0 without the two Access variables: "Setup required". With them added again, it
    opened.
- **2026-12-28:** the Deploy to Cloudflare button with v0.1.1, on `workers.dev`, in an account
  that already used Cloudflare Zero Trust. The page asked for `ALLOWED_EMAILS`. With
  **Protect with Cloudflare Access** turned on and the scope **All traffic**, the app opened
  after the sign-in.

Everything else has run only against the project's own test servers and imitations.

## Not tested on a real account yet

- Google Drive and OneDrive:
  - A large upload to Google Drive.
  - A Google Drive app **In production**.
  - On OneDrive as a destination: a file larger than 12 MiB, previous versions, mirror
    deletions, a work or school account.
  - A second account connected with the app of another remote.
  - A new client secret saved for several remotes at once.
  - **Try again** after a failed sign-in.
- Dropbox:
  - A second account (**Enable additional users**, the app of another remote, a reconnect
    with another account).
  - A team account.
  - **Try again**.
  - A path near its 3,936-byte limit.
  - A file renamed only in case at the source.
  - A lost answer at the end of an upload.
  - The speed of reading many small files from Dropbox.
- pCloud:
  - The EU region.
  - A second account.
  - The Reconnect panel's warning when another remote uses the same app with another account.
  - A file larger than 5 GiB.
  - An upload that takes longer than a day: pCloud keeps an unfinished upload for 10 days
    after it was last used (its support, 2026-12-08), and the app copies the file again from
    its start after that.
  - Measured instead: an unfinished upload written to every hour for 14 hours, and the largest
    finished upload, the 5 GiB file's, in about 4.5 minutes.
- SFTP: a host key that changed, a refused login and links at the source, on a real server; a
  password login on an OpenSSH server.
- Long encrypted names on SFTP, OneDrive (as a destination) and Google Drive: covered by the
  automated tests only.
- Long encrypted names: a restore with the offline tool, previous versions, and a verify and a
  restore from Koofr.
- Amazon S3, Backblaze B2 and the other S3-compatible presets (DigitalOcean Spaces only as a
  source), and an S3-compatible destination other than Cloudflare R2.
- Mirror deletions on real providers other than Dropbox and pCloud; previous versions on real
  providers other than Dropbox, SFTP and pCloud.
- Restoring a backup of your own data with the offline tool and the key you saved.
- The Deploy to Cloudflare button from a fresh account.
- Updating a manual install, and going back.
- An update that has a new database migration.
- Setting `ALLOWED_EMAILS` as a secret while a Text variable of that name exists.
- Cloudflare Access without the two variables:
  - a custom domain or a route, and an Access application for a hostname or a path;
  - the account's **Protect all Workers** setting;
  - a service token, WARP, and a Bypass rule for OPTIONS requests;
  - another Worker calling this one through a service binding;
  - a sign-in made for another Access application or another organisation;
  - an allowed address with capital letters or a plus sign.
- Scale limits: how many files and how large a backup the app handles.
- The other access-end reminders (6 hours before, when access has ended, and the daily ones),
  the skipped-run emails and a scheduled run not started on an expired remote.
  - "Reconnect needed" and its email have run on Dropbox and pCloud only.
- Email with Email Routing alone (a domain not onboarded under Email Sending).

If you try one of these, an [issue](https://github.com/idhamsy/StorageRelay/issues) saying
what you saw helps, whether it worked or not.
