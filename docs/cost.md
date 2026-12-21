# Cost

Part of the StorageRelay documentation: back to the [README](../README.md).

- [D1 rows written](#d1-rows-written)

For personal use, Cloudflare usually costs only the flat **5 USD a month** of
Workers Paid; the larger costs are your storage providers'. Two things usually
take it above 5 USD: moving more than about 2.9 TB a month through SFTP
(measured locally; perhaps 1.4 TB when deployed, see below), or several TB
through S3 or WebDAV (CPU time), and checking very many files often (D1 rows
written: a daily backup of more than about 1 million files in about 100,000
folders, all jobs together, an estimate; see
[D1 rows written](#d1-rows-written) below). What Cloudflare bills, what the
5 USD includes and what this app uses
([Cloudflare's prices](https://developers.cloudflare.com/workers/platform/pricing/),
read 2026-12-02; check them, they change):

| Billed by Cloudflare | Included each month | Beyond that | This app's use |
| --- | --- | --- | --- |
| Requests (Workers and Workflows) | 10 million | 0.30 USD per million | Page views, API calls, the 5-minute schedule check, and one per run (a long run adds one each time it continues in a fresh instance, at the latest every 9,000 steps); steps are billed in their own row; requests to your storage are not billed |
| CPU time | 30 million ms | 0.02 USD per million ms | A few ms per MiB for S3 and WebDAV (an estimate); about 11 ms per MiB on each SFTP side (measured locally) |
| Workflow steps | 500,000 | 0.80 USD per 100,000 | One step copies up to 50 small files or 1 GiB; a large file takes one step per part (256 MiB by default, 96 MiB on S3-type storage, Dropbox and pCloud) plus 3 (picking the file, beginning and finishing its upload) |
| Workflow storage | 1 GB-month | 0.20 USD per GB-month | Step results only, never file data |
| D1 rows written | 50 million | 1 USD per million | About 1 per unchanged file and about 5 to 6 per folder listed, each run; about 18 per file copied; a few more per run (measured, see [below](#d1-rows-written)) |
| D1 rows read | 25 billion | 0.001 USD per million | Far below the allowance |
| D1 storage | 5 GB | 0.75 USD per GB-month | The file index (one row per backed-up file) and the recent runs' file lists, which never list unchanged files (see "History is kept for a while" in [Limits](limits.md#limits)) |
| Cron trigger (every 5 minutes) | — | — | Counted as requests in Cloudflare's own worked example: about 8,900 a month, far inside the allowance |

Rough examples (estimates, not measurements):

| Run | Workflow steps | CPU time | Cloudflare per month |
| --- | --- | --- | --- |
| 176 files, 1.3 GB | about 10–20 | seconds | 5 USD |
| First backup of 100 GB (10,000 files of 10 MB) | about 250 | well under 1 million ms | 5 USD |
| The same backup every day, few files changed | about 25 a day | small | 5 USD (about 0.5 million D1 rows written a month in about 1,000 folders, [below](#d1-rows-written)) |
| 1 TB of 1 GB files over SFTP | about 7,000 | about 10.5 million ms | 5 USD |
| 10 TB over SFTP in one month | about 70,000 | about 105 million ms | about 6.50 USD |

For CPU time, what counts is the data **moved** in a month (copied, verified in
full, downloaded), not the data stored: an unchanged file costs no CPU time to
speak of, only the D1 rows below. The CPU allowance covers roughly 2.9 TB a
month through an SFTP side by a local measurement (a deployed run used up to
about twice that CPU, so perhaps 1.4 TB), and several TB through S3 or WebDAV;
beyond it, each further TB costs about 0.21 USD over SFTP and less over S3 or
WebDAV. TB and GB here are decimal (1 TB is 10¹² bytes, 1 GB is 10⁹ bytes);
MiB is binary (2²⁰ bytes). Your account's **Billing** page, and the Worker's **Metrics**
tab, show your real usage.

Also part of the cost:

- CPU time beyond the allowance. Encryption uses the platform's native AES and
  runs at hundreds of MB per second, so even a 100 GB run costs cents.
- Your storage providers' own prices, including their egress (download) fees
  when the app reads from them. Previous versions take storage like any other
  file (and on Wasabi each is billed for its minimum storage period); on S3
  each kept version is one server-side copy request (one per GiB over
  5 GiB), with no download.
- SFTP adds CPU time for SSH encryption, about 10–12 ms per MiB on each SFTP
  side (a local measurement). On a deployed Worker (2026-12-07), a file copied
  whole with SFTP as both source and destination, encrypted, used about 39 to 55
  ms per MiB in all, both SSH sides and the encryption: more than the local
  figures add up to, so the SFTP figures above, worked out from them, can be up
  to about twice as high in practice.
- Verify and Browse read from the destination. A quick verify costs one
  metadata request and one small read per stored copy; **a full verify
  downloads every byte** of the backup, which your provider bills as downloads
  (egress), plus the Worker's CPU time to check it. A download from Browse is
  billed as a download of that file.
- [Email notifications](notifications.md#email-notifications): free to your own confirmed
  address (Email Routing); to any address through Email Sending, 3,000 emails
  a month are included in Workers Paid, then 0.35 USD per 1,000. The schedule
  check adds a few D1 statements every 5 minutes (2 while email is off), far
  inside the allowances.
- Workers Logs, only while it is turned on for the Worker (the app's logs are
  written there only then; this repository's `wrangler.jsonc` does not set
  it). Its pricing moved to Cloudflare Observability on 2026-12-01, as
  [Cloudflare's announcement](https://blog.cloudflare.com/one-observability-platform/)
  says: 50 GB of ingestion and 10 GB-month of storage included each billing
  cycle, then 0.25 USD per GB ingested and 0.10 USD per GB-month stored (read
  2026-12-02; the Workers pricing page still showed the earlier per-event
  table that day).

## D1 rows written

D1 rows written grow with the number of files and folders each run checks,
not with their size, and every run checks every file of its job, changed or
not. D1 counts a row and each of its index entries as rows written.

Measured on a test Worker on 2026-12-03, with the Worker's own count of rows
written (on the 2,000-file job, within 1 % of Cloudflare's billing figures):

- **Each unchanged file:** about 1 row per run. A job of 2,000 unchanged files
  wrote 2,127 rows a run; 16,332 unchanged files in one folder wrote 16,345.
  A run counts its unchanged files and does not list them (see "History is
  kept for a while" in [Limits](limits.md#limits)).
- **Each folder listed:** about 5 to 6 rows per run, its clean-up at the end
  of the run included. A tree of many small
  folders pays a large share for its folders: a job of about 35,000 files in
  about 5,000 folders wrote about 64,000 rows a run, about half of it for
  folders.
- **Each file copied** (new or changed): about 18 rows. A first backup of
  100,000 files writes about 1.8 million, once (an estimate).
- **A restore with encrypted names to S3, R2, B2 or Google Drive:** about 20
  rows per file copied, since it also records a key for each file, so that one
  name its source holds twice (as one long name and as nested folders) is
  restored once (an estimate from the app's tests).
- **Each run:** a few rows of its own.
- **A file renamed only in capital letters** (`Report.txt` to `report.txt`) on
  a job that writes real file names to Dropbox, OneDrive, WebDAV or SFTP: that
  file costs several rows on every later run, not 1.
- **A name the source of a restore holds twice** (as one long name and as
  nested folders): the one not restored costs several rows on every run, until
  one of the two is removed.

Estimates for a backup run every day (31 runs a month), all files unchanged,
at 6 rows per folder:

- 10,000 files in about 1,000 folders: about (10,000 + 6,000) × 31 ≈ 0.5
  million rows a month;
- 100,000 files in about 10,000 folders: about (100,000 + 60,000) × 31 ≈ 5
  million rows a month. Both are far inside the 50 million included.

A daily backup stays inside the 50 million up to about 1.6 million rows a day
(50 million ÷ 31): for example about 1 million unchanged files in about
100,000 folders. Beyond it, each further million costs 1 USD. All jobs and all
runs count together, and a job run every hour writes 24 times as much as a
daily one. Your account's **Billing** page shows the real count.
