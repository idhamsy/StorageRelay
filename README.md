# StorageRelay

**Encrypted backup and migration between cloud storage providers, in your own Cloudflare account.**

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE) [![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/) ![Status: beta](https://img.shields.io/badge/Status-beta-orange)

> **Beta.** StorageRelay is in beta and needs more testing. Only a few storage
> combinations have been run on real accounts: see
> [What has been tested](docs/tested.md) before you rely on it, and keep
> another copy of anything you cannot lose.

An open-source, self-hosted web app that backs up or migrates files between cloud storage
providers, encrypted with a key that stays in your own Cloudflare account: the project never sees
it, and in an encrypting job your storage only sees encrypted files.

It runs entirely on your own Cloudflare account, with no server to operate.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/idhamsy/StorageRelay)

[![Watch the StorageRelay video](docs/images/video-still.jpg)](https://storagerelay.com/how-it-works)

**Status: version 0.1.1, beta.** Breaking changes are possible before 1.0
([CHANGELOG.md](CHANGELOG.md) says so when a release has one).

## Features

### Backup and migration

- **Jobs**: migrate once, or a backup on a schedule ([Using StorageRelay](docs/using.md)).
- **Live progress**: speed and time left, cancel, and **Retry failed** for the files that failed
  ([Progress, speed and time left](docs/using.md#progress-speed-and-time-left)).
- **Mirror deletions and previous versions**: per job, both off by default
  ([Mirror deletions and previous versions](docs/using.md#mirror-deletions-and-previous-versions)).
- **Settings export and import**: a JSON file of your remotes and jobs, without any secret; an
  import creates jobs only ([Settings export and import](docs/using.md#settings-export-and-import)).

### Seven storage types

- **S3-compatible, WebDAV and [SFTP](docs/limits.md#sftp)**: any server reachable from the
  internet, with presets for common providers ([Guides](#guides)).
- **[Google Drive and OneDrive](docs/limits.md#google-drive-and-onedrive),
  [Dropbox](docs/limits.md#dropbox) and [pCloud](docs/providers/pcloud.md)**: connected with
  your own OAuth app.

### Encryption

- **In the Worker**: file contents and (unless you turn it off) file names are encrypted before
  they reach the destination (AES-256-GCM, format in [docs/FORMAT.md](docs/FORMAT.md)).
- **Your own key**: `MASTER_KEY`, which you create once with `openssl rand -base64 32` and save
  before you deploy ([Your encryption key](docs/deploy.md#your-encryption-key)).
- **No lock-in**: you can always decrypt a backup without the app
  ([Recovering a backup without the app](docs/recovery.md)).

### Check and restore

- **Browse and restore**: open a backup in the app, download a file, or restore a folder or a
  file into a new folder ([Browse, restore and verify](docs/using.md#browse-restore-and-verify)).
- **Verify**: a quick verify reads a little of every stored copy; a full verify downloads every
  byte of the backup ([Verify](docs/using.md#verify)).

### Automation and notifications

- **Schedules**: a backup job runs on its own schedule, checked every 5 minutes.
- **Email notifications** (optional): failed runs, a Google Drive or OneDrive remote whose access
  ends, skipped scheduled runs ([Email notifications](docs/notifications.md)).

## How your data is protected

- **The key stays yours**: it is a secret of your own Worker. The project and its maintainer never
  see it, and the app sends nothing to them.
- **The storage sees encrypted data**: contents and (unless you turn it off) names. It still sees
  file sizes, the shape of the folder tree and the number of files.
- **You trust your Cloudflare account and Cloudflare**: the Worker handles your files in plain
  form while it runs.
- **Only one address gets in**: the app fails closed until Cloudflare Access is on and
  `ALLOWED_EMAILS` is set ([Protect it with Cloudflare Access](docs/deploy.md#protect-it-with-cloudflare-access)).

What the app protects and what it does not: [docs/SECURITY.md](docs/SECURITY.md).

## Limits

- **One user**: one address, the one in `ALLOWED_EMAILS`; no accounts and no roles
  ([One user](docs/deploy.md#one-user)).
- **Files only**: empty folders are never recreated, by a backup or by a restore.
- **96 MiB per request**: each upload or part to S3-compatible storage, Dropbox and pCloud is
  at most 96 MiB; a WebDAV file can be at most 96 MiB.
- **Many small files take time, whatever your bandwidth**: OneDrive to Koofr copied about 82 files
  a minute, S3 to Dropbox about 64.
- **Google Drive in "Testing"**: Google expires access 7 days after each Connect or Reconnect
  ([Google Drive](docs/providers/gdrive.md)).
- **Items with no downloadable file** (a Google Form, Site or Map, a OneNote notebook, a Dropbox
  Paper document) are not copied.
- **Names a storage refuses**: the file is not copied, and its message says what to do
  ([Names and files the app cannot copy](docs/limits.md#names-and-files-the-app-cannot-copy)).

All the limits: [Limits](docs/limits.md).

## What has been tested

✅ run on a real account · ⚠️ only partly · ❌ not yet

| Storage type | As a source | As a destination | Run on |
| --- | --- | --- | --- |
| S3-compatible | ✅ | ✅ | Cloudflare R2; DigitalOcean Spaces as a source |
| WebDAV | ✅ | ✅ | Koofr only |
| SFTP | ✅ | ✅ | A hosted SFTP service and one OpenSSH server |
| Google Drive | ✅ | ✅ | One backup to Cloudflare R2; small files as a destination |
| OneDrive | ✅ | ✅ | Backups to Koofr, Dropbox and pCloud; files up to 12 MiB as a destination |
| Dropbox | ✅ | ✅ | One personal account |
| pCloud | ✅ | ✅ | One account, US region |

Each run, and what is not tested yet: [What has been tested](docs/tested.md).

## Cost

- For personal use, Cloudflare usually costs only the flat **5 USD a month** of Workers Paid; the
  larger costs are your storage providers'.
- Two things usually take it above 5 USD: moving more than about 2.9 TB a month through SFTP
  (measured locally; perhaps 1.4 TB when deployed), or several TB through S3 or WebDAV, and a
  daily backup of more than about 1 million files (fewer with many folders; an estimate).

What Cloudflare bills, and rough examples: [Cost](docs/cost.md).

## Quick start

You need a Cloudflare account on the **Workers Paid** plan and Cloudflare **Zero Trust** (the free
tier is enough): see the [Requirements](docs/deploy.md#requirements).

1. **Deploy**: create and save your `MASTER_KEY`, then use the button above or
   [deploy manually](docs/deploy.md#deploy).
2. **Protect it**: turn on Cloudflare Access with the scope **All traffic** and set the one
   address in `ALLOWED_EMAILS`. With the button, you do both on the Deploy page. Until both are
   in place the app shows "Setup required" ([steps](docs/deploy.md#protect-it-with-cloudflare-access)).
3. **Connect two storages**: add a remote for each; [docs/providers.md](docs/providers.md) says
   what to enter.
4. **Create a job**: run it, then run **Verify** ([Using StorageRelay](docs/using.md)).
5. **Email** (optional): be told when a run fails ([Set it up](docs/notifications.md#set-it-up)).

## Guides

| Guide | What is inside |
| --- | --- |
| [Deploy and protect with Cloudflare Access](docs/deploy.md) | Requirements, your encryption key, deploying and updating, Cloudflare Access, one user |
| [Using StorageRelay](docs/using.md) | Progress, how long a run takes, Retry failed, mirror deletions, previous versions, browse, restore, verify, settings export and import |
| [Email notifications](docs/notifications.md) | What is emailed, what the app shows without email, setting it up, the limits on emails |
| [Limits](docs/limits.md) | Every limit, the messages for files the app cannot copy, Encode special names, SFTP, Google Drive and OneDrive, Dropbox |
| [Cost](docs/cost.md) | What Cloudflare bills, what this app uses, rough examples, D1 rows written |
| [Recovering a backup without the app](docs/recovery.md) | The offline CLI: build it, check the key, restore, previous versions |
| [What has been tested](docs/tested.md) | Each storage type's status, the runs on real accounts, what is not tested yet |
| [Development](docs/development.md) | Local preview, the commands and checks, install scripts, how `ssh2` runs in a Worker |
| [docs/providers.md](docs/providers.md) | What to enter for each preset: [Amazon S3](docs/providers.md#aws), [Cloudflare R2](docs/providers.md#r2), [Backblaze B2](docs/providers.md#b2), [Wasabi](docs/providers.md#wasabi), [DigitalOcean Spaces](docs/providers.md#digitalocean), [Hetzner Object Storage](docs/providers.md#hetzner_s3), [IDrive e2](docs/providers.md#idrive_e2), [OVHcloud](docs/providers.md#ovh), [MinIO](docs/providers.md#minio), [Nextcloud](docs/providers.md#nextcloud), [ownCloud](docs/providers.md#owncloud), [Hetzner Storage Box](docs/providers.md#hetzner), [Koofr](docs/providers.md#koofr), [Fastmail Files](docs/providers.md#fastmail), [InfiniCLOUD](docs/providers.md#infinicloud), [Yandex Disk](docs/providers.md#yandex), [SFTP](docs/providers.md#sftp), [Hetzner Storage Box over SFTP](docs/providers.md#hetzner_box), [rsync.net](docs/providers.md#rsync_net), [Google Drive](docs/providers.md#gdrive), [OneDrive](docs/providers.md#onedrive), [Dropbox](docs/providers.md#dropbox); why [pCloud](docs/providers.md#pcloud) has no WebDAV preset; providers left out: [Not offered as a preset](docs/providers.md#not-offered) |
| [S3](docs/providers/s3.md), [WebDAV](docs/providers/webdav.md), [SFTP](docs/providers/sftp.md), [Google Drive](docs/providers/gdrive.md), [OneDrive](docs/providers/onedrive.md), [Dropbox](docs/providers/dropbox.md), [pCloud](docs/providers/pcloud.md) | Protocol details, limits and error messages of each storage type |
| [docs/SECURITY.md](docs/SECURITY.md) | What the app protects and what it does not, reporting a vulnerability, checking a release |
| [docs/FORMAT.md](docs/FORMAT.md) | The encrypted file format |
| [CHANGELOG.md](CHANGELOG.md) | What changed in each release |

## Help and security reporting

- Questions, bugs and what you saw on a real account: open an
  [issue](https://github.com/idhamsy/StorageRelay/issues).
- A security problem: report it privately, as [docs/SECURITY.md](docs/SECURITY.md) explains, never
  in a public issue.

## Contributing

How to send a change, and the checks every pull request must pass: [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Apache-2.0. See [LICENSE](LICENSE). The third-party packages built into the deployed app, with
their versions and licence texts, are listed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
