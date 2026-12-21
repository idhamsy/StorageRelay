/**
 * Remote presets, shared by the API (validation defaults) and the UI (the preset dropdown).
 * Text in `<…>` is a placeholder the user fills in. Plain data: no imports, no runtime APIs.
 * A preset key is unique across S3_PRESETS, WEBDAV_PRESETS and SFTP_PRESETS: the form's label
 * and hint tables are keyed by preset key alone. No preset ever carries a host-key fingerprint.
 */

export interface S3Preset {
  label: string;
  /**
   * https URL; `<region>` / `<accountid>` / `<host>` are placeholders. `<region>` can appear in
   * the endpoint while `region` is fixed (DigitalOcean: datacenter in the host, region us-east-1).
   */
  endpoint: string;
  region: string;
  /** Path-style (`https://host/bucket/key`) rather than virtual-host (`https://bucket.host/key`). */
  pathStyle: boolean;
  /** Every multipart part but the last must be the same size. */
  fixedPartSize: boolean;
  /** Where to create a key scoped to one bucket, shown next to the form. */
  help: string;
}

export const S3_PRESETS: Record<string, S3Preset> = {
  aws: {
    label: "Amazon S3",
    endpoint: "https://s3.<region>.amazonaws.com",
    region: "<region>",
    pathStyle: false,
    fixedPartSize: false,
    help:
      "IAM → Users → create a user with programmatic access only, attach an inline policy that " +
      "allows s3:ListBucket on the bucket and s3:GetObject, s3:PutObject, s3:DeleteObject, " +
      "s3:AbortMultipartUpload on bucket/prefix/*, then create an access key. Region is the " +
      "bucket's region, e.g. us-east-1.",
  },
  r2: {
    label: "Cloudflare R2",
    endpoint: "https://<accountid>.r2.cloudflarestorage.com",
    region: "auto",
    pathStyle: true,
    fixedPartSize: true,
    help:
      "R2 → Manage R2 API Tokens → Create API token with “Object Read & Write”, scoped to this " +
      "bucket only. Use the Access Key ID and Secret Access Key it shows once. The account ID " +
      "is in the R2 overview. R2 requires equal multipart part sizes.",
  },
  b2: {
    label: "Backblaze B2",
    endpoint: "https://s3.<region>.backblazeb2.com",
    region: "<region>",
    pathStyle: true,
    fixedPartSize: false,
    help:
      "B2 → Application Keys → Add a New Application Key, allow access to this bucket only " +
      "(Read and Write; optionally a file name prefix). keyID is the access key, applicationKey " +
      "the secret. The endpoint and region (e.g. us-west-004) are on the bucket's page.",
  },
  wasabi: {
    label: "Wasabi",
    endpoint: "https://s3.<region>.wasabisys.com",
    region: "<region>",
    pathStyle: true,
    fixedPartSize: false,
    help:
      "Users → Create User with programmatic (API) access, attach a policy limited to this " +
      "bucket (list, get, put, delete, abort multipart upload), then save the access key it " +
      "creates. Region is the bucket's region, e.g. eu-central-1.",
  },
  minio: {
    label: "MinIO / other S3-compatible",
    endpoint: "https://<host>:9000",
    region: "us-east-1",
    pathStyle: true,
    fixedPartSize: false,
    help:
      "Create a user or service account with a policy limited to this bucket (s3:ListBucket, " +
      "s3:GetObject, s3:PutObject, s3:DeleteObject, s3:AbortMultipartUpload). The endpoint is " +
      "your server's https URL; the Worker cannot reach private addresses.",
  },
  digitalocean: {
    label: "DigitalOcean Spaces",
    endpoint: "https://<region>.digitaloceanspaces.com",
    region: "us-east-1",
    pathStyle: false,
    fixedPartSize: false,
    help:
      "Spaces Object Storage → Access Keys → Create Access Key → Limited access, tick this " +
      "bucket with Read/Write/Delete. The secret is shown once. The datacenter region in the " +
      "endpoint is the bucket's, e.g. nyc3 or fra1; the Region setting stays us-east-1. A bucket " +
      "that has a bucket policy cannot get a limited key.",
  },
  hetzner_s3: {
    label: "Hetzner Object Storage",
    endpoint: "https://<region>.your-objectstorage.com",
    region: "<region>",
    pathStyle: false,
    fixedPartSize: false,
    help:
      "Hetzner keys open every bucket in their project: put this bucket in a project of its " +
      "own, then Security → S3 credentials → Generate credentials. The secret is shown once. " +
      "The location is the bucket's: fsn1, nbg1 or hel1.",
  },
  idrive_e2: {
    label: "IDrive e2",
    endpoint: "https://s3.<region>.idrivee2.com",
    region: "<region>",
    pathStyle: true,
    fixedPartSize: false,
    help:
      "Access Keys → Create Access Key: choose the bucket's region, permission “Read and " +
      "write”, allow deleting objects (deleting buckets is not needed) and assign this bucket " +
      "only. The region is the one in the bucket's endpoint, e.g. us-west-1.",
  },
  ovh: {
    label: "OVHcloud Object Storage",
    endpoint: "https://s3.<region>.io.cloud.ovh.net",
    region: "<region>",
    pathStyle: false,
    fixedPartSize: false,
    help:
      "Public Cloud → Object Storage → Users → create a user for this app (its secret key is " +
      "shown once), then “Import a policy” that allows s3:GetObject, s3:PutObject, " +
      "s3:DeleteObject, s3:ListBucket and s3:AbortMultipartUpload on this bucket and its " +
      "objects. Use a user other than the one that created the bucket: OVHcloud does not " +
      "restrict a bucket's owner. Region in lower case, e.g. gra, sbg or eu-west-par.",
  },
};

export interface WebdavPreset {
  label: string;
  /** https URL of the folder that becomes the remote's root, ending in "/"; `<host>` / `<user>` are placeholders. */
  baseUrl: string;
  /** Which username and password to use, and where to create an app password, shown next to the form. */
  help: string;
}

export const WEBDAV_PRESETS: Record<string, WebdavPreset> = {
  nextcloud: {
    label: "Nextcloud",
    baseUrl: "https://<host>/remote.php/dav/files/<user>/",
    help:
      "Settings → Security → Devices & sessions → enter an app name and “Create new app " +
      "password”; use the login name it shows and that app password, not your account " +
      "password. <user> in the URL is your user ID, which can differ from your login name: " +
      "copy the exact URL from Files → Files settings (bottom left) → WebDAV. To limit the " +
      "remote to one folder, enter it in the Folder field.",
  },
  hetzner: {
    label: "Hetzner Storage Box",
    baseUrl: "https://<user>.your-storagebox.de/",
    help:
      "In the Hetzner console, open the Storage Box and turn on WebDAV support and External " +
      "reachability (required: the app connects over the internet). Better, create a " +
      "sub-account limited to one directory with WebDAV and External reachability on, so the " +
      "app never gets the main account's password. Use the sub-account's name (e.g. " +
      "u123456-sub1) in the URL and as the username, and the password set for it.",
  },
  koofr: {
    label: "Koofr",
    baseUrl: "https://app.koofr.net/dav/Koofr/",
    help:
      "Preferences → Password → App passwords → enter a name and “Generate new password”. " +
      "Use your Koofr email address as the username and that app password (not your account " +
      "password). The URL's last segment is the storage name (“Koofr” for your own storage).",
  },
  owncloud: {
    label: "ownCloud Server 10/11 (classic)",
    baseUrl: "https://<host>/remote.php/webdav/",
    help:
      "For ownCloud Server 10 or 11 (the classic server), not ownCloud Infinite Scale. In your " +
      "personal settings, under Security, create an app password and use it with your user " +
      "name, not your account password. If the server sits in a sub-folder " +
      "(https://host/owncloud/…) or shows another WebDAV address, choose “Custom WebDAV " +
      "server” and paste that address. To limit the remote to one folder, enter it in the " +
      "Folder field.",
  },
  fastmail: {
    label: "Fastmail Files",
    baseUrl: "https://myfiles.fastmail.com/",
    help:
      "Settings → Privacy & Security → App passwords: create an app password with access " +
      "“Files (WebDAV)”. Username: the Fastmail address you signed up with (not an alias). Use " +
      "that app password, not your account password. File storage on Fastmail is small and " +
      "depends on your plan.",
  },
  infinicloud: {
    label: "InfiniCLOUD",
    baseUrl: "https://<host>.teracloud.jp/dav/",
    help:
      "My Page → Apps Connection → turn on Apps Connection. It shows the WebDAV Connection URL " +
      "(like https://sample.teracloud.jp/dav/), your Connection ID (the username) and an Apps " +
      "Password. Enter the first part of that URL's host name as the server name. There is " +
      "only one Apps Password: issuing a new one stops every other app that uses the old one.",
  },
  yandex: {
    label: "Yandex Disk",
    baseUrl: "https://webdav.yandex.ru/",
    help:
      "Yandex ID → Security → Access to your data → App passwords: create one of the type " +
      "“WebDAV” (it opens Yandex Disk only). Username: your Yandex login; use that app " +
      "password, not your account password. Yandex does not publish limits for WebDAV, and " +
      "this app uploads each file in one request: try your largest files before relying on it.",
  },
};

export interface SftpPreset {
  label: string;
  /** Host name pattern, no scheme and no port; `<user>` / `<server>` are placeholders. */
  host: string;
  port: number;
  /** Which account to use and how to check the host key, shown next to the form. Never a fingerprint. */
  help: string;
}

/**
 * SFTP presets fill the host and port only. The host key is always fetched and compared by the
 * user; a preset never carries a fingerprint. "Generic SFTP server" is the form's Custom option.
 */
export const SFTP_PRESETS: Record<string, SftpPreset> = {
  hetzner_box: {
    label: "Hetzner Storage Box",
    host: "<user>.your-storagebox.de",
    port: 23,
    help:
      "In the Hetzner console, create a sub-account limited to one directory with “SSH " +
      "support” and “External reachability” on, and set its password (or add the app's public " +
      "key to its .ssh/authorized_keys in the OpenSSH format). Enter the sub-account's name " +
      "(e.g. u123456-sub1); it is also the user. Port 23 is the Storage Box's SSH port. Not yet " +
      "confirmed: that a sub-account connects as u123456-sub1.your-storagebox.de, and that the " +
      "fingerprints Hetzner publishes in its Storage Box documentation are the ones served on " +
      "port 23. After “Fetch host key”, compare the fingerprint with them: if it differs from " +
      "every published one, do not save, and ask Hetzner.",
  },
  rsync_net: {
    label: "rsync.net",
    host: "<server>.rsync.net",
    port: 22,
    help:
      "Enter the server from your rsync.net welcome message (the part before .rsync.net, e.g. " +
      "xx-s000); the user is your account name. rsync.net does not publish which encryption " +
      "methods its servers allow: “Fetch host key” finds out, and “no encryption method in " +
      "common” means this app cannot connect. Compare the fingerprint with the one ssh-keyscan " +
      "shows, run on a computer you trust, for the key type the form shows.",
  },
};
