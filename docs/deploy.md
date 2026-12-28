# Deploy and protect with Cloudflare Access

Part of the StorageRelay documentation: back to the [README](../README.md).

- [Requirements](#requirements)
- [Your encryption key](#your-encryption-key)
- [Deploy](#deploy)
  - [With the Deploy to Cloudflare button](#with-the-deploy-to-cloudflare-button)
  - [Manually, from your computer](#manually-from-your-computer)
- [Protect it with Cloudflare Access](#protect-it-with-cloudflare-access)
  - [If you deployed v0.1.0](#if-you-deployed-v010)
  - [One user](#one-user)
  - [If you add a custom domain or a route](#if-you-add-a-custom-domain-or-a-route)

## Requirements

- A Cloudflare account on the **Workers Paid** plan (5 USD a month). The free
  plan's CPU limit (10 ms per request) is far too small for encryption.
- Cloudflare **Zero Trust** (the free tier is enough) for Cloudflare Access,
  which, with the one allowed address (`ALLOWED_EMAILS`), is what keeps
  everyone but you out. You can turn it on, on the Deploy page.
- Storage to back up from and to: any S3-compatible service (Amazon S3,
  Cloudflare R2, Backblaze B2, Wasabi, DigitalOcean Spaces, Hetzner Object
  Storage, IDrive e2, OVHcloud Object Storage, MinIO), WebDAV server
  (Nextcloud, ownCloud, Hetzner Storage Box, Koofr, Fastmail Files,
  InfiniCLOUD, Yandex Disk) or SFTP server (Hetzner Storage Box, rsync.net or
  any other) reachable from the internet, or a Google Drive, OneDrive,
  Dropbox or pCloud account (you register a free OAuth app for it in your own
  Google Cloud project, Microsoft Entra tenant or Dropbox App Console, or
  request one in pCloud's My Apps, where pCloud approves it by hand).
  Every storage type is in beta, and few have run on a real account: see
  [What has been tested](tested.md#what-has-been-tested) and the
  [provider guides](providers.md).
- For the manual deploy and local preview: Node.js 22 or later, and git.
- To check a release's signature (a manual deploy, or an update): `gpg`. On
  macOS, install it with `brew install gnupg`; most Linux distributions include
  it, and on Windows Git Bash has it. <!-- signing: gpg -->
- To create your encryption key and the app's other secret: `openssl`. macOS
  and Linux include it; on
  Windows, use Git Bash, which comes with Git for Windows.
- Optional, for [email notifications](notifications.md#email-notifications): a domain on your
  Cloudflare account, with Email Routing on (to your own address) or onboarded
  under Email Sending (to any address).

## Your encryption key

The app encrypts with `MASTER_KEY`, 32 random bytes in base64. You create it
yourself, once:

```sh
openssl rand -base64 32
```

- **Never make the key from a password or a phrase**, and never type one by
  hand: use the command above. Every encrypted file's header carries the key's
  fingerprint, and the fingerprint lets anyone who can read your storage test
  guesses of a key made from words offline, as fast as they can compute
  SHA-256. For 32 random bytes that is hopeless; for a phrase it is not.
- **Save it somewhere safe before you deploy**, for example in your password
  manager. Without it your backups cannot be decrypted, by you or by anyone
  else. The app stores it as a Worker secret and never shows it again; nobody
  can recover it for you.
- The app's **Settings** page shows the key's **fingerprint** (16 hex
  characters); so do the Setup checklist and the Jobs page. Write it down next
  to the key: it tells you which key belongs to which backup. The offline CLI prints the same fingerprint
  (`storagerelay fingerprint --key-file key.txt`).
- Changing `MASTER_KEY` later makes the app unable to read the backups it
  made with the old key (the offline CLI with the old key still can). Encrypt
  jobs notice the change: the next run reads the header of every unchanged
  file (96 bytes each) and uploads again, under the new key, every file the
  new key cannot open, so expect that run to re-upload the whole backup.

The second secret, `APP_SECRET`, is generated the same way (use a different
value). It encrypts the storage credentials the app keeps in its database. It
is not needed to restore a backup, but if you change it you have to enter every
remote's credentials again.

**Values the app refuses.** The app does not work with a `MASTER_KEY` that is
the published example key of [docs/FORMAT.md](FORMAT.md) or whose 32
bytes are all equal (32 zero bytes, for example), nor with an `APP_SECRET` equal to
`MASTER_KEY`. After you sign in, every request that needs the keys is refused
(503 `setup_required`) with a sentence that names the problem; the public
"Setup required" page never says it (it would tell anyone which value you
used). There is no switch to override it. If yours are refused, when you first
deploy or after you change a secret:

- **`MASTER_KEY` refused** (the example key, or all bytes equal): set a new
  random `MASTER_KEY`, and **keep the old one**: the backups made under it can
  still be decrypted with it by the
  [offline CLI](recovery.md#recovering-a-backup-without-the-app). Then delete the old
  copies, or run the jobs again: the next run of an encrypt job copies
  everything again under the new key (see the point above on changing
  `MASTER_KEY`).
- **`MASTER_KEY` equal to `APP_SECRET`**: change **`APP_SECRET`**, not
  `MASTER_KEY` (a new master key would leave your backups unreadable by the
  app), then enter every remote's credentials again, or **Reconnect** a Google
  Drive, OneDrive, Dropbox or pCloud remote: the stored credentials are sealed under
  `APP_SECRET`.
- **Finish or cancel running transfers before you update.** A run cancelled
  while the keys are refused skips its clean-up at the storage, so temporary
  files or open multipart uploads may stay behind.

## Deploy

Run one copy of StorageRelay in each Cloudflare account. A second copy takes over the first
copy's background runs, unless you give it another workflow name in `wrangler.jsonc`.

### With the Deploy to Cloudflare button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/idhamsy/StorageRelay)

1. Click the button and sign in to Cloudflare. It creates a copy of this
   repository in your GitHub (or GitLab) account (a new repository, not a
   GitHub fork) and sets up Workers Builds, which redeploys the app whenever
   that copy changes. Workers Builds runs `npm run build` and then
   `npm run deploy`, which builds once more; that is only slower. The button
   copies this repository's `main` branch, which holds only released commits.
2. It creates the D1 database for you (it replaces the placeholder
   `database_id` in `wrangler.jsonc` with the new database's id).
3. It asks for three values. `MASTER_KEY` and `APP_SECRET`: generate each with
   `openssl rand -base64 32` and **save `MASTER_KEY`** (see above).
   `ALLOWED_EMAILS`: the email address you sign in to Cloudflare with; only
   that address gets into the app.
4. Turn **Enable Preview builds** off: the app has no use for preview
   deployments.
5. Turn on **Protect with Cloudflare Access**, set its scope to **All
   traffic** (it starts on "Previews only", which leaves the app itself without
   Access) and choose the policy **Cloudflare account**.
6. Deploy. When the build has finished, open the Worker's URL: Access asks you
   to sign in, and then the app's **Setup** checklist appears.

If you see "Setup required" instead, the page says what is missing and how to
add it; see [Protect it with Cloudflare Access](#protect-it-with-cloudflare-access)
below.

**Updates:** your copy is not linked to this repository, so pull new releases
into it yourself, then push; Workers Builds redeploys on the push. Clone your
copy (whatever you named it), and inside its folder run once:

```sh
git remote add upstream https://github.com/idhamsy/StorageRelay.git
```

<!-- signing: gpg -->
Also once, import the maintainer's public key, which checks the release tags
(it is the key published on the maintainer's GitHub account; see
[Verifying a release](SECURITY.md#verifying-a-release)):

<!-- signing: gpg -->
```sh
curl -fsSL https://github.com/idhamsy.gpg | gpg --import
```

Then, for each update, in your copy's folder, in three steps. Before your first
update there is also a one-time step, after the first of the three. Replace
`v0.1.1` by the release you are moving to (the
[releases page](https://github.com/idhamsy/StorageRelay/releases) and
[CHANGELOG.md](../CHANGELOG.md) list them).

First, fetch the release and check its signature:

<!-- signing: gpg -->
```sh
git fetch upstream --tags
git tag -v v0.1.1
```

<!-- signing: gpg -->
`git tag -v` must report a good signature from the maintainer's key. **If it
does not** (no signature, a bad one, or a key you did not import), **stop: do
not merge and do not push.** A good signature proves that the tag and the
maintainer's GitHub account agree.

**Before your first update only**, connect your copy to this repository's
history. The button gave your copy a single commit of its own, so without this
step `git merge` stops with "refusing to merge unrelated histories".

Use the release your copy was made from, here `v0.1.0`: before your first
update, `src/version.ts` in your copy names it. Never name a newer release:
this step takes none of its changes, so your copy would miss them.

Check the signature of that release too:

<!-- signing: gpg -->
```sh
git tag -v v0.1.0
```

Only if the signature is good, run the merge. It joins the two histories and
keeps every file of your copy as it is:

```sh
git merge -s ours --allow-unrelated-histories v0.1.0
```

Second, read what changed (`git log -p HEAD..v0.1.1` shows the full changes):
the Worker holds your `MASTER_KEY`, and whatever you push is deployed with
access to it.

```sh
git log --oneline HEAD..v0.1.1
```

Third, only then, merge:

```sh
git merge v0.1.1
```

The button leaves `.github/workflows/ci.yml` out of your copy. When a release
changes that file, as v0.1.1 does, `git merge` reports a conflict on it. Keep
it out and finish the merge:

```sh
git rm .github/workflows/ci.yml
git commit
```

Then push:

```sh
git push
```

After the merge, apart from changes you made yourself, your copy differs from
the release only in its Worker name (`wrangler.jsonc`, `package.json`), its
`database_id` and that missing file.

Your copy's `wrangler.jsonc` holds your real `database_id` (and
`"workers_dev": false` if you added it): if `git merge` reports a conflict on
those lines, keep your version of them. Secrets, the database, the Access variables and
`ALLOWED_EMAILS` are kept.

An update's Worker can need its database migration in place first. This path
applies migrations before deploying only if the build's deploy command is
`npm run deploy` (which migrates, then deploys); if your Workers Builds deploy
command is different, apply the migrations first
(`npx wrangler d1 migrations apply DB --remote`).

Updating a copy this way has run on a real account; an update with a new database migration has not.

Push an update while no run is active, for the reasons given under
the manual path's update steps below.

### Manually, from your computer

Get the release and check its signature first (replace `v0.1.1` by the newest
release, see [CHANGELOG.md](../CHANGELOG.md)). The first line imports the
maintainer's public key, once (see
[Verifying a release](SECURITY.md#verifying-a-release)):

<!-- signing: gpg -->
```sh
curl -fsSL https://github.com/idhamsy.gpg | gpg --import
git clone --branch v0.1.1 https://github.com/idhamsy/StorageRelay.git
cd StorageRelay
git tag -v v0.1.1
```

<!-- signing: gpg -->
`git tag -v` must report a good signature from the maintainer's key. **If it
does not, stop: do not build or deploy that copy.**

Then:

```sh
git switch -c deploy
npm ci
npx wrangler login
```

`--branch v0.1.1` checked out that release's tag; `git switch -c deploy` gives
your own changes a branch to live on.

1. Create the database and write its id into `wrangler.jsonc`:

   ```sh
   npx wrangler d1 create storagerelay --binding DB
   ```

   `--binding DB` makes Wrangler put the new `database_id` into the existing
   `DB` entry of `wrangler.jsonc` without asking. Check that the
   `00000000-0000-0000-0000-000000000000` placeholder is gone; if it is still
   there, replace it with the `database_id` the command printed. Then commit
   the change (`git commit -am "Use my D1 database"`) so later updates can
   merge.

2. Build, create the database tables and deploy:

   ```sh
   npm run deploy
   ```

   This runs `npm run build`, applies the migrations in `migrations/` to the
   database (`wrangler d1 migrations apply DB --remote`) and runs
   `wrangler deploy`. When it asks "About to apply N migration(s)… continue?",
   answer `y`. It prints the Worker's URL, like
   `https://storagerelay.<your-subdomain>.workers.dev`.

3. Add the three secrets. Each command asks for a value. For `MASTER_KEY` and
   `APP_SECRET`, paste a fresh `openssl rand -base64 32` each, and **save
   `MASTER_KEY`** first. For `ALLOWED_EMAILS`, type the email address you sign
   in to Cloudflare with.

   ```sh
   npx wrangler secret put MASTER_KEY
   npx wrangler secret put APP_SECRET
   npx wrangler secret put ALLOWED_EMAILS
   ```

4. [Protect it with Cloudflare Access](#protect-it-with-cloudflare-access): the app
   shows "Setup required" until Access is on and all three values are set.

To update later, in the same folder (replace `v0.1.1` by the release you are
moving to), the same three steps. A manual install already shares this
repository's history, so skip the button copy's one-time step.

First, fetch and check the signature:

<!-- signing: gpg -->
```sh
git fetch origin --tags
git tag -v v0.1.1
```

<!-- signing: gpg -->
If `git tag -v` does not report a good signature from the maintainer's key,
**stop: do not merge or deploy.** Second, read what changed
(`git log -p HEAD..v0.1.1`). Third, only then:

```sh
git merge v0.1.1
```

then `npm ci` and `npm run deploy`. Deploy an update while no run is active
(finish or cancel running transfers first).
A run in progress keeps running the version of the app it started with: a
deploy changes only the runs started after it (a very long run that goes on in
a fresh Workflow instance may take up the new version from there). So an
update that makes runs faster, or fixes how files are copied, does nothing for
a run already going: cancel it and start the job again (the files already
copied are skipped). What still makes "no run active" matter is the database:
a migration changes the one database that the running run's older version
keeps using, and the app's pages and API use the new version at once.
Secrets, the database, the Access variables and `ALLOWED_EMAILS` are kept
(`wrangler.jsonc` sets `keep_vars`, so a deploy does not delete variables set
in the dashboard).

Migrate, then deploy: `npm run deploy` applies the new migrations before it
deploys the new Worker. If you deploy another way, run
`npx wrangler d1 migrations apply DB --remote` first. The
[CHANGELOG.md](../CHANGELOG.md) entry of each release says when an update
needs more than this.

When a release's migration rebuilds a table, also make sure no Connect or
Reconnect is in progress, and take a D1 Time Travel bookmark first
(`npx wrangler d1 time-travel info DB`; write the bookmark down). Restoring it
(`npx wrangler d1 time-travel restore DB --bookmark=<bookmark>`) overwrites
everything written after it.

## Protect it with Cloudflare Access

The app **fails closed**: until Cloudflare Access is on and the app is told
which address may use it (`ALLOWED_EMAILS`), every page shows "Setup required"
and every API call is refused, so nothing is reachable.

Once it is set up, Access asks for your sign-in before any request reaches the
Worker, and the Worker checks that sign-in, and that its address is the allowed
one, on every request as well.

The one exception is `GET` (or `HEAD`) of `/setup.css`, the fixed public
stylesheet of the "Setup required", "Sign-in required" and "Not allowed"
pages: it is served without a sign-in, before and after setup, and nothing else
is.

API requests that another website makes your browser send are refused too:
changes need the app's own origin, and reads that the browser marks as coming
from another site or from a sibling host (another Worker on your
`workers.dev` subdomain, or another subdomain of your custom domain) get
`403 cross_site` ("Request refused: it came from another site"). Using the app
in its own tab is never affected.

The "Setup required" page shows these steps too.

1. In the Cloudflare dashboard, open **Workers & Pages** and select this
   Worker. (If Zero Trust is not set up on your account yet, the dashboard
   first walks you through it; the free plan is enough.)
2. Open the **Security** tab and click **Enable access**.
3. In **Manage Worker access**, set **Scope** to **All traffic**. Not
   "Previews only": that leaves the app itself without Access, so the app shows
   "Setup required".
4. Under **Authentication policy**, choose **Cloudflare account**, then click
   **Apply Access**. Never choose **Email domain** with a public mail domain
   such as `gmail.com` or `outlook.com`: it lets in everyone with an address
   there.
5. If `ALLOWED_EMAILS` is not set yet: open **Settings** > **Variables and
   Secrets**, add a secret named `ALLOWED_EMAILS` with the email address you
   sign in to Cloudflare with, and click **Deploy**.

   Only that address gets in,
   whatever the Access policy allows. If `MASTER_KEY` or `APP_SECRET` is
   missing, add it as a secret too.
6. Open the Worker's URL again in a private browser window. Access asks you to
   sign in, and then the app's **Setup** checklist appears.

**Only the address in `ALLOWED_EMAILS` gets in**, whatever the Access policy
admits (the "Cloudflare account" policy admits every member of your Cloudflare
account). The app trusts the address Access reports, so use only an identity
provider that verifies email addresses.

It holds a whole address, compared without regard to the case of A-Z: no
wildcards, no domains, and **exactly one** address.

A missing or malformed value keeps "Setup required" for everyone, and that page
names the problem; it never shows the value. The problems it names:

- more than one address, with how many it found;
- an empty entry or a trailing comma;
- a `*`;
- a space or an invisible character;
- something that is not a whole address, double quotes, `<…>` or `mailto:`
  included;
- too long.

Someone who signs in through Access with an address other than the allowed one
sees "Not allowed" with the address they signed in with and a sign-out link.

The refusal is recorded in the audit log (at most once per address per hour;
read it with
`npx wrangler d1 execute DB --remote --command "SELECT at, actor FROM audit WHERE action = 'access.refused'"`).

`ALLOWED_EMAILS` may be a secret or a Text variable; the app reads it the same
way. The local preview with `DEV_BYPASS_ACCESS` needs no address (see
[Local preview](development.md#local-preview)).

The Worker does not need to know your Zero Trust team domain or the
application's AUD tag: Cloudflare tells it, with each request, whether Access
checked the request and who signed in.

Protecting the Worker this way covers every address that serves it: its
`workers.dev` address, routes, custom domains and previews, all under one AUD
tag. That is why the app keeps `workers.dev` on by default.

### If you deployed v0.1.0

A deployment made with v0.1.0 has two more variables, `ACCESS_TEAM_DOMAIN` and
`ACCESS_AUD`. While both are set, the app checks Access's signed token against
them on every request, and an update needs no change to your Access set-up.

To use the shorter set-up instead, delete both variables (both, not one: with
only one the app shows "Setup required") and click **Deploy**. Deleting them
also removes the check of your Access application's AUD tag: any Access
application of your account that covers the address then counts.

To go back to v0.1.0 later, both variables must be set again first: v0.1.0 does
not work without them.

To set them, add two variables of type **Text** in the Worker's **Settings** >
**Variables and Secrets**, then click **Deploy**:

- `ACCESS_TEAM_DOMAIN`: your team domain, from **Zero Trust** > **Settings**,
  without `https://` and without a path, for example
  `myteam.cloudflareaccess.com`.
- `ACCESS_AUD`: the **Application Audience (AUD) Tag**, from the application's
  overview in **Zero Trust** > **Access** > **Applications**.

A copy made with the Deploy to Cloudflare button needs a
[one-time step](#with-the-deploy-to-cloudflare-button) before its first update.

### One user

The app has one user. There are no accounts, no roles and no per-person data:
the remotes with their stored credentials and connected Google Drive or
OneDrive accounts, the jobs, the backups and the history belong to the
deployment, not to a person.

Why only one: a second address would see and change all of it, not get
storage of its own. Someone else who wants to use StorageRelay deploys their
own copy, with their own `MASTER_KEY`.

To hand the app to another address, change `ALLOWED_EMAILS` in the Worker's
**Variables and Secrets**, and make sure the Access policy lets the new address
sign in; the new address gets everything that is here.

Click **Deploy** to apply the change. The old address is refused at its next
request. Nothing is copied, split or reset, and the audit log keeps the old
address on what it did.

`MASTER_KEY` does not change, so hand that over too, and consider reconnecting
or removing the storage accounts the new person should not reach. Emails keep
going to the **To** address in **Settings → Notifications** until it is changed
there (see [Email notifications](notifications.md#email-notifications)).

Scheduled jobs run whoever the user is, and they keep running while the app
shows "Setup required".

### If you add a custom domain or a route

Worker-level Access (above) covers new custom domains and routes
automatically. Still, whenever you add one:

- Open each address in a private browser window and check that Access asks you
  to sign in before anything else appears.
- If you set `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`, do **not** create a
  separate Access application for that hostname in Zero Trust. A hostname
  application takes precedence over the Worker-level one and has a different
  AUD tag, so the app answers "Sign-in required" there.
- Without those two variables, a hostname application in front of the app is
  not tested. It should count as Access too. In every case, only the address in
  `ALLOWED_EMAILS` gets in.
- Even an address that Access does not cover stays closed: there the app shows
  "Setup required" instead of your data. With `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`
  set, it shows "Sign-in required" instead.
- If you want only your custom domain, turn `workers.dev` off: **Settings** →
  **Domains & Routes** → `workers.dev` → **Disable**, **and** add
  `"workers_dev": false` to `wrangler.jsonc` in your copy of the repository.
  Without that line, the next deploy turns `workers.dev` back on.
- The app sends HSTS (`Strict-Transport-Security`, one year). On a custom
  domain, browsers then use only `https://` for that exact hostname. Other
  hostnames, including its subdomains and parent domain, are not affected.
- A remote (S3 endpoint or WebDAV server) on the **same Cloudflare zone** as
  the Worker is reached over the public internet, through that zone's
  settings (`wrangler.jsonc` sets `global_fetch_strictly_public`, so the
  Worker never goes straight to the origin). If Access protects that hostname,
  the Worker is refused like any other visitor, and Cloudflare's limit on
  request bodies through its proxy (100 MB on the Free and Pro plans) applies
  to every WebDAV upload. Put such a server on a hostname that Access does not
  cover and that is not proxied, or on another zone.

`wrangler.jsonc` also sets `"preview_urls": false`, so no extra per-version
`workers.dev` addresses are created.
