# Provider guides

One section for each preset in the "Add a remote" form. Each tells you which credential to
create (the smallest one that works), what to enter as the endpoint and region or the URL, and
what tends to go wrong. For how the app uses each protocol (listing, uploads, retries, errors),
see [S3-compatible storage](providers/s3.md), [WebDAV storage](providers/webdav.md),
[SFTP storage](providers/sftp.md), [Google Drive storage](providers/gdrive.md),
[OneDrive storage](providers/onedrive.md) and [Dropbox storage](providers/dropbox.md).

Some rules apply to every provider:

- **Use a credential only this app uses**, limited to one bucket or folder where the provider
  allows it. You can then revoke it without touching anything else.
- **IP allowlists cannot be used.** The Worker's outgoing addresses are Cloudflare's large shared
  ranges, used by every Cloudflare customer, and they change between requests. A firewall, an S3
  bucket policy with an IP condition, or an SFTP server that admits only known addresses would
  either refuse the app or, if opened to Cloudflare's ranges, admit far more than this app.
  Security comes from a credential limited to one bucket or folder.
- **https only** for S3 and WebDAV: the deployed app refuses `http://` addresses. SFTP runs over
  SSH with the server's host key pinned instead. Google Drive, OneDrive and Dropbox are reached
  only at their fixed https API addresses. The Worker runs on Cloudflare, so it cannot
  reach servers on your home or office network (private or LAN addresses).
- **Public hosts only**, for S3 endpoints, WebDAV addresses and SFTP hosts alike. Private,
  loopback, link-local (with the cloud metadata address `169.254.169.254`), CGNAT,
  documentation and the other special-purpose address ranges are refused in every spelling
  (decimal, hex or octal IPv4, IPv4 inside IPv6), and so are local names: `localhost`, names
  ending in `.localhost`, `.local`, `.internal`, `.lan` or `.home.arpa`, and any name without a
  dot; a name with `_` in a label or ending in a dot is refused as not a host name. The app
  refuses them when a remote is saved and again every time it is used. It does not look names up: a public-looking name that
  resolves to a private address is for the Cloudflare platform to refuse. `ALLOW_LOCAL_HTTP=true`
  lets exactly `localhost` and `127.0.0.1` through, for local development only (see
  [Local preview](development.md#local-preview)).
- Credentials are stored in the app's database encrypted under `APP_SECRET`, and never appear in
  logs, API responses or error messages. For Google Drive, OneDrive and Dropbox these are your
  app's client secret (Dropbox: app secret) and the refresh token the provider issues when you
  connect.
- Use **Save and test** in the form (or **Test** next to a saved remote): it checks the address,
  the credentials and the bucket or folder, and says what is wrong.
- **Previous versions and mirror deletions** (per-job settings, see the
  [usage guide](using.md#mirror-deletions-and-previous-versions)) need no extra permission: the
  credentials below that can read, write and delete in the bucket or folder are enough (objects
  that carry tags are the one exception, see [Amazon S3](#aws)). Versions
  are kept in the hidden `.ecs-versions` folder inside the job's destination folder, by a
  server-side copy on S3, Google Drive, OneDrive and Dropbox, a `MOVE` on WebDAV or a rename on
  SFTP. Mirror deletions with plain names are not available on WebDAV, SFTP, OneDrive or Dropbox
  destinations. On Google Drive, deleted and pruned files go to the Drive trash; on Dropbox, to
  its deleted files.
- **Names a storage holds but the app's paths cannot, or a destination refuses**: S3 keys with
  an empty part (a key starting with `/`, or holding `//`) and `dir/` objects that hold data,
  Google Drive names with `/` or named `.` or `..`, and the characters and names OneDrive refuses.
  An S3-compatible, Google Drive or OneDrive remote has the option **Encode special names**
  (ticked for a new remote), which copies such names
  under a substitute (`‛` U+201B, full-width characters such as `／`) and gives the original back
  on a remote of the same type with the option on. WebDAV, SFTP and Dropbox have no such option:
  there a plain name with `\` is refused, and Dropbox refuses a few names itself (`desktop.ini`, a
  name ending in a space). Details per type: [S3](providers/s3.md#key-names),
  [Google Drive](providers/gdrive.md#names-with--and-dots),
  [OneDrive](providers/onedrive.md#names-and-paths),
  [Dropbox](providers/dropbox.md#names-and-paths), [WebDAV](providers/webdav.md),
  [SFTP](providers/sftp.md); every message a run can show for a name, a path or a size is in
  [Names and files the app cannot copy](limits.md#names-and-files-the-app-cannot-copy).
- **Browsing and verifying** (see the [usage guide](using.md#browse-restore-and-verify)) only
  list and read: a credential that can list and read the bucket or folder is enough for them,
  and they never write, move or delete anything there. Google Drive, OneDrive and Dropbox keep
  the scopes the remote was connected with (the app asks for read and write access when you
  connect, since jobs write). **A full verify reads every byte of the backup**, and a download
  from Browse reads that file: your provider bills both as downloads (egress).

S3-compatible: [Amazon S3](#aws) · [Cloudflare R2](#r2) · [Backblaze B2](#b2) ·
[Wasabi](#wasabi) · [DigitalOcean Spaces](#digitalocean) ·
[Hetzner Object Storage](#hetzner_s3) · [IDrive e2](#idrive_e2) ·
[OVHcloud Object Storage](#ovh) · [MinIO and other S3-compatible](#minio)
WebDAV: [Nextcloud](#nextcloud) · [ownCloud Server 10/11](#owncloud) ·
[Hetzner Storage Box](#hetzner) · [Koofr](#koofr) · [Fastmail Files](#fastmail) ·
[InfiniCLOUD](#infinicloud) · [Yandex Disk](#yandex)
SFTP: [Any SSH server with SFTP](#sftp) · [Hetzner Storage Box](#hetzner_box) ·
[rsync.net](#rsync_net)
Cloud drives: [Google Drive](#gdrive) · [OneDrive](#onedrive) · [Dropbox](#dropbox) ·
[pCloud](#pcloud)
Not offered as a preset, and why: [Not offered](#not-offered)

Every storage type here is in **beta**, and few have run on a real account: see
[What has been tested](tested.md).

<a id="aws"></a>

## Amazon S3

**Credential.** Create an IAM user with no console access and an inline policy that only reaches
the bucket (and the prefix, if you use one), then create an access key for it:

1. IAM → **Users** → **Create user**; do not give it console access.
2. Add an inline policy. Replace `my-bucket` and `backups/laptop` (the remote's prefix); if you
   use the whole bucket, use `arn:aws:s3:::my-bucket/*` as the second resource.

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Effect": "Allow",
         "Action": "s3:ListBucket",
         "Resource": "arn:aws:s3:::my-bucket"
       },
       {
         "Effect": "Allow",
         "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"],
         "Resource": "arn:aws:s3:::my-bucket/backups/laptop/*"
       }
     ]
   }
   ```

   `s3:ListBucket` covers the whole bucket on purpose. Without it, or with an `s3:prefix` condition
   on it, S3 can answer "access denied" instead of "not found" when the app checks for a file that
   does not exist yet, and the app would report a credentials problem. It lets the key see object
   names (not contents) in the whole bucket; if that matters, give the backups a bucket of their
   own.

   **Previous versions and mirror deletions need no new action.** A previous version is a
   server-side copy inside the same prefix (`CopyObject`, or `UploadPartCopy` for an object over
   5 GiB), which S3 allows with `s3:GetObject` on the old object and `s3:PutObject` on the
   version (an unfinished part copy is cleaned up with `s3:AbortMultipartUpload`); pruning versions
   and mirror deletions use `s3:DeleteObject`. All of these are already in the policy above. Only
   an object that carries **tags** needs more: a `CopyObject` (objects up to 5 GiB) takes its
   tags along, which also needs `s3:GetObjectTagging` and `s3:PutObjectTagging` on the same
   resource. A multipart copy of a larger object does not copy tags, so its version has none.
   The app writes no tags, so add them only if something else tags the objects.

3. The user's **Security credentials** → **Create access key** → "Application running outside
   AWS". Copy the access key ID and the secret access key.

**Endpoint and region.** Endpoint `https://s3.<region>.amazonaws.com`, region the bucket's
region (for example `eu-west-1`), **Path-style URLs** off, **Equal multipart part sizes** off.

**Gotchas.**

- With **Path-style URLs** off, the bucket name must be lowercase and DNS-safe. Bucket names with
  dots are always addressed path-style (the TLS certificate does not cover them otherwise).
- A wrong region fails; **Test** names the bucket's real region.
- Objects archived to Glacier or Deep Archive fail until you restore them in S3.

<a id="r2"></a>

## Cloudflare R2

**Credential.** Dashboard → **R2** → **Manage API tokens** → **Create API token**. Choose the
permission **Object Read & Write** and, under "Specify bucket(s)", **only this bucket**. Copy the
**Access Key ID** and **Secret Access Key** (shown once).

**Endpoint and region.** Endpoint `https://<accountid>.r2.cloudflarestorage.com` (the account ID
is on the R2 overview page). Region `auto`, **Path-style URLs** on.

**Buckets in the EU jurisdiction** use `https://<accountid>.eu.r2.cloudflarestorage.com`, which
the R2 preset cannot produce. Choose **Custom S3-compatible endpoint** instead, enter that URL
and region `auto`, and turn on both **Path-style URLs** and **Equal multipart part sizes** (under
Advanced).

**Status:** run on a real account, as the source of one backup and as the destination of another ([what has been tested](tested.md)).

**Gotchas.**

- **Keep "Equal multipart part sizes" on** (under Advanced). R2 rejects a multipart upload whose
  parts (all but the last) are not the same size.
- The token is shown once. If you lose the secret, create a new token and update the remote.

<a id="b2"></a>

## Backblaze B2

**Credential.** **Application Keys** → **Add a New Application Key**. Under "Allow access to
Bucket(s)" pick **this bucket only**, type **Read and Write**, and optionally a "File name
prefix" equal to the remote's prefix. The **keyID** is the access key ID and the
**applicationKey** is the secret (shown once). Do not use the master application key.

**Endpoint and region.** The bucket list shows the endpoint, for example
`s3.us-west-004.backblazeb2.com`. Enter it as `https://s3.us-west-004.backblazeb2.com`; the
middle part (`us-west-004`) is the region. **Path-style URLs** on.

**Gotchas.**

- The region is part of the endpoint and differs between accounts: copy it from the bucket
  list rather than guessing.
- Previous versions use B2's S3-compatible server-side copy with a precondition on the old
  object's ETag (`x-amz-copy-source-if-match`). That has not yet been checked against B2
  ([what has been tested](tested.md)).

<a id="wasabi"></a>

## Wasabi

**Credential.** **Policies** → **Create policy** with the same JSON as for
[Amazon S3](#aws). Then **Users** → **Create user** with **Programmatic (create API key)**
access, attach that policy, and save the access key and secret it creates.

**Endpoint and region.** Endpoint `https://s3.<region>.wasabisys.com`, region the bucket's
region (for example `eu-central-1`), **Path-style URLs** on.

**Gotchas.**

- The endpoint must match the bucket's region.
- Wasabi charges a minimum storage period for every object, so files that a backup replaces or
  deletes soon after uploading are still billed for that period. Check your Wasabi plan.

<a id="digitalocean"></a>

## DigitalOcean Spaces

**Credential.** A **limited access key** for this bucket only
([manage access](https://docs.digitalocean.com/products/spaces/how-to/manage-access/)):
**Spaces Object Storage** → **Access Keys** → **Create Access Key** → **Limited access**, tick
this bucket and give it **Read/Write/Delete**. The secret is shown once.

**Endpoint and region.** Endpoint `https://<region>.digitaloceanspaces.com`, where `<region>` is
the bucket's datacenter, for example `nyc3`, `ams3`, `fra1` or `sgp1`. The **Region** setting
stays `us-east-1`, as in DigitalOcean's own SDK examples
([AWS SDKs](https://docs.digitalocean.com/products/spaces/reference/aws-sdks/)). Spaces is
addressed virtual-host style, so **Path-style URLs** is off.

**Gotchas.**

- **A limited key and a bucket policy exclude each other**: a bucket that has a bucket policy
  cannot get a limited key, and the reverse
  ([manage access](https://docs.digitalocean.com/products/spaces/how-to/manage-access/)).
- Multipart parts are 5 MiB to 5 GB, at most 10,000 per upload
  ([limits](https://docs.digitalocean.com/products/spaces/details/limits/)); the app stays
  within both.
- `UploadPartCopy` does not work across regions
  ([S3 compatibility](https://docs.digitalocean.com/products/spaces/reference/s3-compatibility/)).
  The app copies only within one bucket (previous versions), so this does not affect it.

**Status:** run on a real account, as the source of test copies to Dropbox (up to 2,000 files and one 5 GiB file); not yet as a destination ([what has been tested](tested.md)).

<a id="hetzner_s3"></a>

## Hetzner Object Storage

**Credential.** Hetzner's S3 keys belong to a **project** and open every bucket in it, existing
and new ([S3 credentials](https://docs.hetzner.com/storage/object-storage/faq/s3-credentials)).
Put this bucket in a project of its own, then in that project **Security** → **S3 credentials**
→ **Generate credentials**. The secret is shown once. (Hetzner's page also describes bucket
policies that limit a bucket to one key; a project of its own is the simplest way.)

**Endpoint and region.** Endpoint `https://<location>.your-objectstorage.com`, where the
location is the bucket's: `fsn1`, `nbg1` or `hel1`
([overview](https://docs.hetzner.com/storage/object-storage/overview/)). The form calls it
**Location** and uses the same value as the region, as Hetzner's tool examples do
([S3 API tools](https://docs.hetzner.com/storage/object-storage/getting-started/using-s3-api-tools)).
Virtual-host addressing, so **Path-style URLs** is off.

**Gotchas.**

- **A key reaches every bucket of its project.** Do not keep other buckets in the project whose
  key this app holds.
- `CopyObject` works only within one bucket
  ([supported actions](https://docs.hetzner.com/storage/object-storage/supported-actions)). That
  is all the app does: previous versions are copied inside the same bucket.
- Parts up to 5 GB, at most 10,000 per upload
  ([overview](https://docs.hetzner.com/storage/object-storage/overview/)).

**Status:** not yet run on a real account ([what has been tested](tested.md)).

<a id="idrive_e2"></a>

## IDrive e2

**Credential.** **Access Keys** → **Create Access Key**: choose the bucket's region, the
permission **Read and write**, allow deleting objects (deleting buckets is not needed), and
assign **this bucket only**
([access keys](https://www.idrive.com/s3-storage-e2/faq-access-keys)).

**Endpoint and region.** Endpoint `https://s3.<region>.idrivee2.com`; the region is the one in
the bucket's endpoint, for example `us-west-1`
([endpoint URLs](https://www.idrive.com/s3-storage-e2/e2-endpoint-urls)). IDrive's API reference
addresses buckets path-style, so **Path-style URLs** is on
([S3-compatible API](https://www.idrive.com/s3-storage-e2/s3-compatible-api)).

**Gotchas.**

- Copy the region from the bucket's endpoint; a key is created for one region.
- Multipart parts are 5 MB to 5 GB, at most 10,000 per upload
  ([account FAQ](https://www.idrive.com/s3-storage-e2/faq-account-management)); the app stays
  within both.

**Status:** not yet run on a real account ([what has been tested](tested.md)).

<a id="ovh"></a>

## OVHcloud Object Storage

**Credential.** A user only this app uses, with a policy for this bucket
([identity and access management](https://docs.ovhcloud.com/en/guides/storage-and-backup/object-storage/s3-identity-and-access-management)):

1. **Public Cloud** → **Object Storage** → **Users** → create a user. Its secret key is shown
   once.
2. On that user, **Import a policy** that allows `s3:GetObject`, `s3:PutObject`,
   `s3:DeleteObject`, `s3:ListBucket` and `s3:AbortMultipartUpload` on `arn:aws:s3:::my-bucket`
   and `arn:aws:s3:::my-bucket/*` (replace `my-bucket`).

**Use a user other than the one that created the bucket**: OVHcloud does not apply a policy's
implicit deny to a bucket's owner, so the owner's key is not limited by the policy above.

**Endpoint and region.** Endpoint `https://s3.<region>.io.cloud.ovh.net`, region **in lower
case**, for example `gra`, `sbg` or `eu-west-par`
([locations](https://docs.ovhcloud.com/en/guides/storage-and-backup/object-storage/s3-location)).
Virtual-host addressing, so **Path-style URLs** is off.

**Gotchas.**

- A bucket on the older `https://s3.<region>.perf.cloud.ovh.net` endpoint needs **Custom
  S3-compatible endpoint** with that URL and the same region.
- Multipart parts are 5 MiB to 5 GiB, at most 10,000 per upload
  ([limitations](https://docs.ovhcloud.com/en/guides/storage-and-backup/object-storage/s3-limitations)).

**Status:** not yet run on a real account ([what has been tested](tested.md)).

<a id="minio"></a>

## MinIO and other S3-compatible servers

**Credential.** Create a user or service account whose policy allows `s3:ListBucket` on the
bucket and `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` and `s3:AbortMultipartUpload` on its
objects (the [Amazon S3](#aws) policy works for MinIO as is, previous versions and mirror
deletions included).

**Endpoint and region.** The server's public `https://` URL, for example
`https://minio.example.com:9000`. Region `us-east-1` unless the server is configured with
another one. **Path-style URLs** on.

**Gotchas.**

- The Worker runs on Cloudflare, so the server must be reachable from the internet with a valid,
  publicly trusted TLS certificate, at a public host (see "Public hosts only" above). Private and
  LAN addresses, local names and self-signed certificates do not work.
- Turn **Equal multipart part sizes** on (under Advanced) if the server requires equal
  multipart parts.

<a id="pcloud"></a>
<a id="pcloud_us"></a>
<a id="pcloud_eu"></a>

## pCloud

**Use the pCloud storage type** ([its guide](providers/pcloud.md)), not WebDAV. pCloud's WebDAV
access needs your account password, and with two-factor login each new sign-in waits for an
email confirmation, so scheduled backups over WebDAV cannot work.

**Why.** Over WebDAV, pCloud signs in with your account password: it has no app passwords. With
two-factor authentication on, pCloud sends an email titled **"New login attempt. Is this
you?"** (headed "Confirm Account Access") for each login from a new place, and the login waits
until you confirm it, within 3 minutes of the email. Cloudflare Workers run from many places. On
a test account with two-factor authentication on, one press of **Test** brought 24 such emails in
about 20 minutes, and one approval stopped admitting the Worker about ten hours later. All of
this was seen with two-factor authentication on; what pCloud does with it off was not measured,
and this guide does not advise turning it off.

<a id="nextcloud"></a>

## Nextcloud

**Credential.** An **app password**, never your account password:

1. **Settings** → **Security** → **Devices & sessions**.
2. Enter a name (for example `StorageRelay`) and click **Create new app password**.
3. Use the **login name** it shows as the username and the generated password (shown once).

You can revoke the app password from the same page at any time.

**URL.** `https://<host>/remote.php/dav/files/<user>/`. Copy it from **Files** → **Files
settings** (bottom left) → **WebDAV** rather than typing it. To limit the remote to one folder,
enter that folder in the form's **Folder** field.

**Gotchas.**

- `<user>` in the URL is your **user ID**, which can differ from the name you sign in with (for
  example with LDAP or email logins). That is why copying the URL is safer.
- With two-factor authentication on, only an app password works over WebDAV.
- While another Nextcloud client is writing a file, the server answers "locked"; the app
  retries.

<a id="owncloud"></a>

## ownCloud Server 10/11 (classic)

For **ownCloud Server 10 or 11**, the classic server. ownCloud Infinite Scale is not supported
(see [Not offered as a preset](#not-offered)).

**Credential.** An **app password**, never your account password: in your personal settings,
under **Security**, create an app password and use it with your user name. Since ownCloud 10.12
the server's WebDAV address is shown right under the app-password section
([release notes](https://doc.owncloud.com/server_release_notes.html)); the exact menu names can
differ between versions.

**URL.** `https://<host>/remote.php/webdav/`, the client address from ownCloud's manual
([access WebDAV](https://doc.owncloud.com/server/11.0/classic_ui/files/access_webdav.html)). To
limit the remote to one folder, enter it in the form's **Folder** field.

**Gotchas.**

- **A server in a sub-folder** (`https://host/owncloud/…`), or one that shows another WebDAV
  address: choose **Custom WebDAV server** and paste the address the server shows.
- The manual also shows `remote.php/dav/files/<user>/`. That address has the same shape as
  Nextcloud's, so a remote saved with it re-opens under the Nextcloud preset; it still works the
  same way.

**Status:** not yet run on a real account ([what has been tested](tested.md)).

<a id="hetzner"></a>

## Hetzner Storage Box

**Credential.** A **sub-account** limited to one directory:

1. In the Hetzner console, open the Storage Box and turn on **WebDAV** support and **External
   reachability**.
2. Create a sub-account whose home directory is the folder this app may use, with **WebDAV**
   and **External reachability** on, and set its password.

**URL.** `https://<user>.your-storagebox.de/`, where `<user>` is the account name, for example
`u123456`, or for a sub-account `u123456-sub1`. The username is that same name.

**Gotchas.**

- **WebDAV and External reachability must both be on**, for the Storage Box and for the
  sub-account: the app runs on Cloudflare and connects over the internet. Without them every
  request fails.
- Avoid the main account's password: a sub-account keeps the app out of the rest of the box.

<a id="koofr"></a>

## Koofr

**Credential.** An **app password**: **Preferences** → **Password** → **App passwords**, enter a
name and click **Generate new password**. The username is your Koofr email address.

**URL.** `https://app.koofr.net/dav/Koofr/` for your Koofr storage. Storages you connected to
Koofr (for example a linked Dropbox) appear under `https://app.koofr.net/dav/<storage name>/`.

**Status:** run on a real account, as a destination and as a source ([what has been tested](tested.md)).

**Gotchas.**

- The last part of the URL is the storage name, not a folder: `Koofr` is your own storage. To
  limit the remote to one folder, enter it in the form's **Folder** field.
- Koofr refused a file name with an emoji, in its own web app too (measured 2026-12-01 with one
  name; over WebDAV the write answered HTTP 405). The app reads that answer the same way for any
  character of 4 bytes in UTF-8. Such a file is not copied, with the message "the destination
  does not accept a character in this name". Rename it at the source, or use encrypted names.

<a id="fastmail"></a>

## Fastmail Files

**Credential.** An **app password** with the access **Files (WebDAV)**: **Settings** →
**Privacy & Security** → **App passwords** (the menu names may differ; the access name is the
one Fastmail documents,
[server names](https://www.fastmail.help/hc/en-us/articles/1500000278342-Server-names-and-ports)).
The username is the Fastmail address you signed up with, not an alias.

**URL.** `https://myfiles.fastmail.com/`, which goes straight to your own files
([remote file access](https://www.fastmail.help/hc/en-us/articles/1500000277882-Remote-file-access-WebDAV)).
To limit the remote to one folder, enter it in the form's **Folder** field.

**Gotchas.**

- Sign in with the address you signed up with; an alias fails.
- File storage on Fastmail is small and depends on your plan.

**Status:** not yet run on a real account ([what has been tested](tested.md)).

<a id="infinicloud"></a>

## InfiniCLOUD

**Credential.** **My Page** → **Apps Connection** → turn on **Apps Connection**. It shows the
**WebDAV Connection URL** (like `https://sample.teracloud.jp/dav/`), your **Connection ID** (the
username) and an **Apps Password**
([apps connection](https://infini-cloud.net/en/support_account_login-settings_apps.html)).

**URL.** `https://<host>.teracloud.jp/dav/`. Enter the first part of the WebDAV Connection URL's
host name as the **Server name**: `sample` for `https://sample.teracloud.jp/dav/`. If the URL on
My Page is not under `teracloud.jp`, choose **Custom WebDAV server** and paste it as shown. To
limit the remote to one folder, enter it in the form's **Folder** field.

**Gotchas.**

- **There is only one Apps Password for all apps**: issuing a new one stops every other app
  that uses the old one.

**Status:** not yet run on a real account ([what has been tested](tested.md)).

<a id="yandex"></a>

## Yandex Disk

**Credential.** An **app password of the type WebDAV**: **Yandex ID** → **Security** → **Access
to your data** → **App passwords**. It opens Yandex Disk only. The username is your Yandex login
([WebDAV](https://yandex.com/support/yandex-360/customers/disk/web/en/webdav)).

**URL.** `https://webdav.yandex.ru/`. To limit the remote to one folder, enter it in the form's
**Folder** field.

**Gotchas.**

- **Yandex does not publish limits for WebDAV**, and this app uploads each file in one request.
  Try your largest files before relying on it.

**Status:** not yet run on a real account ([what has been tested](tested.md)).

<a id="sftp"></a>

## SFTP (any SSH server)

**Status: beta.** Run on a hosted SFTP service and on one OpenSSH server, as a source and as a
destination ([what has been tested](tested.md)). Protocol details, limits
and error messages: [SFTP storage](providers/sftp.md).

**Credential.** An account only this app uses, limited to one folder (on OpenSSH: a `Match User`
block with `ChrootDirectory` and `ForceCommand internal-sftp`; on a hosted service, its
sub-accounts). Sign in with its password, or better with a private key made for the app:
preferably ECDSA P-384 or P-521 (`ssh-keygen -t ecdsa -b 384`) or RSA of 4096 bits; ed25519,
ECDSA P-256 and RSA of 2048 bits or more are accepted too. The key is in the OpenSSH or PEM
format, with an optional passphrase. DSA and shorter RSA keys are refused.

**Host, port and folder.** The server's public host name or address (an IPv6 address without
square brackets), the SSH port (22 unless the service says otherwise; 25 is refused) and an
optional folder (empty: the folder you land in after login; `/`: the server's top folder).

**Host key.** Click **Fetch host key**, then compare the fingerprint it shows with the server's
real one before you tick the box: on the server `ssh-keygen -lf /etc/ssh/ssh_host_ecdsa_key.pub`
(or the file for the key type shown), or from a computer you trust
`ssh-keyscan -p <port> <host> | ssh-keygen -lf -`. If they differ, do not save. On a new remote
the fetch asks for an ECDSA P-521 or P-384 key first, then RSA, then Ed25519 and P-256, and the
type is saved with the fingerprint. On an edit, **Fetch again** asks for the saved type first and
**Use the server's strongest key** asks in that order again.

**Gotchas.**

- The server must be reachable from the internet: a Worker cannot connect to private, LAN,
  localhost or Cloudflare-proxied addresses, so a NAS at home needs a forwarded port or a public
  address.
- The server must allow AES-CTR with a SHA-2 MAC and a NIST-curve or DH group 14/16 key
  exchange (OpenSSH does by default). A server that allows only AES-GCM, chacha20-poly1305 or
  curve25519 answers "no encryption method in common". Current OpenSSH no longer enables the DH
  groups by default, so on a default OpenSSH server the only key exchange in common is
  `ecdh-sha2-nistp256/384/521`: keep one of them in the server's `KexAlgorithms`
  ([details](providers/sftp.md#what-cannot-work-and-why)). The app asks for P-521 and P-384
  first, then the DH groups, and P-256 last. The key exchange is classical only: no
  post-quantum key exchange is available.
- The app sets no minimum size for an RSA host key; the form warns under 2048 bits.
- An RSA login key fails on a server that does not announce `server-sig-algs` (the app never signs
  with SHA-1); use an ECDSA key there.
- A wrong host key or a refused login stops the run after one connection, never retried.
- Mirror deletions need encrypted names on an SFTP destination.
- A server that refuses a file uploaded in parts (some hosted services that keep files in object
  storage answer "not supported"): turn on **This server takes whole files only** on the remote.
  Every file then goes in one write, at most 2 GiB as stored
  ([details](providers/sftp.md#how-files-are-written)).

<a id="hetzner_box"></a>

## Hetzner Storage Box (SFTP)

The same Storage Box as the [WebDAV preset](#hetzner), reached over SFTP. Everything in
[SFTP (any SSH server)](#sftp) applies.

**Credential.** A **sub-account** limited to one directory: sub-accounts see only their own
directory ([Storage Box](https://docs.hetzner.com/storage/storage-box/general/)). In the Hetzner
console, create it with **SSH support** and **External reachability** on, and set its password,
or add the app's public key to the sub-account's `.ssh/authorized_keys` in the OpenSSH format.

**Host and port.** Host `<user>.your-storagebox.de`, where `<user>` is the sub-account's name,
for example `u123456-sub1`; the user name is that same name
([SSH access](https://docs.hetzner.com/storage/storage-box/access/access-ssh-rsync-borg)). Port
**23**, the Storage Box's SSH port, which needs **SSH support** on. **Not yet confirmed:** that a
sub-account connects as `<sub-account>.your-storagebox.de` (Hetzner's examples show the main
account's host); this has not been checked on a real account yet.

**Host key.** After **Fetch host key**, compare the fingerprint with the ones Hetzner publishes
on its [Storage Box page](https://docs.hetzner.com/storage/storage-box/general/), the line for
the key type the form shows. This guide does not copy them: always read them from Hetzner.
**Not yet confirmed:** that the published fingerprints are the ones served on port 23. If the
fetched fingerprint differs from every published one, do not save; ask Hetzner.

**Gotchas.**

- **SSH support and External reachability must both be on** for the sub-account: the app runs on
  Cloudflare and connects over the internet, and port 23 is closed without SSH support.
- A Storage Box allows **at most 10 simultaneous connections**
  ([Storage Box](https://docs.hetzner.com/storage/storage-box/general/)); other clients on the
  same box count too.

**Status:** not yet run on a real account ([what has been tested](tested.md)).

<a id="rsync_net"></a>

## rsync.net

Everything in [SFTP (any SSH server)](#sftp) applies.

**Credential.** Your rsync.net account: the user is your account name, signing in with its
password or with a key made for the app. An account set to accept **SSH keys only** (passwords
disabled, [SFTP](https://rsync.net/products/sftp.html)) needs the app's public key in its
`.ssh/authorized_keys` ([SSH keys](https://www.rsync.net/resources/howto/ssh_keys.html)).

**Host and port.** Host `<server>.rsync.net`: enter the server from your rsync.net welcome
message, the part before `.rsync.net` (for example `xx-s000`). Port 22.

**Host key.** After **Fetch host key**, compare the fingerprint with the one
`ssh-keyscan <server>.rsync.net | ssh-keygen -lf -` shows, run on a computer you trust, on the
line for the key type the form shows. If they differ, do not save.

**Gotchas.**

- **rsync.net does not publish which encryption methods its servers allow.** **Fetch host key**
  finds out: "no encryption method in common" means this app cannot connect to that server.

**Status:** not yet run on a real account ([what has been tested](tested.md)).

<a id="gdrive"></a>

## Google Drive

**Status: beta.** Not yet run on a real Google account
([what has been tested](tested.md)). Full guide, limits
and error messages: [Google Drive storage](providers/gdrive.md).

**Credential.** An OAuth client of type **Web application** in a Google Cloud project of your own,
with the Google Drive API enabled and the scope `https://www.googleapis.com/auth/drive` on the
consent screen. Choose **Google Drive** in "Add a remote": the form walks through the steps and
shows the exact redirect URI to register, `https://<your app's address>/api/oauth/callback/gdrive`.
Paste the client ID and secret (Google shows the secret only once), then **Connect** and sign in.
For another Google account, choose **Use the app of another remote** and sign in with it: no
secret to paste
([Several accounts with one app](providers/gdrive.md#several-accounts-with-one-app)).

**What it reaches.** Your whole My Drive (no shared drives); each job picks its folder.

**Gotchas.**

- **Set the consent screen to "In production"** (or use "Internal" on Workspace). In "Testing",
  Google expires the refresh token after 7 days and the remote needs a reconnect every week.
  "Google hasn't verified this app" is expected for your own app: choose Advanced → Go to the app.
- **Two items with the same name in one folder** fail (on every run) until you rename one; two
  folders of one name also stop that run's mirror deletions.
- **Deletions go to the trash** and count against your storage until the trash is emptied (Google
  empties it after 30 days).
- **Google Docs, Sheets, Slides and Drawings** are exported as `.docx`, `.xlsx`, `.pptx` and
  `.pdf`; a document over 10 MB, and Forms, Sites and other Google types, cannot be copied.
- After moving the app to another address, register the new redirect URI before you connect or
  reconnect from there.
- **Large files from Drive need a steady connection.** When a part of a large file read from
  Drive must be retried, the file starts again under a fresh key (Drive cannot prove in the read
  itself that the bytes did not change), at most 10 times in a run.
- A Google document whose export fails stays listed as a failed item (`export_failed`) and is
  retried next run; its backup copy is never deleted as if the document were gone.

<a id="onedrive"></a>

## OneDrive

**Status: beta.** Run on a real Microsoft account as a source: backups to Koofr (the
first cancelled early, later ones timed for speed) and one complete backup of a folder of 135
files to Dropbox. As a destination, run with files up to 12 MiB ([what has been
tested](tested.md)). Full guide, limits
and error messages: [OneDrive storage](providers/onedrive.md).

**Credential.** An app registration in a Microsoft Entra tenant of your own (a tenant is needed
also for a personal Microsoft account; a free Azure sign-up creates one), with the platform
**Web**, a client secret, and the delegated Microsoft Graph permissions **Files.ReadWrite** and
**offline_access**. Choose **OneDrive** in "Add a remote": the form walks through the steps and
shows the exact redirect URI to register, `https://<your app's address>/api/oauth/callback/onedrive`.
Pick the Account type that matches the registration's "Supported account types", paste the client
ID and the secret's **Value**, then **Connect** and sign in. For another Microsoft account,
choose **Use the app of another remote** and sign in with it: no secret to paste
([Several accounts with one app](providers/onedrive.md#several-accounts-with-one-app)).

**What it reaches.** The signed-in account's default OneDrive (personal or work or school; no
SharePoint libraries); each job picks its folder.

**Gotchas.**

- **The client secret expires** (at most 24 months). Write the date down; when it lapses, create a
  new secret and use **Reconnect** with it. With several remotes of one app, that reconnect can
  save the new secret for all of them.
- **Keep at least 2 previous versions** on a OneDrive destination: a lost answer at the end of a
  large upload can make the next run keep the new file as a version.
- **Names:** `" * : < > ? \ |`, a trailing dot or space, a leading space and device names (`CON`,
  `NUL`, `COM1`, …) are refused; paths are limited to 400 bytes, which encrypted names reach
  quickly in deep folders.
- **OneDrive ignores case**, so mirror deletions need encrypted names there.
- **Large files from OneDrive need a steady connection.** When a part of a large file read from
  OneDrive must be retried, the file starts again under a fresh key, at most 10 times in a run.
- A folder, a OneNote notebook or a shortcut at a file's path is never overwritten: the file
  fails `not_a_file` before anything is sent.

<a id="dropbox"></a>

## Dropbox

**Status: beta.** Run on one real personal Dropbox account, as a destination (from Koofr,
DigitalOcean Spaces and OneDrive, files up to 5 GiB) and as a source
([what has been tested](tested.md)). Full guide, limits and error
messages: [Dropbox storage](providers/dropbox.md).

**Credential.** An app of your own in the Dropbox App Console
(<https://www.dropbox.com/developers/apps>): **Scoped access**, the permissions
**account_info.read**, **files.metadata.read**, **files.content.read** and
**files.content.write** (then **Submit**), the redirect URI `https://<your app's
address>/api/oauth/callback/dropbox`, and **Allow public clients (Implicit Grant & PKCE)** set
to **Allow**. Choose **Dropbox** in "Add a remote": the form walks through the steps and shows
the exact redirect URI. Paste the **App key** and **App secret**, then **Connect**, sign in and
choose **Allow** (Dropbox may first show "Before you connect this app": choose **Continue**).

**What it reaches.** With an **App folder** app, only the folder Dropbox makes for it at
`Apps/<app name>`: the better choice for a backup destination. With **Full Dropbox**, your whole
Dropbox: needed to copy from Dropbox or to use a folder you already have. A team account reaches
your own member folder only, not team folders. Each job picks its folder.

**Gotchas.**

- **Add the redirect URI and allow public clients before the first Connect.** Without the URI
  Dropbox answers "Invalid redirect_uri"; with public clients on **Disallow** it refuses the
  sign-in ("PKCE disallowed for this app").
- **Another Dropbox account** can connect only after **Enable additional users** on the app's
  Settings tab (an app in development status admits only its owner).
- **Access does not expire.** It lasts until you disconnect the app in the account's **Connected
  apps** or delete it; then runs fail "… refused access — reconnect the remote" and
  **Reconnect** fixes it.
- **Dropbox ignores case**, so mirror deletions need encrypted names there; a file renamed only
  in case at the source fails until you remove the old copy at Dropbox.
- **Names:** `\`, `desktop.ini` and a name ending in a space are refused; names are at most 255
  bytes and paths 3,936.
- **Small files go Parallel transfers at a time** to Dropbox (2 by default, not up to 6; each
  commit locks the account's files): about 64
  files a minute were measured. A file the job has not copied before goes up without a look at
  its path first. Large files go in parts of at most 96 MiB (a 5 GiB file took
  about 4 minutes).
- **Paper documents** cannot be downloaded: each is a failed item. Deleted files go to Dropbox's
  deleted files.

<a id="not-offered"></a>

## Not offered as a preset

These providers were looked at (2026-11-16) and left out of the form, each for the reason
below. They can still be tried through **Custom S3-compatible endpoint**, **Custom WebDAV
server** or the plain SFTP form, at your own risk.

- **Akamai / Linode Object Storage**: which region string its request signing expects is not
  documented
  ([access buckets](https://techdocs.akamai.com/cloud-computing/docs/access-buckets-and-files-through-urls)).
- **Scaleway Object Storage**: at most 1,000 parts per upload, while the app assumes 10,000
  (`MAX_PARTS` in `src/providers/s3.ts`); it would need a part limit per preset
  ([multipart uploads](https://www.scaleway.com/en/docs/object-storage/api-cli/multipart-uploads/)).
- **Storj (S3 gateway)**: `UploadPartCopy` is enabled only on request, so previous versions of
  files over 5 GiB would fail; listings are not in name order
  ([S3 compatibility](https://storj.dev/dcs/api/s3/s3-compatibility)).
- **Google Cloud Storage (XML API)**: whether it accepts the copy-source conditional header the
  app sends, and `UploadPartCopy`, is not confirmed, and multipart objects have no MD5
  ([copy](https://cloud.google.com/storage/docs/xml-api/put-object-copy),
  [multipart uploads](https://cloud.google.com/storage/docs/multipart-uploads)).
- **ownCloud Infinite Scale**: Basic authentication, the only login this app's WebDAV client
  uses, is off by default
  ([WebDAV](https://doc.owncloud.com/ocis/9.0/developer/apis/http/webdav/index.html)).
- **Synology (WebDAV and SFTP)**: whether its ports are reachable from a Worker and which SSH
  encryption methods each security level allows are not documented
  ([WebDAV server](https://kb.synology.com/DSM/help/WebDAVServer/webdav_server),
  [terminal settings](https://kb.synology.com/en-global/DSM/help/DSM/AdminCenter/system_terminal?version=7)).
- **Seafile**: the WebDAV password setting is documented only on its forum, not in its manual
  ([WebDAV extension](https://manual.seafile.com/latest/extension/webdav/)).
