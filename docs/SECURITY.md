# Security policy

StorageRelay is a self-hosted app: you deploy it to your own Cloudflare account, and the
encryption key is a secret of your own Worker. This page says how to report a security problem,
what the app protects and what it does not, and how to check a release.

## Reporting a vulnerability

Report it privately, through GitHub: open the repository's **Security** tab and choose
**Report a vulnerability**
(<https://github.com/idhamsy/StorageRelay/security/advisories/new>). Please do not open a
public issue or pull request for a security problem.

Include what you can of:

- the version (shown on the app's **Settings** page) or the commit you looked at;
- how the app was deployed (the Deploy to Cloudflare button or by hand) and which storage types
  are involved;
- the steps to reproduce the problem;
- what an attacker gains, and what they need first (for example a signed-in session, write
  access to the storage, or control of the Cloudflare account).

Never send a real `MASTER_KEY`, `APP_SECRET`, storage credential or token: use throwaway values.

What to expect: this is a one-maintainer project with no guaranteed response time. Reports are
answered as soon as the maintainer can. A fix ships as a new tagged release, and the reporter is
credited in the advisory unless they ask not to be. There is no bug bounty.

## Supported versions

Only the latest tagged release gets fixes. Before `v1.0.0`, a fix may come with breaking
changes; the [changelog](../CHANGELOG.md) says so when it does.

## What "zero knowledge" means here

The file format's security notes ([FORMAT.md §9](FORMAT.md#9-security-notes)) have the full
list for encrypted files. In short:

- **Towards the destination storage:** in an encrypting job, the storage receives only encrypted
  file contents and, unless you turn name encryption off, encrypted file and folder names. It
  still sees file sizes, the length of each file and folder name, the shape of the folder tree
  and the number of files, which entries share a name (equal names encrypt to equal stored
  names, in every folder), when objects are written and read, and that the files are in this
  app's format (with the key id, which links every file made under one key). The key id does
  not help recover the key as long as it is 32 random bytes (`openssl rand -base64 32`); a key
  made from a password or phrase could be guessed offline from any file header.
- **Towards the project:** the key is a secret of *your* Worker. The project and its maintainer
  never see it, and the app sends nothing to them.
- **Not towards your own Cloudflare account.** The Worker holds `MASTER_KEY` and `APP_SECRET`,
  and it handles your files and their names in plain form while it runs. Whoever controls that
  Cloudflare account, or can deploy code to that Worker, can read everything the app can read.
  You also trust Cloudflare, which runs the Worker. That is why updates should be taken only
  from signed release tags (see [Verifying a release](#verifying-a-release)). The Worker's own
  logs (Workers Logs, in that account) may hold file paths: an unexpected error is logged with
  its message and stack, which can quote a path. Error texts are written to carry no key,
  credential or token, and a file's error never quotes the storage's own answer: only a fixed
  text with the HTTP status and a checked error code. The app's D1 database (in that account)
  holds the jobs' paths and the runs' file paths in plain form; storage credentials and tokens
  are sealed with `APP_SECRET`. While a multipart upload is open, its run item also holds in
  clear, beside the sealed upload state, the part size and what the next run needs to cancel the
  upload: for S3 the object key it writes to (with the remote's root prefix) and the upload id;
  for Dropbox the destination path, the upload session id, the file size and the revision of the
  file it replaces; for pCloud the destination path, the upload id and the file size; never the
  endpoint, the bucket or a credential. A Dropbox session id or a pCloud upload id is of no use
  without the account's token, which stays sealed. [FORMAT.md §9.6](FORMAT.md#96-other-notes)
  lists this for every storage type.

## What the app relies on

- **Cloudflare Access in front of every path.** The Worker checks on every request that
  Cloudflare Access let it through, and fails closed: without that, a page answers only the
  "Setup required" (503) or "Sign-in required" (401) page, and an API path the same refusal as
  JSON.

  A sign-in with an address other than the allowed one (below) gets the "Not allowed" (403)
  page, or `not_allowed` JSON on an API path.

  How it checks depends on two optional variables. Without them, the Worker asks Cloudflare
  whether Access authenticated the request and who signed in; the request's own headers and
  cookies are not trusted for that.

  This relies on Cloudflare's platform, and it accepts any Access application of your account
  that covers the address.

  That should include the account's **Protect all Workers** setting and applications for a
  hostname or a path; neither is tested on a real account.

  Every request depends on Access returning the identity: if no answer comes within 5 seconds,
  the request is refused.

  With `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` both set, the Worker instead verifies Access's
  signed token itself, for that team and that application only.

  In both cases a sign-in without an email address, a service token for example, is refused. If
  you delete the two variables, the Worker accepts any Access application that covers the
  address, not only that one.

  The one exception to all of this is `GET` or `HEAD` of `/setup.css`, a fixed public stylesheet
  for those pages.

  The development-only switch `DEV_BYPASS_ACCESS` skips the check only for a request from a
  loopback address, to `localhost` or `127.0.0.1`, that carries no `CF-Ray` header, so it can
  never apply on a deployed Worker, where Cloudflare sets the real client address and `CF-Ray`.

  Never set it on a deployed Worker.

  Under `wrangler dev` those conditions prove nothing about the client (a client that reaches
  the port can send those headers itself), so there the control is the address the server
  listens on: `npm run dev` and `npm run preview` bind `127.0.0.1` only.

  See [Protect it with Cloudflare Access](deploy.md#protect-it-with-cloudflare-access) and
  [Local preview](development.md#local-preview).
- **The one allowed address.** The Worker variable or secret `ALLOWED_EMAILS` names the one
  email address that may use a deployment. After the sign-in is established, its email must be
  that address: a whole address, compared without regard to the case of A-Z (nothing beyond
  ASCII is folded), with no wildcards and no domains.

  An entry with an invisible character or a non-ASCII space makes the value invalid, and an
  email holding one is refused. Two or more addresses, a missing or a malformed value keep every
  page on "Setup required".

  That page names the kind of problem and, for several addresses, their number, never the value;
  it is shown before sign-in, to whoever reaches the Worker.

  A signed-in address other than the allowed one is refused (403 "Not allowed") and the refusal
  is written to the audit log, at most once per address per hour.

  The variable is a second gate behind the Access policy, not a replacement for it: the
  "Cloudflare account" policy admits every member of your Cloudflare account, and
  `ALLOWED_EMAILS` is what narrows it to one; you can narrow the policy as well.

  The app compares the address Access reports and cannot check who owns it: use only an identity
  provider that verifies email addresses.

  The user is the administrator of everything in the deployment: the remotes with their stored
  credentials and connected accounts, the jobs and the backups; the app has no roles. Whoever
  can edit the Worker's variables (or secrets) in the Cloudflare account decides who that is,
  and changing the address hands over every stored credential and connected account (see
  [One user](deploy.md#one-user)).

  It does not change where the notification emails go: they keep going to the **To** address in
  **Settings → Notifications** until it is changed there (see
  [Email notifications](notifications.md)).

  The local development bypass does not consult the variable. See
  [Protect it with Cloudflare Access](deploy.md#protect-it-with-cloudflare-access).
- **The CSRF and cross-site rules.** A change needs the app's own origin and a JSON request; a
  read the browser marks as coming from another site or a sibling host (`Sec-Fetch-Site:
  cross-site` or `same-site`) is refused, and so is one with an empty `Sec-Fetch-Site` header (no
  browser sends one). See
  [Protect it with Cloudflare Access](deploy.md#protect-it-with-cloudflare-access).
- **`APP_SECRET`** seals the storage credentials and tokens the app keeps in its D1 database.
  See [Your encryption key](deploy.md#your-encryption-key).
- **Random secret values.** After sign-in the Worker refuses to work (503 `setup_required`, with
  a sentence naming the problem) with a `MASTER_KEY` that is the published example key of
  FORMAT.md or has all 32 bytes equal, and with an `APP_SECRET` equal to `MASTER_KEY`. The public
  "Setup required" page never says which rule a value broke. Nothing checks that a key was not
  made from a password: generate both with `openssl rand -base64 32`.
- **Public storage hosts only.** S3 endpoints, WebDAV addresses and SFTP hosts must be public:
  private, loopback, link-local and other non-public IP addresses in any spelling, and local
  names (`localhost`, `.local`, `.lan`, …), are refused when a remote is saved and again before
  it is used; for SFTP also Cloudflare's own addresses. The addresses Google Drive and OneDrive
  hand out for an upload, a download or a copy are held to the same rule. Dropbox and pCloud hand
  out none the app uses: every Dropbox or pCloud request goes to one of two fixed hosts of that
  provider (below), and the app follows no link and fetches no host that an answer names. The app does not
  resolve names: a host name that resolves to a private address is refused by the Cloudflare
  platform when the Worker connects, not by the app.
- **The SFTP host-key pin.** An SFTP remote is saved only with a confirmed host key, and every
  connection checks it. Compare the fingerprint out of band before you confirm it. See
  [SFTP](limits.md#sftp).
- **SFTP key exchange is classical.** No post-quantum key exchange is available; see
  [SFTP](limits.md#sftp).
- **OAuth with your own client.** Google Drive, OneDrive, Dropbox and pCloud connect through an
  OAuth app you register in your own Google Cloud project, Microsoft Entra tenant or Dropbox App
  Console, or request under pCloud's **My Apps** (pCloud approves each app by hand). See
  [Google Drive and OneDrive](limits.md#google-drive-and-onedrive),
  [Dropbox](limits.md#dropbox) and [pCloud](providers/pcloud.md). For Dropbox the app sends its app secret, refresh token and
  access tokens to two hosts only, both fixed in the code: `api.dropboxapi.com` (the token
  endpoint and the API) and `content.dropboxapi.com` (file contents); `www.dropbox.com` is only
  where the browser is sent to sign in. **A Dropbox refresh token does not expire**: the sealed
  token in D1 stays usable until the app is disconnected in the Dropbox account or deleted in
  the App Console. If `APP_SECRET` or a copy of the database may have been exposed, disconnect
  the app under the account's **Connected apps** (or delete it in the App Console) and connect
  again, as for the other providers' tokens. For pCloud the app sends its Client secret and the
  token to two hosts only, both fixed in the code: `api.pcloud.com` and `eapi.pcloud.com` (an
  account in pCloud's EU region); `my.pcloud.com` is only where the browser is sent to sign in.
  What pCloud's return names as host or region is only compared with constants, never fetched.
  The token travels only in the `Authorization` header, never in an address or a form, for
  reads as for everything else. pCloud's sign-in has no PKCE: the code is bound by the
  single-use state and the Client secret; set the app's **Allow implicit grant** to
  **Disallow**. pCloud offers no way to make a new Client secret for an app. **A pCloud token
  does not expire and is never refreshed, and the app cannot end one.** Deleting a remote asks
  nothing of pCloud: its token stays valid there. A token that a later sign-in of the same app
  and account replaced is ended by pCloud as far as measured (three times, on one account),
  and the app has no way to check it. If `APP_SECRET` or a copy of the database may have been
  exposed, the remedy is one thing: delete the app under pCloud's **Settings → Linked Apps**,
  which ends every token of that app and account (measured on 2026-12-17: both remotes were
  refused at once, and still after 20 minutes), then connect again. Reconnecting or deleting
  the remote is not a remedy. **A failed code exchange at the end of a sign-in
  writes one log line**, for every provider: `oauth exchange failed` with the provider, the HTTP
  status and the provider's OAuth `error` code (a short word; for pCloud, `r` and pCloud's
  result number, such as `r2093` for a wrong Client secret; anything else reads `other`).
  Never the error's description, the authorization code, the PKCE verifier, the client ID, the
  secret or the redirect URI. A pCloud call refused for its saved token writes one log line,
  `pcloud: token refused` with pCloud's result number (or `http401`), nothing else. The user can connect another account with an app a remote already
  holds: the browser names that remote by its id (`appFrom`) and sends no client ID or secret;
  the Worker opens the remote's sealed settings, copies the client ID and secret (and OneDrive's
  tenant) into the sealed sign-in draft, and seals them again for the new remote under its own
  binding (`remote:<id>`). The secret is never sent to the browser. A reconnect with a newly
  typed client secret can also save it, once the provider accepted it at that sign-in, into the
  other remotes of the same type and client ID, each opened and sealed again under its own
  binding; their refresh tokens stay. A stored client secret is only ever sent to its provider's
  token endpoint. The audit log records `oauth.app_reuse` (target: the remote whose app was
  used) and `remote.client_secret` (one row per remote that received a secret); neither holds
  the secret. **A failed sign-in is kept for one retry.** When the provider's return fails after
  the Worker opened the sign-in draft and checked its bindings (the Access identity, the
  provider and the redirect URI), the Worker seals a copy of that sign-in's start request with
  the credential key for **15 minutes**: the typed client secret only when one was typed (none
  when another remote's app was used, none for a reconnect that kept the stored secret; a
  sign-in whose draft does not record which remote's app it used is kept as a typed sign-in, the
  copied secret included, still sealed and only on the server), and never the PKCE verifier, the
  redirect URI or the state. It lives in `oauth_states` under the key `retry:<SHA-256 of the
  token>`, with its own binding (AAD `oauth-retry:<token hash>`), and the state lookup only
  takes 64-character state hashes, so a state and a kept sign-in can never be taken for each
  other. The token is 32 random bytes made after the failure and unrelated to the state; D1
  holds only its SHA-256. It works once, only for the Access identity and on the origin of the
  failed sign-in, through a same-origin JSON request (`POST /api/oauth/retry`, behind the CSRF
  guard), and a retry runs every check of a new sign-in. One is kept per Access identity; it is
  deleted on **Edit** (`POST /api/oauth/retry/discard`), after any successful sign-in of that
  identity and when it expires. Nothing is kept when the sign-in could not be matched to its
  draft, the name was taken or the remote was deleted. The token appears once in the error
  redirect's query (`/remotes?oauth_error=…&retry=…`); the page removes it from the address at
  once and holds it in memory only, but like the callback's `code` and `state` that request line
  can show in your Cloudflare request logs. The browser's tab storage (`sessionStorage`) holds
  the form's non-secret fields only, for at most an hour. The audit log records
  `oauth.retry_kept`, `oauth.retry` (instead of `oauth.start`) and `oauth.retry_discard`, with a
  remote id or no target; none holds a secret, the token or the state.
- **Cloudflare Email Service for the optional email notifications.** When they are set up (see
  [Email notifications](notifications.md)), Cloudflare's email service delivers
  each email and sees its content, and so does the mailbox provider of the To address. That
  content is limited to a job's or a remote's name (control characters, line breaks and
  direction-changing characters removed, at most 100 characters), the remote's storage type
  (Google Drive, OneDrive, Dropbox or pCloud), counts, a status word, a failed run's reason (one of
  the app's own fixed texts, with code words only; anything else reads "See
  the run page"), times in UTC and links to the app's own pages, which ask for the Access
  sign-in. No file or folder name, path, provider message, token, key, client ID or secret, or
  account ever goes into an email, and the email queue in D1 holds only ids and fixed codes. The To and From
  addresses are stored in D1 in plain text (they are not secrets and the Settings page shows
  them); both must be one plain address each, checked when saved and again when read, so a
  stored value cannot add a recipient or a header. Cloudflare's error messages carry the
  addresses, so the app keeps only Cloudflare's error code, never the message, in the settings
  and the logs; the audit log records `settings.notifications` and
  `settings.notifications_test` with no address. The app's `send_email` binding has no
  restriction of its own: Cloudflare itself refuses a To address that is not a confirmed
  destination address unless the From domain is onboarded under Email Sending. A deployer can
  restrict the binding further with `destination_address` or `allowed_destination_addresses` in
  `wrangler.jsonc`. The user (the address in `ALLOWED_EMAILS`) can change the addresses and
  send a test email (at most one every 20 seconds).

## Out of scope

- A compromised Cloudflare account, or a compromised account at the source storage.
- A destination that deletes, damages or rolls back data. The app cannot prevent it. A full
  verify finds a missing or damaged copy and one whose size changed; an older, intact copy of the
  same file with the same size put back in its place still decrypts and is not found (ECS1 has no
  manifest across files, [FORMAT.md §9.2](FORMAT.md#92-what-the-format-does-not-bind)), and the
  times of previous versions are not authenticated (whoever can write to the storage can make
  one version pass for another).
- Loss of `MASTER_KEY`. Nobody can decrypt the backups without it.
- What a job leaves unencrypted by design: an encrypting job with name encryption turned off
  stores names in the clear, and a **Plain copy** job (as a **Decrypt** job does) writes files
  unencrypted.

## Verifying a release

<!-- signing: gpg -->
Release tags are signed with GPG, starting with `v0.1.0`. The maintainer's public key is the
one published on the GitHub account (<https://github.com/idhamsy.gpg>). To check a tag before
you deploy it:

<!-- signing: gpg -->
```sh
curl -fsSL https://github.com/idhamsy.gpg | gpg --import
git fetch --tags
git tag -v v0.1.0
```

`git tag -v` must report a good signature. A key fetched from the same GitHub account proves
only that the tag and that account agree: if the account itself were taken over, both could be
replaced together. For more assurance, compare the key's fingerprint with one you obtained
earlier or through another channel.

## Dependencies

- Every dependency is locked (`package-lock.json`) at an exact version, and each locked version
  must be more than 14 days old (CI checks it with `scripts/check-dep-age.mjs`). The same check
  binds every lockfile entry to its own tarball on the public npm registry and to the integrity
  value the registry publishes, so a hand-edited lockfile that names another tarball fails it.
- No dependency's install script runs (`.npmrc`: `ignore-scripts=true`).
- The Worker bundle contains exactly these npm packages besides the app's own code: `hono`,
  `jose`, `aws4fetch`, and `ssh2` with its dependencies `asn1`, `bcrypt-pbkdf`, `safer-buffer`
  and `tweetnacl`, plus two in-repository stubs under `vendor/`. CI fails if that list changes.
  The web UI's static files contain React (`react`, `react-dom`).

The rules for adding or upgrading a dependency are in [CONTRIBUTING.md](../CONTRIBUTING.md).
