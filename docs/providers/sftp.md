# SFTP storage

StorageRelay reaches an SFTP server over SSH from inside the Worker (`ssh2` over a TCP socket
from `cloudflare:sockets`). An SFTP remote can be a job's source or its destination, with
multipart uploads, previous versions and mirror deletions.

**Status: beta.** Real backups and restores have run on a hosted SFTP service and on one
OpenSSH server (OpenSSH 9.2), each as a source and as a destination; RSA, ECDSA P-384 and
ECDSA P-521 host keys, a key login and a small backup have run on a second OpenSSH server
(OpenSSH 10.0). Every other test ran against the app's own test SSH server
(`test/fakes/fake-sftp.ts`).
[What has been tested](../tested.md) has the list.

A remote has these fields:

| Field | Meaning |
| --- | --- |
| Host | The server's public host name or IP address, without a port or `user@` (stored lower-case); an IPv6 address is entered without square brackets |
| Port | 22 by default; 1–65535, not 25 |
| User | The SSH login name |
| Sign in with | **Password** or **Private key** (exactly one is offered to the server) |
| Password / Private key, Passphrase | The secret for the chosen method. The passphrase only for an encrypted key |
| Folder | Optional. Empty: the folder you land in after login. A relative folder is under that one; an absolute one (`/srv/backups`) is used as it is; `/` is the server's top folder (the chroot's top on a chrooted account). It must already exist; **Test** checks it |
| Host key | The server's SHA-256 host-key fingerprint, fetched and confirmed in the form (see [Host key](#host-key)) |

The password, the private key and the passphrase are stored in D1 encrypted (AES-256-GCM under
a key derived from `APP_SECRET`) and never appear in logs, API responses or error messages. The
host-key fingerprint is not a secret; it is shown in the form and in a failed connection test.

## What should work

Any SSH server with the SFTP subsystem (SFTP version 3) that is reachable from the internet and
allows the algorithms listed below: for example OpenSSH (its default settings allow them),
Hetzner Storage Box, rsync.net or SFTPGo. Hetzner Storage Box (port 23) and rsync.net have
presets in the form, with their guides in
[Hetzner Storage Box (SFTP)](../providers.md#hetzner_box) and
[rsync.net](../providers.md#rsync_net). None of these named servers has been tried yet; one
hosted test server (not confirmed to be OpenSSH) has (see the status above).

## What cannot work, and why

- **A server on a private network, on localhost, or behind Cloudflare's proxy.** The Worker runs
  on Cloudflare, and `connect()` cannot reach private, loopback or Cloudflare addresses. A NAS on
  your home network needs a public address or a port forwarded to it. The app refuses these
  hosts when a remote is saved, and again before every connection:
  - a fixed list of private, loopback, link-local, CGNAT, multicast, documentation and other
    special-purpose IPv4 and IPv6 ranges, in any spelling (`::ffff:127.0.0.1`, decimal, octal or hex IPv4
    forms are refused too);
  - the NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`), 6to4 (`2002::/16`) and Teredo (`2001::/32`)
    prefixes, whole, because each reaches an IPv4 host through a relay;
  - Cloudflare's own addresses. The list is a **snapshot** of
    <https://www.cloudflare.com/ips-v4> and <https://www.cloudflare.com/ips-v6> taken on
    2026-11-12 (`src/providers/host-rules.ts`); a range Cloudflare adds later is not refused
    there, but `connect()` still fails;
  - local names: `localhost`, `*.localhost`, `*.local`, `*.internal`, `*.lan`, `*.home.arpa` and
    any name without a dot, and names with `_` in a label or ending in a dot.

  The same rules (all but the Cloudflare ranges) apply to S3 endpoints and WebDAV addresses.
  Unusual ranges outside that list are not checked by the app; the platform refuses them at
  `connect()`.

  A host **name** that resolves to a private or Cloudflare-proxied address cannot be checked in
  advance: the connection then fails with "the server could not be reached — Workers cannot
  connect to private, local or Cloudflare-proxied addresses".
- **A server that allows only AES-GCM, chacha20-poly1305 or curve25519.** The app offers only:

  | Kind | Offered |
  | --- | --- |
  | Ciphers | `aes128-ctr`, `aes256-ctr` |
  | MACs | `hmac-sha2-256-etm@openssh.com`, `hmac-sha2-512-etm@openssh.com`, `hmac-sha2-256` |
  | Key exchange | `ecdh-sha2-nistp521`, `ecdh-sha2-nistp384`, `diffie-hellman-group14-sha256`, `diffie-hellman-group16-sha512`, `ecdh-sha2-nistp256` |
  | Host keys | `ecdsa-sha2-nistp521`, `ecdsa-sha2-nistp384`, `rsa-sha2-512`, `rsa-sha2-256`, `ssh-ed25519`, `ecdsa-sha2-nistp256` |

  The app asks for them in the order of the table: first the P-521 and P-384 curves, then the
  Diffie-Hellman groups 14 and 16 (key exchange) or RSA (host keys), and last the 256-bit curves
  (P-256, and Ed25519 for host keys), which are kept for servers that have nothing else. The
  order follows a reading of the NSA's advisory of 2026-12-02 that treats 256-bit curves as the
  weaker choice; it is not the usual ranking by estimated strength (a 2048-bit group ahead of
  P-256). A saved remote asks for its own host key's type first (see [Host key](#host-key)).

  **What a Diffie-Hellman key exchange costs.** Measured on a deployed Worker (2026-12-18, one
  sample each), one **Fetch host key** used about 10 ms of the Worker's CPU time with
  `diffie-hellman-group14-sha256` and about 43 ms with `diffie-hellman-group16-sha512`; the
  whole fetch took about 1 second with either. A fetch stops before the last calculation of the
  exchange, so a full connection costs more; that was not measured. A run opens a new connection
  for each step. Beside the CPU time of the SSH encryption itself (see [Cost](#cost)) this is
  small. The app asks for group 14 before group 16 because it costs less.

  AES-GCM is broken in workerd today ([workerd#8123](https://github.com/cloudflare/workerd/issues/8123)),
  chacha20-poly1305 needs a WebAssembly module that a Worker cannot compile at run time, and
  curve25519 key exchange is off. Such a server answers "no encryption method in common". On an
  OpenSSH server, `sudo sshd -T | grep -Ei '^(ciphers|macs|kexalgorithms)'` prints what it
  allows (the `Ciphers`, `MACs` and `KexAlgorithms` lines of `sshd_config`); at least one name of
  each kind above must be in its lists.

  Current OpenSSH no longer enables `diffie-hellman-group14-sha256` or
  `diffie-hellman-group16-sha512` by default (they are still supported): its default
  `KexAlgorithms` are `mlkem768x25519-sha256`, `sntrup761x25519-sha512`, `curve25519-sha256`,
  `ecdh-sha2-nistp256`, `ecdh-sha2-nistp384` and `ecdh-sha2-nistp521`
  ([sshd_config(5)](https://man.openbsd.org/sshd_config), read 2026-11-16). On a default OpenSSH
  server the only key exchanges this app has in common are therefore
  `ecdh-sha2-nistp256/384/521`, and with those defaults the key exchange is
  `ecdh-sha2-nistp521`. A server hardened to allow only curve25519, sntrup761 or mlkem key
  exchange cannot be used; keep one `ecdh-sha2-nistp*` entry in its `KexAlgorithms`, preferably
  `ecdh-sha2-nistp521` or `ecdh-sha2-nistp384`.

  **No post-quantum key exchange.** The SSH library the app uses has no ML-KEM or sntrup761 key
  exchange (`mlkem768x25519-sha256`, `sntrup761x25519-sha512`; checked 2026-12-15), so an SFTP
  connection is protected by classical key exchange only. Someone who records the traffic and
  later breaks that exchange could read what the connection carried: the login password, and
  files a job copies without encryption. Files the app encrypted stay protected by their own
  encryption, which is symmetric.
- **Port 25.** Cloudflare does not allow outbound connections to it.
- **Login methods other than one password or one key:** keyboard-interactive, two-factor
  prompts, an SSH agent, a jump host or a certificate are not available. A server that demands
  a password change at login is refused (no new password is ever sent).
- **Names that are not valid UTF-8.** Names are read as UTF-8; a file or folder whose name is
  in another encoding is listed with `�` (U+FFFD), cannot be opened under that name and fails
  (`not copied: the source has no file under this name — the name holds U+FFFD …`). Rename it on
  the server.
- **Names with `\` on an SFTP destination**, with plain names: a server on Windows may take `\`
  for a folder separator, so such a file fails (`not copied: the name contains \ and this
  destination cannot hold it in a name …`). SFTP remotes have no
  **Encode special names** option and no name substitutes (see
  [Encode special names](../limits.md#encode-special-names)); use encrypted names or rename
  the file.
- **Names over 255 bytes** (UTF-8) fail on an SFTP destination with plain names. Encrypted names
  grow to about 1.6 times their length plus 45 characters, so an encrypted name over 255
  characters (a name over 131 bytes) is stored as nested folders named `0…` ending in an entry
  named `1…`, each at most 143 characters; the app and the offline tool read them as one name
  (see [Long encrypted names](../limits.md#long-encrypted-names)). This is covered by automated tests only, not yet run on a real SFTP server.
- **Names that differ only in case or Unicode form** with plain names: a server on macOS or
  Windows may treat `Report.txt` and `report.txt` as one file. The app copies one of two such
  files (the one the job already backed up; when none or both were, the path that sorts first by
  code point) and fails the other with `not copied: the name differs only in upper/lower case
  from “…” in the same folder …` (or `… only in Unicode form …`), so neither overwrites the
  other. The app cannot tell whether a server keeps such names apart, so this holds for every
  SFTP destination: of a pair that a case-sensitive server holds as two files, one is copied
  and the other fails.
- **Names that differ in the dots or spaces at their end** (`report.txt.` and `report.txt`) are
  one file on a server on Windows. The app cannot tell which system a server runs, so on every
  SFTP destination with plain names it copies one and fails the other with `not copied: the
  name differs in the dots or spaces at its end from “…” …`.
- **That other name may be a copy the job still holds**, of a file deleted or renamed at the
  source: plain-name jobs here make no mirror deletions, so its record stays. Rename the file
  that fails; renaming or deleting the other at the source does not free the name.
- **A server without `posix-rename@openssh.com` that answers a rename onto an existing file with
  `FILE_ALREADY_EXISTS` (status 11)** instead of `FAILURE` (status 4). The rename-aside sequence
  (below) starts only after a `FAILURE`, so on such a server every file that replaces an
  existing one fails. OpenSSH is not affected (it has `posix-rename`).

## Setting up

**Use an account only this app uses**, limited to one folder. On an OpenSSH server you control,
for example (user `storagerelay`, folder `/srv/sftp/storagerelay/backups`):

```
# /etc/ssh/sshd_config
Match User storagerelay
    ChrootDirectory /srv/sftp/storagerelay
    ForceCommand internal-sftp
    AllowTcpForwarding no
    X11Forwarding no
```

OpenSSH requires the chroot folder (`/srv/sftp/storagerelay`) **and every folder above it** to be
owned by root and not writable by group or others, so give the account a writable folder inside it (`backups`, owned by
`storagerelay`) and enter `/backups` as the remote's **Folder**. Reload `sshd` afterwards. On a
hosted service, use what it offers for the same purpose (a Hetzner Storage Box sub-account, for
example, is limited to one directory).

**Sign in with a password or a private key.** Prefer ECDSA P-384 or P-521, or RSA of 4096
bits. Ed25519, ECDSA P-256 and RSA from 2048 bits are accepted. Key types the app accepts:

| Key | Accepted |
| --- | --- |
| ed25519 | yes |
| ECDSA P-256, P-384, P-521 | yes (a key of each of the three sizes logs in end to end in workerd against the test server) |
| RSA, 2048 bits or more | yes, signing with `rsa-sha2-256` or `rsa-sha2-512` only |
| RSA under 2048 bits | refused: "privateKey is of a type this app cannot use" |
| DSA | refused, the same way |

Paste the whole key file, `BEGIN` and `END` lines included, in the OpenSSH format
(`BEGIN OPENSSH PRIVATE KEY`) or PEM. A passphrase is optional; with one, the key and its
passphrase are one secret: a new key replaces both, and the passphrase is never sent without
the key. A key that does not parse, or that the Worker cannot sign with, is refused when the
remote is saved, before any connection.

To make a key for the app: `ssh-keygen -t ecdsa -b 384 -f storagerelay_sftp -C storagerelay`
(or an RSA key of 4096 bits: `ssh-keygen -t rsa -b 4096 -f storagerelay_sftp -C storagerelay`),
then append `storagerelay_sftp.pub` to the account's `~/.ssh/authorized_keys` and paste the
private file `storagerelay_sftp` into the form.

**RSA keys and old servers.** The app never signs with SHA-1 (`ssh-rsa`). A server that does
not announce `server-sig-algs` makes the SSH library fall back to SHA-1, which the app refuses,
so the login fails with "no encryption method in common". Use an ECDSA key there.

## Host key

The **host key** is the server's own SSH key; its **fingerprint** is `SHA256:` followed by 43
characters, as `ssh-keygen -lf` prints it. The app pins it: every connection checks that the
server shows exactly this key **before** the password or key is sent, and refuses any other.

In the form, **Fetch host key** connects once (no login) and shows the key type and the full
fingerprint. That answer comes from whoever answered on the network, before the server has
proved anything, so **compare it out of band** before you tick "I compared the fingerprint and
it matches":

- on the server: `ssh-keygen -lf /etc/ssh/ssh_host_ecdsa_key.pub` (use the file for the key
  type shown: `ssh_host_rsa_key.pub`, `ssh_host_ed25519_key.pub`);
- from a computer you trust: `ssh-keyscan -p <port> <host> | ssh-keygen -lf -`, and compare
  the line for the same key type;
- or ask the service's administrator or documentation.

If they differ, do not save: the connection may be intercepted. Saving needs a fetched,
confirmed key for the current host and port. Once saved, the first real connection also checks
that the server holds that key (its signature).

A server can hold one key of each type. **Fetch host key** on a new remote asks for an ECDSA
P-521 or P-384 key first, then RSA, then Ed25519 and P-256; the type is saved with the
fingerprint, and every connection asks for that type first. For an RSA key the form shows its
size and warns under 2048 bits; the app sets no minimum.

**Editing a remote.** Fetching again on an edit shows "Matches the saved key", or the warning
"This is NOT the key saved with this remote. Only continue if you changed the server's key
yourself." with a **Keep the saved key** button that restores the pin. Fetching again asks for
the saved key's type first, so the warning means the server did not show the saved key: that
key was replaced or removed, or someone is intercepting the connection. **Use the server's
strongest key** asks in the order above and shows the key for you to compare; confirming it
replaces the saved one and needs the password or key again. A key of the saved type with
another fingerprint always gets the warning, and so does any other key it shows after **Fetch
host key** (on an edit, **Fetch again**) was pressed in the same form, even if that fetch got no
answer. Changing the host, the port or the host key needs the password or key entered again
(the API refuses to carry a saved secret to a different server); the form also asks for it
again when the user changes.

**"The host key changed".** When a server shows another key, the run stops at once with
"the SFTP server's host key changed — nothing was sent; check the server, then edit the remote
and confirm the new key", after that one refused connection and with no item failed; the run
does not connect again, not even to clean up (a large file's partial upload stays as an
`.ecs-tmp-*` file until the next run that can log in removes it). **Test** shows the key
the server now presents. Only if you changed the server's key yourself (a reinstall, a new
server), edit the remote, fetch the key, compare it as above, confirm it and enter the password
or key again. If you did not change it, do not fetch or confirm a new key: someone may be
intercepting the connection.

For a remote added from a settings file, **Fetch host key** asks first for the key type the file
names (Ed25519 first when the file names none), and **Use the server's strongest key** is shown
beside it.

## Login failures end the run

A failed login ends the run after **one** connection; it is never retried, because a retry would
send the credentials again (account lockouts, blocked addresses). That covers a wrong password
or key, a server that closes the connection or stops answering during the login (also a
network drop at that moment), a demand to change the password, no algorithm in common, and a
host that may not be dialled. The run's error is "source refused access — reconnect the remote"
(or "destination …", naming the remote that refused) for a refused login and "the run stopped: the … step failed (NoCommonAlgorithm)" (or
`HostNotAllowed`) otherwise. A connection that cannot be opened at all, or that drops after
the login, is retried as usual.

## How files are written

- **Temporary file, then rename.** A file is written to a temporary name beside its target,
  `.ecs-tmp-<8 hex>-<16 hex>`, and renamed into place. The scan ignores names of exactly that
  form. A large file is uploaded in parts: each part is written at its byte offset into one
  temporary file (`(n − 1) × part size`), a retried part rewrites the same range, and the file
  is renamed into place once the temporary file has exactly the expected size.
- **A server that takes whole files only.** Some hosted servers (seen on one that keeps files
  in object storage) accept a file written in one go but answer "not supported" to the parted
  path: creating the empty temporary file, or reopening it to write a part at its offset. A file larger
  than the job's part size then fails with `does not accept a file uploaded in parts
  (PartsBeginUnsupported)` or `(PartWriteUnsupported)`; smaller files are unaffected. Edit the
  remote and turn on **This server takes whole files only** (under the folder). The app never
  turns it on by itself, and refuses to change it while a job that uses the remote is running.
  With it on:

  - every file is sent in one write to its temporary name and renamed into place, whatever the
    job's part size (the job form says the part size is not used);
  - a file is at most **2 GiB as stored** (with encryption, the encrypted file, a little larger
    than the file itself; a decrypt job counts the restored file). A larger file fails with
    `larger than this SFTP server can take in one write (2 GiB)` before it is read from the
    source (a decrypt job reads only its header first; a Google document is exported first, as
    its size is known only then) and before anything is sent; back it
    up to another destination or exclude it. The bound is CPU time: see "Cost" below;
  - a write that is interrupted (a dropped connection, a step that is tried again) starts the
    file again from its first byte; a file alone in its step that is not finished within 50
    minutes on two tries in one run fails with `was not finished within the time one step may
    run (50 minutes)`, and the next run tries again. A 2 GiB file needs about 0.7 MiB/s
    between the two storages;
  - the run's progress counts such a file when it is in place: a large file shows no progress
    while it is sent;
  - a cancel cannot interrupt a write. The run shows **Cancelling** until the write ends; the
    file is then put in place and counted as copied, the previous copy is kept as a version
    when versions are on, and no temporary file is left.

  Measured on a deployed Worker (2026-12-07): 2 GiB between two folders of an OpenSSH server,
  encrypted, in about 8 minutes (about 4.2 MiB/s); 300 MiB to a hosted SFTP service in about a
  minute.
- **Atomic replace with `posix-rename@openssh.com`** (OpenSSH has it): one rename replaces the
  old file.
- **Without it, the rename-aside sequence:** the old file is renamed to a temporary name beside
  it, the new file is renamed into place, and the old one is removed. If the second rename
  fails, the old file is renamed back (on a fresh connection when the connection was lost). One
  complete copy is reachable at every moment; the app never removes the target before the
  rename. **Test** says so for such a server: "this server has no atomic rename: while a file
  is replaced, the old copy sits under a temporary name for a moment".
- **What an interruption can leave behind** (rare):
  - a put-back that cannot reach the server leaves the old file under the temporary name and
    the target empty until the step's retry puts the new file there;
  - a first rename (old file → temporary name) that timed out but still ran late on a slow
    server leaves the old copy under the temporary name; the retry then puts the new file in
    place, and the old copy stays as a leftover with no version kept for it.
  In both cases the content is not lost, but the old copy is only reachable under the
  `.ecs-tmp-…` name.
- **A lost answer to the final rename.** If the rename of a large file landed but its answer was
  lost, the file fails with "the destination no longer has this upload (it may have completed
  without being recorded) — the next run uploads the file again". The file is in place; the next
  run uploads it again and, with versions on, keeps the copy that is there as one redundant
  version. No data is lost.
- **Leftover `.ecs-tmp-*` files.** Removing temporary files is best effort: a run that is
  cancelled or crashes, or whose clean-up meets a dropped connection, can leave one, and a run
  ended by a changed host key or a refused login leaves a large file's partial upload on
  purpose (it does not connect again to remove it); the next run of the job that can log in
  removes the ones it knows. A file that failed while its clean-up could not reach the server
  keeps the record of its upload for that run, for the job's next 4 runs. A leftover can be a
  half-written upload, or (after an interrupted rename-aside) the **previous complete copy** of
  a file. Look at it before deleting it, and delete only while no run of the job is active. The
  offline CLI's `restore` reports such a file and does not restore it; **Leftover temporary
  uploads** under
  [Recovering a backup without the app](../recovery.md)
  shows how to open one by hand.

## Previous versions and mirror deletions

- **Previous versions** are renames on the server, into `.ecs-versions/<path as stored>/<run
  time>` inside the job's destination folder: no copy, no bytes through the Worker. The app never
  uses a server-side copy on SFTP.
- **Mirror deletions need encrypted names**, as on WebDAV: SFTP servers on macOS or Windows may
  treat `Report.txt` and `report.txt` as one file, so the app refuses to save mirror with plain
  names onto an SFTP destination. Mirror with encrypted names works.

## Browsing and verifying

Browse, downloads and verify only list, stat and read; they never write, rename or remove, so an
account that may only read the folder is enough for them (jobs need write access). Each listing,
inspection or download request opens its own SSH connection and closes it when it is done (a
download when its body ends, fails or is cancelled); a verify step uses one connection, closed at
the end of the step. SFTP has no paging and no checksum, so each "Load more" in Browse lists the
whole folder again, and a file replaced between the download link and the download is not refused
up front: an encrypted file then fails while it streams, and a plain file replaced by another of
the same size is sent as it is now. A wrong host key or a refused login ends a verify run at once,
as it ends a backup run. **A full verify reads every byte** of the backup over SSH, at the CPU
cost below.

## Symbolic links and special files

On an SFTP source:

- a link to a **file** is copied as that file (its target's content, size and time);
- a link to a **folder**, a **broken** link and a **special file** (socket, device, FIFO) are
  **skipped and counted**: each is a skipped item, the run gets one warning, "skipped N links or
  special files", and the run still ends "Succeeded". They are never followed, never fail the
  run, do not count as an incomplete scan, and mirror never deletes the backed-up copies under
  such a path, even when the job's include or exclude patterns leave the link itself out.

## Integrity

SFTP gives no checksum. The app checks every write's byte count and the temporary file's size
before the rename; corruption is detected by the authenticated encryption (AES-GCM) when a
backup is restored. A file read from SFTP has a size and a modification time only, which is
never strong enough to prove it unchanged: a large file read from SFTP restarts from its first
part after an interruption (as on WebDAV), and three restarts fail it.

## Connections, timeouts and limits

- One SSH connection per remote per Workflow step, shared by all its files and closed at the end
  of the step. Each step connects again (a handful of round trips).
- Connecting and logging in must finish within 20 s; a control request within 60 s; a transfer
  fails only after 120 s with no answer from the server at all, however slow the link.
- Reads and writes go in 32 KiB requests, at most 64 in flight per file.
- One folder's listing is capped at 32 MiB (name bytes plus 64 bytes per name); a larger folder
  fails with `sftp list response is too large`. A run's scan lists up to 4 folders at the same
  time on the step's one connection; a scan step that is retried lists one at a time.
- A batch reads up to 6 files of at most 4 MiB at once from SFTP and writes up to 4 at once to
  it, on the step's one connection (see [How long a run takes](../using.md#how-long-a-run-takes));
  files copied at the same time into one new folder share each level's `MKDIR`. Larger files go
  **Parallel transfers** at a time.
- Measured on 2026-12-18, one OpenSSH 9.2 server to Cloudflare R2, 2,000 small files a run:
  about 69 files a minute reading 4 at once (three runs), about 91 reading 6 (one run), with no
  retry and no lost connection.
- Names up to 255 bytes; paths up to 4096 bytes including the remote's folder.

## Cost

SSH encryption costs CPU time on top of the app's own: about **10–12 ms per MiB on each SFTP
side**, measured locally. By that local figure, a default 256 MiB part costs about 3 s of CPU
with SFTP on one side and about 6 s with SFTP on both sides; a 1 GiB part or batch about 12 s
and 25 s.

On a deployed Worker (2026-12-07), a file written whole with SFTP as both source and
destination, encrypted, used about **39 to 55 ms of CPU per MiB** in all (both SSH sides and the
encryption; the figure varied between runs): 78,962 ms for a 2 GiB file. A step may use at most
5 minutes (300,000 ms) of CPU, so a whole write on a remote set to take whole files only is
limited to 2 GiB, under half of it even at 55 ms per MiB. A step that runs out of CPU is run
again by the platform, which would send the file from its first byte each time.

## Error messages

| Message | Meaning |
| --- | --- |
| `host must be a public address — a Worker cannot reach private, local or loopback hosts` | A refused host (see above) |
| `host must not be a Cloudflare address — a Worker cannot connect to Cloudflare's own network` | An address in Cloudflare's ranges |
| `port must not be 25 — a Worker cannot connect to port 25` | |
| `hostKeySha256 is required — fetch the server's host key and confirm it` | Saving without a confirmed host key |
| `hostKeyType is not a host key type — fetch the server's host key again` | A request sent straight to the API that names a host-key type other than `ssh-ed25519`, `ecdsa-sha2-nistp256`, `ecdsa-sha2-nistp384`, `ecdsa-sha2-nistp521` or `ssh-rsa`; the form never sends one |
| `savedType is not a host key type` | A host-key fetch sent straight to the API that names a saved key type the app does not know; the form never sends one |
| `the server could not be reached — Workers cannot connect to private, local or Cloudflare-proxied addresses` | No connection: down, firewalled, or a name that resolves to a refused address |
| `the server closed the connection before showing its host key — check that the host and port are an SSH server's` | Fetching the host key from something that is not an SSH server |
| `no encryption method in common: …` | See the algorithm list above |
| `the server rejected the user name, password or key` | **Test** after a refused login |
| `the server's host key is not the one saved with this remote (it now presents SHA256:…) — …` | **Test** against a server whose key changed |
| `the server accepted the login, then stopped answering — try again later` | **Test** when the server went silent after the login |
| `the folder was not found — check the folder` / `the folder setting names a file` | The **Folder** field |
| `skipped: a link to a folder, a broken link, a shortcut or a special file — …` | A skipped link (item error) |
| `not copied: the destination refused access to this file or folder …` (or `the source …`) | The server answered `PermissionDenied` for the file or a folder on its path (item error) |
| `not copied this time: the destination no longer has the folder or the upload this file was going to …` | The server answered `NoSuchFile` while the file was written: a folder on its path was removed during the run (item error) |
| `not copied this time: every try met a temporary error (ConnectionLost) …` | The connection kept dropping through every retry; the next run tries again (item error) |
| `not copied: this SFTP server does not accept a file uploaded in parts (PartsBeginUnsupported) …` (or `PartWriteUnsupported`) | The server refused the parted upload of a file larger than the job's part size; edit the remote and turn on **This server takes whole files only** (item error, see "How files are written") |
| `not copied: the file is larger than this SFTP server can take in one write (2 GiB) …` | The remote has **This server takes whole files only** on and the file, as stored, is over 2 GiB; nothing was sent (item error, see "How files are written") |
| `not copied: the file was not finished within the time one step may run (50 minutes) — it is sent in one write, which cannot be resumed. Use a faster link, or a destination that takes a large file in parts. …` | The remote takes whole files only, and a file alone in its step was not finished within 50 minutes on two tries of one run (item error; the next run tries again) |
| `not copied: the file was not finished within the time one step may run (50 minutes) — it is sent in one write, which cannot be resumed. Lower the job's part size (Advanced settings) below this file's size …` | The option is off and a file at most the job's part size, alone in its step, was not finished within 50 minutes on two tries; a smaller part size sends it in parts (item error) |
| `not copied: the destination answered with an error the app has no advice for (SftpFailure) …` (or `the source …`, `Unsupported`) | Any other SFTP status; the server's own text is never shown (item error) |
| `This SFTP server's host key changed since it was saved, so the app does not connect. Check the key on the Remotes page.` | Browse, when the server presents another key than the one saved (the folder picker shows `the SFTP server's host key changed — nothing was sent; …`) |
