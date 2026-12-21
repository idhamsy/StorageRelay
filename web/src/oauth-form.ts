/**
 * Connecting a Google Drive, OneDrive, Dropbox or pCloud remote (Plan 3C; the Dropbox plan's and
 * the pCloud plan's Task 8), as plain data: the connect and reconnect forms, the registration
 * guide, the start request, the sign-in URL check, the notice for the provider's return to
 * /remotes, and the texts about the sign-in a delete or a reconnect leaves at the provider. No
 * React and no I/O, so it is tested in Node. What differs by type is chosen in exhaustive
 * `switch`es (`oauthFormKind`, `startBody`, `registrationSteps`, `oauthLocation`, `oauthRowNote`,
 * `reconnectText`, `deleteAccessNote`, `reconnectedNote`, `connectSignInWarning`, the `provider`
 * error's text): no arm stands for "the other provider".
 *
 * pCloud (its plan's R2, R20): the authorize URL is on my.pcloud.com, a browser redirect only;
 * the form has no tenant and no "Encode special names"; pCloud's sign-in asks for no scope, so the
 * app's own "Write access" (set when the app is requested) decides whether the remote can be
 * written to, and nothing at connect checks it. StorageRelay cannot end a pCloud sign-in: a delete
 * and a failed connect leave it valid at pCloud, and the texts say where the user deletes the app
 * (pCloud's Settings, Linked Apps). pCloud itself keeps one sign-in for each app and account (its
 * plan's R22): a new sign-in ends the one before it, also another remote's, so the connect and
 * reconnect forms warn when another pCloud remote uses the same app (`connectSignInWarning`,
 * `pcloudReconnectWarning`). No text here says the app ends, revokes or signs out a pCloud sign-in.
 *
 * The flow: the user registers their own app at Google, Microsoft, Dropbox or pCloud (the guide), pastes
 * its client id and secret (Dropbox: app key and app secret) here, and "Connect" posts them to /api/oauth/start, which answers the provider's
 * sign-in URL. The page then navigates there (a top-level navigation, never a popup, so the CSP
 * needs nothing new). The provider sends the browser to /api/oauth/callback/<type>, and the Worker
 * redirects to /remotes?connected=<id> or /remotes?oauth_error=<code>.
 *
 * One app serves several accounts (one remote per account). When a remote of the type already
 * holds an app, the connect form can use it instead of a pasted client: the draft's `appFrom`
 * names that remote, and the start request sends `{ type, name, appFrom, config: { encodeNames } }`
 * with no client ID, secret or tenant: the Worker copies them from the stored config, so the
 * secret never reaches the browser (src/api/oauth.ts). The choices are computed from the list's
 * public configs (client ID and, OneDrive, tenant; `appChoices`), and so is "which remotes share
 * an app" (`sameAppRemotes`): nothing stores a link between two remotes.
 *
 * A reconnect of a remote whose app others share can send `sameApp: true` (the Reconnect panel's
 * box, `shareSecretLabel`): once the sign-in proved the client secret, the Worker saves it into
 * those remotes too, and the return to /remotes carries `secret_updated=<n>` and maybe
 * `secret_failed=<m>` (counts only; `callbackNotice`, `secretSharedText`).
 *
 * A failed sign-in the Worker kept (src/api/oauth.ts) returns as `?oauth_error=<code>&retry=<token>`.
 * `callbackNotice` reads the token only next to an error and only in a token's shape; it leaves the
 * address with the code (CALLBACK_KEYS) and is then held in the Remotes page's React state only:
 * never in sessionStorage, `history.state`, an attribute or a log. Under the notice, **Try again**
 * posts it to /api/oauth/retry, which answers a new sign-in URL with the same app and settings
 * (nothing typed again); **Edit** posts it to /api/oauth/retry/discard and goes back to the form,
 * where a typed client secret must be typed again. Their texts are here (TRY_AGAIN_HINT,
 * RETRY_GONE_TEXT, retryFailureText).
 */
import { isOAuthType, unknownType, type OAuthStartInput, type OAuthType, type PublicRemote } from "./api.js";
import { REPO } from "./links.js";
import { fullSentence, type FieldErrors } from "./remote-form.js";

export type { OAuthType } from "./api.js";

export interface OAuthDraft {
  type: OAuthType;
  name: string;
  clientId: string;
  clientSecret: string;
  /** OneDrive only: "consumers", "organizations", "common", or a tenant id or domain. */
  tenant: string;
  /**
   * "Encode special names" (shared/item-messages.ts OPTION_LABEL): sent with a new connect only,
   * and only for a type that has the option (`oauthFormKind(type).nameOption`; not Dropbox).
   */
  encodeNames: boolean;
  /** null: not chosen yet (see resolveApp); "": enter a client by hand; else the id of the remote whose app is used. */
  appFrom: string | null;
}

/** The Google scope the Worker asks for (src/oauth/providers.ts GOOGLE_SCOPE). */
export const GOOGLE_SCOPE = "https://www.googleapis.com/auth/drive";
/** The Microsoft Graph delegated permissions the Worker asks for (MICROSOFT_SCOPE). */
export const MICROSOFT_PERMISSIONS = ["Files.ReadWrite", "offline_access"] as const;
/** The Dropbox permissions the Worker asks for (src/oauth/providers.ts DROPBOX_SCOPE). */
export const DROPBOX_PERMISSIONS = ["account_info.read", "files.metadata.read", "files.content.read", "files.content.write"] as const;
/** The Dropbox page of the provider docs (linked under the Dropbox guide). */
export const DROPBOX_DOC = `${REPO}/blob/main/docs/providers/dropbox.md`;
/** The pCloud page of the provider docs (linked under the pCloud guide; the pCloud plan's Task 11). */
export const PCLOUD_DOC = `${REPO}/blob/main/docs/providers/pcloud.md`;

/** The same limits as the server (src/providers/registry.ts, src/api/remotes.ts). */
const MAX_NAME_LENGTH = 100;
const MAX_CLIENT_ID_LENGTH = 512;
const MAX_SECRET_LENGTH = 2048;
const CONTROL_CHARS = /\p{Cc}/u;
/** src/oauth/providers.ts isTenant: letters, digits, "." and "-", 1–128, alphanumeric at both ends. */
const TENANT = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,126}[A-Za-z0-9])?$/;

/** The display names of the connected types (the Remotes page's type labels use these). */
export const TYPE_NAMES: Record<OAuthType, string> = { gdrive: "Google Drive", onedrive: "OneDrive", dropbox: "Dropbox", pcloud: "pCloud" };

/** Who the user signs in with for each connected type ("Connect with Google", "Continue to pCloud"). */
export const PROVIDER_NAMES: Record<OAuthType, string> = { gdrive: "Google", onedrive: "Microsoft", dropbox: "Dropbox", pcloud: "pCloud" };

/** What a connect or reconnect form of one type shows besides the name (`oauthFormKind`). */
export interface OAuthFormKind {
  /** The account a reconnect signs in with again: "Google account", … */
  account: string;
  /** The client ID's and secret's names inside a sentence ("client ID", "app key", …). */
  clientIdName: string;
  clientSecretName: string;
  /** Their field labels ("Client ID", "App key", …). */
  clientIdLabel: string;
  clientSecretLabel: string;
  clientIdPlaceholder: string;
  /** The guide's opening paragraph. */
  guideIntro: string;
  /** A page of the provider docs under the guide, or null. */
  guideDoc: string | null;
  /** OneDrive: the Account type (tenant) choice. */
  tenant: boolean;
  /** "Encode special names" and its hint's key (remote-form.ts ENCODING_HINTS); null: no such option (Dropbox has no name set). */
  nameOption: "gdrive" | "onedrive" | null;
  /** The note shown with the client fields and with a reused app, or null. */
  note: string | null;
  /** A line shown under a reused app, or null (OneDrive shows its account type instead). */
  reuseLine: string | null;
  /** A line shown under the Connect button, or null (pCloud: which account it connects). */
  accountLine: string | null;
}

/** The Google form's line about access and deletions (owner's decision 2). */
export const GOOGLE_ACCESS_NOTE =
  "The app asks for full Drive access: it must read your folders to back them up. Files it deletes go to the Drive trash, where they still count against your storage until the trash is emptied.";

/** The Dropbox form's note: deletions, team accounts (Q5: the account's own root only) and Paper documents (Q4: skipped). */
export const DROPBOX_NOTE =
  "Files the app deletes go to Dropbox's deleted files, where they can be restored for as long as your plan keeps them. With a team account the app uses your own folder only, not team folders. Dropbox Paper documents cannot be downloaded, so they are skipped.";

/** Under a Dropbox remote signed in with a team member's account (Q5). */
export const DROPBOX_TEAM_NOTE = "Team account: the app uses your own Dropbox folder only, not team folders.";

/**
 * The pCloud form's note: deletions go to the Trash, Crypto folders are skipped (Q6), the sign-in
 * StorageRelay cannot end (R20, Q8: after a delete, and after a connect that failed once pCloud
 * had answered, it stays valid at pCloud until the app is deleted there), and pCloud's own rule of
 * one sign-in for each app and account (R22, 10.3: a new sign-in ends the one before it, also
 * another remote's, which is why a failed connect "may" leave one).
 */
export const PCLOUD_NOTE =
  "Files the app deletes go to pCloud's Trash, where they can be restored for as long as your plan keeps them. Crypto folders cannot be read by the app, so they are skipped. StorageRelay cannot sign out of pCloud for you: a sign-in stays valid at pCloud after you delete a remote, and may stay valid after a connect that failed, until you delete the app under pCloud's Settings, Linked Apps. pCloud keeps one sign-in for each app and account: signing in through the same app with the same account ends the one before it, even when another remote was using it.";

/** Under the pCloud Connect button (R2): pCloud shows no account chooser. */
export const PCLOUD_ACCOUNT_LINE = "pCloud connects the account your browser is signed in to; to connect another one, sign out at pCloud first.";

/** In the confirmation that deletes a pCloud remote (R20, Q8; the last sentence seen at Gate A step 11: both remotes of the app were refused). */
export const PCLOUD_DELETE_NOTE =
  "StorageRelay cannot sign out of pCloud for you. To end this connection at pCloud, open pCloud's website, Settings, Linked Apps, and delete the app there. That disconnects every remote that uses the same pCloud app and account.";

/**
 * On a pCloud remote's row after a reconnect that succeeded, until dismissed (R20, R22, 10.3). It
 * claims no more than was measured: a new sign-in ended another remote's (three times), while
 * the same remote's own earlier token cannot be tried (the app keeps no copy of it).
 */
export const PCLOUD_RECONNECTED_NOTE =
  "Signed in again. pCloud keeps one sign-in for each app and account, so pCloud is expected to have ended the one before it. To be sure nothing else holds access, delete the app under pCloud's Settings, Linked Apps, and connect again.";

/** The "Reconnect needed" text of a pCloud remote whose token pCloud refused (reconnectText, reason "revoked"). */
export const PCLOUD_REFUSED_TEXT =
  "pCloud refused the saved sign-in, for example because the app was deleted under pCloud's Settings, Linked Apps. Reconnect to sign in again.";

/** The `provider` error of a pCloud sign-in: also a region parameter the app does not know, and an account `userinfo` did not confirm. */
export const PCLOUD_PROVIDER_ERROR =
  "pCloud reported an error, sent back a region the app does not know, or the account could not be confirmed after signing in. Try again in a moment; if it keeps failing, check the app registration.";

/**
 * The `account_mismatch` error of a pCloud reconnect (audit A L2): pCloud shows no account chooser,
 * so a browser signed in to another account signs in that one, and by pCloud's one sign-in for each
 * app and account (R22) the exchange has already ended the sign-in of a remote that uses it.
 */
export const PCLOUD_ACCOUNT_MISMATCH =
  "You signed in with another pCloud account than this remote uses, so this remote was not changed. If another remote uses that account with the same pCloud app, reconnect it: pCloud ended its sign-in. To reconnect this remote, sign out at pCloud first, then sign in with this remote's account.";

/** What the connect and reconnect forms of `type` show. */
export function oauthFormKind(type: OAuthType): OAuthFormKind {
  const client = {
    clientIdName: "client ID",
    clientSecretName: "client secret",
    clientIdLabel: "Client ID",
    clientSecretLabel: "Client secret",
  };
  switch (type) {
    case "gdrive":
      return {
        account: "Google account",
        ...client,
        clientIdPlaceholder: "…apps.googleusercontent.com",
        guideIntro:
          "The app signs in with an app you register in your own Google Cloud project, so no one else's app ever holds access to your files. It takes a few minutes, once.",
        guideDoc: null,
        tenant: false,
        nameOption: "gdrive",
        note: GOOGLE_ACCESS_NOTE,
        reuseLine: "Google shows its account chooser: pick the account this remote is for.",
        accountLine: null,
      };
    case "onedrive":
      return {
        account: "Microsoft account",
        ...client,
        clientIdPlaceholder: "00000000-0000-0000-0000-000000000000",
        guideIntro:
          "The app signs in with an app you register in your own Microsoft Entra tenant, so no one else's app ever holds access to your files. It takes a few minutes, once.",
        guideDoc: null,
        tenant: true,
        nameOption: "onedrive",
        note: null,
        reuseLine: null,
        accountLine: null,
      };
    case "dropbox":
      return {
        account: "Dropbox account",
        clientIdName: "app key",
        clientSecretName: "app secret",
        clientIdLabel: "App key",
        clientSecretLabel: "App secret",
        clientIdPlaceholder: "the App key on the app's Settings tab",
        guideIntro:
          "The app signs in with an app you create in your own Dropbox App Console, so no one else's app stands between you and your files. It takes a few minutes, once.",
        guideDoc: DROPBOX_DOC,
        tenant: false,
        nameOption: null,
        note: DROPBOX_NOTE,
        reuseLine: null,
        accountLine: null,
      };
    case "pcloud":
      // No tenant and no name option (pCloud has no name set; the Worker refuses encodeNames: true).
      return {
        account: "pCloud account",
        ...client,
        clientIdPlaceholder: "the Client ID under the app's Details",
        guideIntro:
          "The app signs in with an app you request in your own pCloud account, so no one else's app stands between you and your files. pCloud reviews each request by hand before the app can be used.",
        guideDoc: PCLOUD_DOC,
        tenant: false,
        nameOption: null,
        note: PCLOUD_NOTE,
        reuseLine: null,
        accountLine: PCLOUD_ACCOUNT_LINE,
      };
    default:
      return unknownType(type);
  }
}

/** How the shared texts name the app's client ID and secret (`secretWords`). */
export interface SecretWords {
  /** "client ID" / "app key". */
  id: string;
  /** "client secret" / "app secret". */
  secret: string;
  /** With its article: "a client secret" / "an app secret". */
  aSecret: string;
}

/**
 * The words the shared texts (notices, hints, labels) use for the app's client ID and secret: the
 * type's own (Dropbox: "app key", "app secret"), or "client ID" and "client secret" when the type
 * is not known (the words every text used before Dropbox, so Google and Microsoft read the same).
 */
export function secretWords(type: OAuthType | undefined): SecretWords {
  const kind = type === undefined ? null : oauthFormKind(type);
  const id = kind?.clientIdName ?? "client ID";
  const secret = kind?.clientSecretName ?? "client secret";
  return { id, secret, aSecret: `${/^[aeiou]/.test(secret) ? "an" : "a"} ${secret}` };
}

/**
 * After an app the connect form cannot reuse: every remote of it was refused with its secret.
 * pCloud offers no way to make another Client secret (Q9), so its text asks for no new one.
 */
export function needsSecretText(type: OAuthType | undefined): string {
  switch (type) {
    case "pcloud":
      return " (its client secret was refused: reconnect it first)";
    case "gdrive":
    case "onedrive":
    case "dropbox":
    case undefined:
      return ` (needs a new ${secretWords(type).secret}: reconnect it first)`;
    default:
      return unknownType(type);
  }
}

/** The "Account type" choices of a OneDrive connect form; "tenant" shows a tenant id field. */
export type AccountType = "consumers" | "organizations" | "common" | "tenant";

export const ACCOUNT_TYPES: readonly { value: AccountType; label: string; hint: string }[] = [
  { value: "consumers", label: "Personal", hint: "A personal Microsoft account (Outlook.com, Hotmail, Live)." },
  { value: "organizations", label: "Work or school", hint: "An account of any Microsoft 365 organisation." },
  { value: "common", label: "Either", hint: "Personal and work or school accounts." },
  { value: "tenant", label: "One organisation", hint: "Only the accounts of one tenant: enter its id or domain." },
];

/** Which account type a stored or typed tenant stands for. */
export function accountTypeOf(tenant: string): AccountType {
  return tenant === "consumers" || tenant === "organizations" || tenant === "common" ? tenant : "tenant";
}

/**
 * A connect form for `type`; OneDrive starts with personal accounts; "Encode special names" starts
 * ticked where the type has it (off for Dropbox and pCloud, which have none); the app is not chosen yet
 * (resolveApp picks the default).
 */
export function emptyOAuthDraft(type: OAuthType): OAuthDraft {
  const encodeNames = oauthFormKind(type).nameOption !== null;
  return { type, name: "", clientId: "", clientSecret: "", tenant: "consumers", encodeNames, appFrom: null };
}

/**
 * The connect form of a remote named in a settings file (OWNER QUESTION 1, option A): the name,
 * the client ID and (OneDrive) the tenant from the file; the client secret empty, for the user to
 * paste. "Encode special names" is ticked only when the file's config has `encodeNames: true` (a
 * remote saved before the option existed has none: off). Nothing else in the file (the account
 * name, the drive type) is used: the sign-in decides the account. A tenant that is missing or not
 * a string keeps the form's default. The app stays not chosen (`appFrom: null`): when the file's
 * client ID (and, OneDrive, tenant) is the app of a remote already here, resolveApp turns the form
 * to reuse, so no secret has to be pasted (Ruling R5).
 */
export function oauthDraftFromImported(type: OAuthType, name: string, config: Record<string, unknown> | null): OAuthDraft {
  const kind = oauthFormKind(type);
  const draft = { ...emptyOAuthDraft(type), name, encodeNames: kind.nameOption !== null && config !== null && config["encodeNames"] === true };
  if (config === null) return draft;
  const clientId = config["clientId"];
  const tenant = config["tenant"];
  return {
    ...draft,
    clientId: typeof clientId === "string" ? clientId : "",
    tenant: kind.tenant && typeof tenant === "string" && tenant.trim() !== "" ? tenant : draft.tenant,
  };
}

/**
 * Client-side checks, the server's rules (it checks again). Keys: name, clientId, clientSecret,
 * tenant. A reconnect form has only the client secret, and it may stay empty (the stored one is
 * kept). A connect that reuses an app (`appFrom` a remote id, already resolved by the caller with
 * resolveApp) has only the name: the client comes from that remote.
 */
export function validateOAuthDraft(d: OAuthDraft, opts: { reconnect: boolean }): FieldErrors {
  // Built in the form's field order (name, client ID, client secret, tenant): the page focuses
  // the first key, so the first invalid field from the top.
  const errors: FieldErrors = {};
  // "client ID" / "client secret"; Dropbox: "app key" / "app secret".
  const kind = oauthFormKind(d.type);
  const secret = d.clientSecret.trim();
  const secretError =
    secret.length > MAX_SECRET_LENGTH
      ? `The ${kind.clientSecretName} is too long`
      : CONTROL_CHARS.test(secret)
        ? `The ${kind.clientSecretName} must not contain control characters`
        : secret === "" && !opts.reconnect
          ? `Enter the ${kind.clientSecretName}`
          : undefined;
  if (opts.reconnect) return secretError === undefined ? errors : { clientSecret: secretError };

  const name = d.name.trim();
  if (name === "") errors["name"] = "Enter a name for this remote";
  else if ([...name].length > MAX_NAME_LENGTH) errors["name"] = `Use at most ${MAX_NAME_LENGTH} characters`;
  else if (CONTROL_CHARS.test(name)) errors["name"] = "The name must not contain control characters";
  if (d.appFrom !== null && d.appFrom !== "") return errors;

  const clientId = d.clientId.trim();
  if (clientId === "") errors["clientId"] = `Enter the ${kind.clientIdName}`;
  else if (clientId.length > MAX_CLIENT_ID_LENGTH) errors["clientId"] = `The ${kind.clientIdName} is too long`;
  else if (/[\s\p{Cc}]/u.test(clientId)) errors["clientId"] = `The ${kind.clientIdName} must not contain spaces`;

  if (secretError !== undefined) errors["clientSecret"] = secretError;

  if (kind.tenant) {
    const tenant = d.tenant.trim();
    if (tenant === "") errors["tenant"] = "Enter the tenant ID or domain";
    else if (!TENANT.test(tenant)) errors["tenant"] = "Use a tenant ID (a GUID) or a domain such as contoso.onmicrosoft.com";
  }
  return errors;
}

/**
 * The POST /api/oauth/start body. With `remoteId`: a reconnect, which sends the client secret only
 * when one was typed and never `encodeNames` (a reconnect keeps the stored option; the rename
 * panel changes it). Client ids and secrets from Google and Microsoft never contain spaces, so
 * stray whitespace from a copy and paste is dropped. A connect that reuses an app (`appFrom` a
 * remote id, resolved by the caller) sends only the type, the name, `appFrom` and
 * `encodeNames`: never a client ID, a secret or a tenant (the Worker takes all three from that
 * remote, and refuses them next to `appFrom`). `opts.sameApp` adds `sameApp: true` to a
 * reconnect (only when asked; a connect never sends it). A Dropbox or pCloud connect sends no
 * tenant and no `encodeNames` (neither has a name set; the Worker refuses `encodeNames: true` and,
 * for pCloud, a tenant), and a Dropbox or pCloud reuse sends no `config` at all.
 */
export function startBody(d: OAuthDraft, remoteId?: string, opts?: { sameApp: boolean }): OAuthStartInput {
  const clientSecret = d.clientSecret.trim();
  if (remoteId !== undefined) {
    const sameApp = opts?.sameApp === true ? { sameApp: true as const } : {};
    return clientSecret === "" ? { remoteId, ...sameApp } : { remoteId, config: { clientSecret }, ...sameApp };
  }
  const name = d.name.trim();
  const encodeNames = d.encodeNames;
  const clientId = d.clientId.trim();
  const reuse = d.appFrom !== null && d.appFrom !== "" ? d.appFrom : null;
  switch (d.type) {
    case "gdrive":
      if (reuse !== null) return { type: d.type, name, appFrom: reuse, config: { encodeNames } };
      return { type: d.type, name, config: { clientId, clientSecret, encodeNames } };
    case "onedrive":
      if (reuse !== null) return { type: d.type, name, appFrom: reuse, config: { encodeNames } };
      return { type: d.type, name, config: { clientId, clientSecret, tenant: d.tenant.trim(), encodeNames } };
    case "dropbox":
    case "pcloud":
      if (reuse !== null) return { type: d.type, name, appFrom: reuse };
      return { type: d.type, name, config: { clientId, clientSecret } };
    default:
      return unknownType(d.type);
  }
}

/** `${origin}/api/oauth/callback/${type}` — the string the user pastes at the provider (Plan 3C D2). */
export function redirectUriOf(origin: string, type: OAuthType): string {
  return `${new URL(origin).origin}/api/oauth/callback/${type}`;
}

/** The sign-in hosts of the four providers (src/oauth/providers.ts authorizeUrl; pCloud's is a browser redirect only). */
const AUTHORIZE_HOSTS = new Set(["accounts.google.com", "login.microsoftonline.com", "www.dropbox.com", "my.pcloud.com"]);

/** Only https URLs on accounts.google.com, login.microsoftonline.com, www.dropbox.com or my.pcloud.com may be navigated to. */
export function isAuthorizeUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === "https:" && AUTHORIZE_HOSTS.has(u.hostname) && u.port === "" && u.username === "" && u.password === "";
}

export interface RegistrationStep {
  title: string;
  /** Plain text; `**…**` marks words shown in bold, and a console address is a link (see richSegments). */
  body: string;
  /** A value to copy exactly (shown read-only with a Copy button). */
  copy?: string;
  /** The label of `copy`'s field. */
  copyLabel?: string;
}

/** Numbered registration steps for the type; step texts are data so they are tested for the exact URI and scope names. */
export function registrationSteps(type: OAuthType, origin: string): RegistrationStep[] {
  const uri = redirectUriOf(origin, type);
  switch (type) {
    case "gdrive":
      return googleSteps(uri);
    case "onedrive":
      return microsoftSteps(uri);
    case "dropbox":
      return dropboxSteps(uri);
    case "pcloud":
      return pcloudSteps(uri);
    default:
      return unknownType(type);
  }
}

/**
 * pCloud (Gate 0 part A, G1; R2, R14; Q10): the options of pCloud's "Request new application" as
 * its pages word them, Private for a backup destination and All folders to copy from pCloud, Write
 * access Yes (fixed for the app: pCloud's sign-in asks for no scope, so a reconnect cannot add
 * it); the approval by hand (about 4 days, the one wait seen); then the redirect URI, "Allow
 * implicit grant" on Disallow (the app only asks for a code), and the Client ID and secret, copied
 * once, straight into the form. The Reason is the owner's (Q10), reworded to name no one.
 */
function pcloudSteps(uri: string): RegistrationStep[] {
  return [
    {
      title: "Request the app",
      body: 'Sign in at pCloud and open **My Apps** (docs.pcloud.com/my_apps). Choose **New app** and fill in **Request new application**: App name: one you will recognise, for example StorageRelay; Application Type **Personal use**; Folder access **Private** for a backup destination, or **All folders** to copy files from pCloud; Write access **Yes**; Website: a site of your own, or this project\'s (storagerelay.com); Expected number of users **1**; Reason: what the app is for, for example "Encrypted backup of my own pCloud files with StorageRelay, a self-hosted open-source backup tool." A pCloud app requested without write access can be read from but not written to, and that is fixed for the app: signing in again does not change it.',
    },
    {
      title: "Wait for the approval",
      body: 'pCloud approves each request by hand. It emails "Your app request was approved"; ours took about 4 days. You cannot connect before that.',
    },
    {
      title: "Add the redirect URI and copy the client",
      body: "Then open the app in **My Apps**. Under **Settings**, paste the redirect URI below into **Redirect URIs** exactly as shown, and set **Allow implicit grant** to **Disallow**. Under **Details**, copy the **Client ID** and the **Client secret** straight into this form (select the whole secret: a double-click can take only a part of it).",
      copy: uri,
      copyLabel: "Redirect URI",
    },
  ];
}

/**
 * Dropbox (owner answer Q1): App folder first for a backup destination, Full Dropbox when Dropbox
 * is a source or an existing folder is to be used; the four permissions, submitted before the
 * first connect (a token holds the permissions the app had when it was granted). Measured at
 * Gate A: the redirect URI before the first connect, "Allow public clients" on Allow for the
 * connect (the refresh works in both positions), Dropbox's "Before you connect" page. Not
 * measured (no second account): "Enable additional users", from Dropbox's App Console.
 */
function dropboxSteps(uri: string): RegistrationStep[] {
  return [
    {
      title: "Create the app",
      body: "In the Dropbox App Console (dropbox.com/developers/apps), choose **Create app**, then **Scoped access**. For the access type choose **App folder** for a backup destination (the app sees only a folder of its own), or **Full Dropbox** to copy from Dropbox or to use a folder you already have. Give the app a name.",
    },
    {
      title: "Add the permissions",
      body: `On the **Permissions** tab, tick ${DROPBOX_PERMISSIONS.map((p) => `**${p}**`).join(", ")}, then click **Submit**. Do this before you connect: a remote keeps the permissions the app had when it signed in.`,
    },
    {
      title: "Add the redirect URI",
      body: 'On the **Settings** tab, under OAuth 2 → Redirect URIs, add exactly this URI before you connect. Without it, Dropbox refuses the sign-in with "Invalid redirect_uri".',
      copy: uri,
      copyLabel: "Redirect URI",
    },
    {
      // Gate A: with Disallow, Dropbox refuses an authorize request carrying `code_challenge`;
      // the token refresh (secret, no verifier) works in both positions, so only a connect needs it.
      title: "Allow public clients",
      body: "On the same tab, under OAuth 2, set **Allow public clients (Implicit Grant & PKCE)** to **Allow**. The app signs in with PKCE, and Dropbox refuses the sign-in (Connect or Reconnect) while this is set to Disallow.",
    },
    {
      title: "Copy the app key and secret",
      body: 'On the same tab, copy the **App key** and the **App secret** (choose Show). Paste them below, then choose Connect and sign in with the Dropbox account to use. Dropbox may first show a page that starts "Before you connect this app": choose **Continue**, then **Allow**.',
    },
    {
      title: "Another Dropbox account",
      body: "A new app is in development status: only your own Dropbox account can connect to it. To connect another account, first click **Enable additional users** on the app's **Settings** tab.",
    },
  ];
}

function googleSteps(uri: string): RegistrationStep[] {
    return [
      {
        title: "Create a Google Cloud project",
        body: "In console.cloud.google.com, create a project (or choose one of yours). Under APIs & Services → Library, find the **Google Drive API** and enable it.",
      },
      {
        title: "Set up the consent screen",
        body: "Open Google Auth Platform (APIs & Services → OAuth consent screen). Give the app a name and your email. Audience: **External** for a personal Google account, **Internal** on Google Workspace.",
      },
      {
        title: "Add the Drive scope",
        body: "Under Data Access → Add or remove scopes, add the full Drive scope below. The app needs it to read your folders to back them up.",
        copy: GOOGLE_SCOPE,
        copyLabel: "Drive scope",
      },
      {
        title: "Choose the publishing status",
        body: "External only (**Internal** on Workspace needs none of this). A new app starts in **Testing**: either leave it there and, under Audience → Test users, add every Google account that will sign in (**in “Testing”, Google expires access 7 days after each Connect or Reconnect**, and the remote must then be reconnected); or fill the **Branding** page (app name, emails, a homepage and a privacy policy on a domain you own, and that authorized domain), then under Audience choose Publish app to set it to **In production**, which has no such limit. You do not need Google's verification for your own app: the “Google hasn't verified this app” screen is expected; choose Advanced → Go to the app.",
      },
      {
        title: "Create the OAuth client",
        body: "Under Clients → Create client, choose the application type **Web application**. Under Authorized redirect URIs, add exactly this URI:",
        copy: uri,
        copyLabel: "Redirect URI",
      },
      {
        title: "Copy the client ID and secret",
        body: "When the client is created, Google shows its client secret **only once**: copy it now (or download the JSON). If it is lost, add a new secret to the client. Paste the client ID and the client secret below, then choose Connect and sign in with the Google account to use.",
      },
    ];
}

function microsoftSteps(uri: string): RegistrationStep[] {
  return [
    {
      title: "Register an app",
      body: "In entra.microsoft.com (or portal.azure.com), open App registrations → New registration. Registering an app needs a Microsoft Entra tenant, also for a personal account: for example the one a free Azure sign-up creates. Under Supported account types, choose the one matching the Account type below: **Personal Microsoft accounts only** for Personal, **Accounts in any organizational directory** for Work or school, **any organizational directory and personal Microsoft accounts** for Either, **this organizational directory only** for one organisation.",
    },
    {
      title: "Add the redirect URI",
      body: "Under Redirect URI, choose the platform **Web** and enter exactly this URI (or later: Authentication → Add a platform → Web):",
      copy: uri,
      copyLabel: "Redirect URI",
    },
    {
      title: "Create a client secret",
      body: "Under Certificates & secrets → New client secret, choose an expiry and **note the expiry date**: when the secret expires, create a new one and use Reconnect with it. Copy the secret's Value (not its ID); it is shown only once.",
    },
    {
      title: "Add the permissions",
      body: `Under API permissions → Add a permission → Microsoft Graph → Delegated permissions, add ${MICROSOFT_PERMISSIONS.map((p) => `**${p}**`).join(" and ")}. Not Files.ReadWrite.All: the app needs only your own drive.`,
    },
    {
      title: "Copy the client ID",
      body: "On the Overview page, copy the Application (client) ID. Paste it and the client secret below, then choose Connect and sign in with the Microsoft account to use.",
    },
  ];
}

/** `text` split at `**` markers: odd segments are bold. An unpaired marker is shown as typed. */
export function boldSegments(text: string): { text: string; bold: boolean }[] {
  const parts = text.split("**");
  if (parts.length % 2 === 0) return [{ text, bold: false }];
  return parts.map((t, i) => ({ text: t, bold: i % 2 === 1 })).filter((p) => p.text !== "");
}

/**
 * The console addresses the registration steps name, and the page each one links to (plan
 * 2026-11-29-pcloud-api, 10.12). A link's target is always a value of this table, never built from
 * the text that matched; nothing else in the app renders a link from text.
 */
export const CONSOLE_LINKS: Readonly<Record<string, string>> = Object.freeze({
  "console.cloud.google.com": "https://console.cloud.google.com/",
  "entra.microsoft.com": "https://entra.microsoft.com/",
  "portal.azure.com": "https://portal.azure.com/",
  "dropbox.com/developers/apps": "https://www.dropbox.com/developers/apps",
  "www.dropbox.com/developers/apps": "https://www.dropbox.com/developers/apps",
  "docs.pcloud.com/my_apps": "https://docs.pcloud.com/my_apps",
});

const CONSOLE_HREFS: ReadonlyMap<string, string> = new Map(Object.entries(CONSOLE_LINKS));

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A table entry as a whole token: not after a letter, digit, ".", "-", "_" or "/", and not before
 * a letter, digit, "-", "_", "/", or a "." that a letter or digit follows (so a sentence's full
 * stop or comma may follow it). The longest entry is tried first.
 */
const CONSOLE_PATTERN = new RegExp(
  `(?<![\\p{L}\\p{N}._/-])(?:${[...CONSOLE_HREFS.keys()]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|")})(?![\\p{L}\\p{N}_/-]|\\.[\\p{L}\\p{N}])`,
  "gu",
);

/** A piece of a registration step: bold or not, and a link (`href`, from CONSOLE_LINKS) or plain text. */
export interface RichSegment {
  text: string;
  bold: boolean;
  href?: string;
}

/**
 * `text` as `boldSegments` splits it, with each console address of CONSOLE_LINKS cut out as a
 * segment of its own that carries the table's `href`. Every other character stays plain text.
 */
export function richSegments(text: string): RichSegment[] {
  const out: RichSegment[] = [];
  for (const seg of boldSegments(text)) {
    let at = 0;
    for (const m of seg.text.matchAll(CONSOLE_PATTERN)) {
      const href = CONSOLE_HREFS.get(m[0]);
      const start = m.index ?? 0;
      if (href === undefined) continue;
      if (start > at) out.push({ text: seg.text.slice(at, start), bold: seg.bold });
      out.push({ text: m[0], bold: seg.bold, href });
      at = start + m[0].length;
    }
    if (at < seg.text.length) out.push({ text: seg.text.slice(at), bold: seg.bold });
  }
  return out;
}

/**
 * A fixed text for each code of `?oauth_error=` (src/api/oauth.ts OAuthErrorCode), except
 * `exchange`, which names the type's own fields (exchangeText).
 */
const CALLBACK_ERRORS: Record<string, string> = {
  denied: "Access was not granted at the sign-in page, so nothing was connected. Choose Connect again and allow access to continue.",
  state:
    "The sign-in could not be matched to a Connect started here: it is valid for 10 minutes, once, for the person who started it. Choose Connect again.",
  scope_missing:
    "Not all the access the app asks for was granted. Connect again and leave every permission ticked on the consent screen.",
  no_refresh_token: "The provider granted no lasting access (no refresh token). Check the app's permissions, then connect again.",
  account_mismatch:
    "You signed in with another account or drive than this remote uses, so it was not changed. Reconnect with the same account, or add the other one as a new remote.",
  remote_gone: "The remote was deleted while you were signing in. Add it again.",
  name_taken: "Another remote took that name while you were signing in. Connect again with another name.",
  conflict: "The remote was changed while you were reconnecting, so the new sign-in was not saved. Reconnect again.",
  provider:
    "The provider reported an error, or the account could not be read after signing in. Try again in a moment; if it keeps failing, check the app registration.",
  internal: "Something went wrong in the app while connecting. Try again.",
};

/** The text for a code this version does not know. */
export const CALLBACK_ERROR_UNKNOWN = "Connecting the remote failed. Try again.";

/** The text of `exchange`, with the type's names of its client ID and secret (secretWords). */
function exchangeText(type: OAuthType | undefined): string {
  const w = secretWords(type);
  return `The provider did not complete the sign-in. Check that the ${w.id}, the ${w.secret} and the redirect URI match the app registration, then connect again.`;
}

/**
 * The text of `provider`: pCloud's also names a region parameter the app does not know and an
 * account that `userinfo` did not confirm (both end a pCloud sign-in with `provider`).
 */
function providerText(type: OAuthType | undefined): string {
  switch (type) {
    case "pcloud":
      return PCLOUD_PROVIDER_ERROR;
    case "gdrive":
    case "onedrive":
    case "dropbox":
    case undefined:
      return CALLBACK_ERRORS["provider"]!;
    default:
      return unknownType(type);
  }
}

/** The error text of a `?oauth_error=` code; `type` (when the page knows it) names that type's fields. */
function callbackErrorText(code: string, type: OAuthType | undefined): string {
  if (code === "exchange") return exchangeText(type);
  if (code === "provider") return providerText(type);
  if (code === "account_mismatch" && type === "pcloud") return PCLOUD_ACCOUNT_MISMATCH;
  return Object.hasOwn(CALLBACK_ERRORS, code) ? CALLBACK_ERRORS[code]! : CALLBACK_ERROR_UNKNOWN;
}

/** A remote id as the Worker makes them (UUIDs); anything else in `connected` is not ours. */
const REMOTE_ID = /^[A-Za-z0-9-]{1,64}$/;

/** A count the Worker puts in `secret_updated` / `secret_failed`; anything else is dropped. */
const COUNT = /^\d{1,4}$/;

/** The success notice of the provider's return; the counts only after a reconnect with `sameApp`. */
export type CallbackOk = { kind: "ok"; remoteId: string; secretUpdated?: number; secretFailed?: number };

/** The error notice of the provider's return; `retry` only when the Worker kept the sign-in and the value has a token's shape. */
export type CallbackFailed = { kind: "error"; text: string; retry?: string };

/** A retry token as the Worker makes them (32 random bytes, base64url: 43 characters), with room. */
const RETRY_TOKEN = /^[A-Za-z0-9_-]{32,128}$/;

/**
 * `?connected=<id>` / `?oauth_error=<code>` → a notice (success or an actionable error text per
 * code), or null. Nothing from the URL but the code is used, and only to pick a fixed text. A
 * success also reads `secret_updated` and `secret_failed` (a reconnect that saved its client
 * secret for the other remotes of the app), each only when it is a count of 1 to 4 digits. An
 * error also reads `retry` (the token of the kept sign-in, for Try again), only when it has a
 * token's shape; a `retry` beside a success, or without an error, is ignored. `type`, when the
 * page knows which type the sign-in was for (the restored memo, or its remote in the list), puts
 * that type's names of the client ID and secret into the text (secretWords); without it the
 * words are "client ID" and "client secret".
 */
export function callbackNotice(search: string, type?: OAuthType): CallbackOk | CallbackFailed | null {
  const q = new URLSearchParams(search);
  const code = q.get("oauth_error");
  if (code !== null) {
    const failed: CallbackFailed = { kind: "error", text: callbackErrorText(code, type) };
    const retry = q.get("retry");
    if (retry !== null && RETRY_TOKEN.test(retry)) failed.retry = retry;
    return failed;
  }
  const id = q.get("connected");
  if (id === null || !REMOTE_ID.test(id)) return null;
  const notice: CallbackOk = { kind: "ok", remoteId: id };
  const updated = q.get("secret_updated");
  if (updated !== null && COUNT.test(updated)) notice.secretUpdated = Number(updated);
  const failed = q.get("secret_failed");
  if (failed !== null && COUNT.test(failed)) notice.secretFailed = Number(failed);
  return notice;
}

/** The query keys the provider's return leaves on /remotes; removed once read (the retry token with them). */
export const CALLBACK_KEYS = ["connected", "oauth_error", "secret_updated", "secret_failed", "retry"] as const;

/* ------------------------------------------------------------------ Try again and Edit */

export const TRY_AGAIN_LABEL = "Try again";
export const EDIT_LABEL = "Edit";
/** Under the notice while Try again is offered; `type` (when known) names its secret (secretWords). */
export function tryAgainHint(type?: OAuthType): string {
  return `Try again signs in with the same app and settings; nothing has to be typed. Edit goes back to the form, where ${secretWords(type).aSecret} you typed must be typed again: it is never kept in this browser.`;
}
/** tryAgainHint without a known type. */
export const TRY_AGAIN_HINT = tryAgainHint();
/** After POST /api/oauth/retry answered `retry_gone`, and when Try again is used twice. */
export function retryGoneText(type?: OAuthType): string {
  return `This sign-in can no longer be tried again: it is kept for 15 minutes, once. Use the form; ${secretWords(type).aSecret} must be typed again.`;
}
/** retryGoneText without a known type. */
export const RETRY_GONE_TEXT = retryGoneText();

/**
 * The notice text for a failed Try again: retryGoneText for `retry_gone`, else the API's message
 * (as a full sentence) followed by " Use Edit to change the details.", or, when the token is kept
 * and Try again stays (retryKeepsToken: no answer from the Worker), " Try again, or use Edit to
 * change the details."
 */
export function retryFailureText(code: string | undefined, message: string, type?: OAuthType): string {
  if (code === "retry_gone") return retryGoneText(type);
  return `${fullSentence(message)} ${retryKeepsToken(code) ? "Try again, or use Edit" : "Use Edit"} to change the details.`;
}

/**
 * Whether a failed Try again keeps its token: only when the request may not have reached the Worker
 * (`network`: no answer; `access_denied`: Cloudflare Access stopped it, a sign-in that expired), so
 * the kept request is still there and Try again stays. Any answer from the Worker consumed it.
 */
export function retryKeepsToken(code: string | undefined): boolean {
  return code === "network" || code === "access_denied";
}

/**
 * The buttons under the return's error notice: Try again while a token is held or a Try again is
 * in flight; Edit then too, and while the form was restored from the memo, and after a failed Try
 * again (whose text points at Edit).
 */
export function retryButtons(s: { tokenHeld: boolean; retrying: boolean; memoRestored: boolean; retryFailed: boolean }): {
  tryAgain: boolean;
  edit: boolean;
} {
  const tryAgain = s.tokenHeld || s.retrying;
  return { tryAgain, edit: tryAgain || s.memoRestored || s.retryFailed };
}

/** "1 other remote" · "3 other remotes". */
const otherRemotes = (n: number) => (n === 1 ? "1 other remote" : `${n} other remotes`);

/**
 * The sentence appended to the success notice after a reconnect with `sameApp` (callbackNotice's
 * counts); null when there are none (no `sameApp`). `type` (the reconnected remote's, when known)
 * names its secret (secretWords).
 */
export function secretSharedText(updated: number | undefined, failed: number | undefined, type?: OAuthType): string | null {
  if (updated === undefined && failed === undefined) return null;
  const u = updated ?? 0;
  const f = failed ?? 0;
  const them = f === 1 ? "it" : "them";
  const secret = secretWords(type).secret;
  if (u === 0 && f === 0) return "No other remote of this app was changed.";
  const advice = `reconnect ${them} with the same secret, or, if ${f === 1 ? "its" : "their"} saved settings cannot be read, delete ${them} and connect ${them} again`;
  if (u === 0) return `The ${secret} could not be saved for ${otherRemotes(f)}: ${advice}.`;
  const saved = `The ${secret} was also saved for ${otherRemotes(u)}.`;
  return f === 0 ? saved : `${saved} ${f} could not be changed: ${advice}.`;
}

/** The Reconnect panel's box (sameApp), ticked by default: "… for Photos" or "… for these 3 remotes"; `type` names its secret. */
export function shareSecretLabel(names: readonly string[], type?: OAuthType): string {
  return `Also save the ${secretWords(type).secret} for ${names.length === 1 ? (names[0] ?? "") : `these ${names.length} remotes`}`;
}

/** The hint under that box. */
export const SHARE_SECRET_HINT = "It is saved only after the sign-in succeeds, so a mistyped secret changes nothing.";

/** `search` without the callback keys ("" when nothing else is left), for history.replaceState. */
export function searchWithoutCallback(search: string): string {
  const q = new URLSearchParams(search);
  for (const k of CALLBACK_KEYS) q.delete(k);
  const rest = q.toString();
  return rest === "" ? "" : `?${rest}`;
}

/**
 * The text of a "Reconnect needed" badge, by the API's reason and (when known) the remote's type:
 * a Dropbox app secret does not expire, so its text has no Microsoft aside and names the app key
 * and app secret. A pCloud token has no expiry and is never refreshed (R3, R4): a refused one was
 * ended at pCloud (the app deleted under Linked Apps answers 2095, G19), so its text says that.
 */
export function reconnectText(reason: string | undefined, type?: OAuthType): string {
  if (reason === "client_rejected") {
    switch (type) {
      case "dropbox":
        return "Dropbox refused the app key or the app secret. Reconnect with a new app secret.";
      case "pcloud":
        // pCloud issues no new client secret (Q9): the remedy is the app's own details.
        return "pCloud refused the app's client ID or client secret. Check both under the app's Details in My Apps, then reconnect.";
      case "gdrive":
      case "onedrive":
      case undefined:
        return "The provider refused the app's client ID or secret (a Microsoft client secret may have expired). Reconnect with a new client secret.";
      default:
        return unknownType(type);
    }
  }
  switch (type) {
    case "pcloud":
      return PCLOUD_REFUSED_TEXT;
    case "gdrive":
    case "onedrive":
    case "dropbox":
    case undefined:
      return "Access was revoked or has expired. Reconnect to sign in again.";
    default:
      return unknownType(type);
  }
}

/**
 * The list line of a connected remote: "Google Drive · me@example.com", "OneDrive · personal ·
 * me@example.com", "Dropbox · team account · me@example.com", "pCloud · EU · me@example.com" (the
 * region "US" or "EU"; nothing for another value). Never an expiry (that is expiryNote's line, and
 * a Dropbox or pCloud access reports none).
 */
export function oauthLocation(type: OAuthType, config: Record<string, unknown> | null): string {
  if (config === null) return TYPE_NAMES[type];
  const account = typeof config["account"] === "string" ? config["account"] : "";
  let kind: string | null;
  switch (type) {
    case "gdrive":
      kind = null;
      break;
    case "onedrive": {
      const driveType = config["driveType"];
      kind = driveType === "personal" ? "personal" : driveType === "business" ? "work or school" : null;
      break;
    }
    case "dropbox":
      kind = config["team"] === true ? "team account" : null;
      break;
    case "pcloud": {
      const region = config["region"];
      kind = region === "us" ? "US" : region === "eu" ? "EU" : null;
      break;
    }
    default:
      return unknownType(type);
  }
  return [TYPE_NAMES[type], kind, account].filter((p) => p !== null && p !== "").join(" · ");
}

/** A standing note under a connected remote's row, or null: a Dropbox team member's account (DROPBOX_TEAM_NOTE). */
export function oauthRowNote(type: OAuthType, config: Record<string, unknown> | null): string | null {
  switch (type) {
    case "gdrive":
    case "onedrive":
      return null;
    case "dropbox":
      return config !== null && config["team"] === true ? DROPBOX_TEAM_NOTE : null;
    case "pcloud":
      return null;
    default:
      return unknownType(type);
  }
}

/**
 * The last sentence of the confirmation that deletes a connected remote: what stays at the
 * provider. pCloud's says where the user ends the sign-in (PCLOUD_DELETE_NOTE); it appears for
 * no other type, and theirs for no pCloud remote.
 */
export function deleteAccessNote(type: OAuthType): string {
  switch (type) {
    case "gdrive":
    case "onedrive":
    case "dropbox":
      return `The access you granted at ${PROVIDER_NAMES[type]} is not revoked: remove the app there if you no longer use it.`;
    case "pcloud":
      return PCLOUD_DELETE_NOTE;
    default:
      return unknownType(type);
  }
}

/**
 * The note a remote's row shows after a reconnect of it succeeded, until dismissed, or null:
 * pCloud's (PCLOUD_RECONNECTED_NOTE); no other type has one.
 */
export function reconnectedNote(type: OAuthType): string | null {
  switch (type) {
    case "gdrive":
    case "onedrive":
    case "dropbox":
      return null;
    case "pcloud":
      return PCLOUD_RECONNECTED_NOTE;
    default:
      return unknownType(type);
  }
}

/**
 * The form field a POST /api/oauth/start error is about, so it can be shown next to that input.
 * The app select (`appFrom`) answers for the server's appFrom refusals and for a chosen remote
 * whose stored settings cannot be read (`remote_credentials_unreadable`; a reconnect panel has
 * no such field and shows that one as a form error).
 */
export function oauthFieldOfError(code: string, message: string): string | undefined {
  if (code === "invalid_name" || code === "name_taken") return "name";
  if (code === "remote_credentials_unreadable") return "appFrom";
  if (code !== "invalid_config") return undefined;
  const first = (message.toLowerCase().split(/\s/)[0] ?? "").replace(/[^a-z]/g, "");
  if (first === "clientid") return "clientId";
  if (first === "clientsecret") return "clientSecret";
  if (first === "tenant") return "tenant";
  if (first === "appfrom") return "appFrom";
  return undefined;
}

/* ------------------------------------------------------------------ one app, several remotes */

/** One OAuth app the owner can reuse: the remotes of one type with one client ID (and, OneDrive, one tenant). */
export interface AppChoice {
  /** The remote sent as `appFrom`: the first of the group not flagged client_rejected, else the first. */
  remoteId: string;
  clientId: string;
  /** OneDrive only. */
  tenant: string | null;
  /** The names of every remote of the group, in list order. */
  names: string[];
  /** Every remote of the group is flagged client_rejected: its stored secret no longer works. */
  needsSecret: boolean;
}

/** A public config's non-empty client ID, or null (not an OAuth remote, unreadable, or none). */
function clientIdOf(r: PublicRemote): string | null {
  const id = r.config === null ? undefined : r.config["clientId"];
  return typeof id === "string" && id !== "" ? id : null;
}

/** The provider refused the stored client: the app's secret no longer works (reconnectText). */
const clientRejected = (r: PublicRemote) => r.reconnectReason === "client_rejected";

/**
 * The apps of `type` held by the remotes of the list, one per client ID (OneDrive: per client ID
 * and tenant, as the tenant must match the app's registration and is copied with it, Ruling R3;
 * a tenant that is not a string counts as "common", the server's default). In the order their
 * first remote appears. Read from the public configs only: no secret is involved.
 */
export function appChoices(remotes: readonly PublicRemote[], type: OAuthType): AppChoice[] {
  const groups = new Map<string, { clientId: string; tenant: string | null; members: PublicRemote[] }>();
  for (const r of remotes) {
    if (r.type !== type) continue;
    const clientId = clientIdOf(r);
    if (clientId === null) continue;
    const t = r.config?.["tenant"];
    const tenant = oauthFormKind(type).tenant ? (typeof t === "string" ? t : "common") : null;
    // JSON of the pair: no separator a client ID or tenant could contain can mix two groups.
    const key = JSON.stringify([clientId, tenant]);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { clientId, tenant, members: [r] });
    else group.members.push(r);
  }
  return [...groups.values()].map(({ clientId, tenant, members }) => {
    const usable = members.find((m) => !clientRejected(m));
    return {
      remoteId: (usable ?? members[0]!).id,
      clientId,
      tenant,
      names: members.map((m) => m.name),
      needsSecret: usable === undefined,
    };
  });
}

/** An account type's label ("Personal") for a stored tenant, or the tenant itself (an id or domain). */
export function tenantLabel(tenant: string): string {
  const kind = accountTypeOf(tenant);
  return kind === "tenant" ? tenant : (ACCOUNT_TYPES.find((a) => a.value === kind)?.label ?? tenant);
}

/** "Photos" · "Photos and Work" · "Photos, Work and Music" · "Photos, Work and 2 more". */
function namesText(names: readonly string[]): string {
  if (names.length <= 2) return names.join(" and ");
  if (names.length === 3) return `${names[0]}, ${names[1]} and ${names[2]}`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} more`;
}

/** "Photos" · "Photos and Work" · "Photos, Work and 2 more"; OneDrive adds " · Personal" (ACCOUNT_TYPES label, or the tenant itself). */
export function appChoiceLabel(type: OAuthType, c: AppChoice): string {
  const names = namesText(c.names);
  return oauthFormKind(type).tenant && c.tenant !== null ? `${names} · ${tenantLabel(c.tenant)}` : names;
}

/**
 * The effective `appFrom` of a form: "" (enter a client by hand) or the remoteId of a usable
 * choice (one whose secret still works). A chosen id that is no longer a usable choice falls
 * back to "". Not chosen yet (`null`): a client ID already in the form (from a settings file, or
 * typed) picks the usable app with that client ID (OneDrive: and that tenant), else by hand; a
 * typed secret means by hand; otherwise the first usable app (Ruling R6), else by hand.
 */
export function resolveApp(d: OAuthDraft, choices: readonly AppChoice[]): string {
  const usable = choices.filter((c) => !c.needsSecret);
  if (d.appFrom === "") return "";
  if (d.appFrom !== null) {
    const id = d.appFrom;
    return usable.some((c) => c.remoteId === id) ? id : "";
  }
  const clientId = d.clientId.trim();
  if (clientId !== "") {
    const tenant = d.tenant.trim();
    const byTenant = oauthFormKind(d.type).tenant;
    return usable.find((c) => c.clientId === clientId && (!byTenant || c.tenant === tenant))?.remoteId ?? "";
  }
  if (d.clientSecret !== "") return "";
  return usable[0]?.remoteId ?? "";
}

/**
 * The other remotes of `remote`'s type and client ID (any tenant: a client secret belongs to the
 * app, whatever account type each remote signs in with); [] for a non-OAuth or unreadable remote.
 */
export function sameAppRemotes(remotes: readonly PublicRemote[], remote: PublicRemote): PublicRemote[] {
  if (!isOAuthType(remote.type)) return [];
  const clientId = clientIdOf(remote);
  if (clientId === null) return [];
  return remotes.filter((r) => r.type === remote.type && r.id !== remote.id && clientIdOf(r) === clientId);
}

/** null for none; else "This app is also used by Photos and Work: when its client secret is renewed, Reconnect can save the new one for all of them." */
export function sameAppText(names: readonly string[], type?: OAuthType): string | null {
  if (names.length === 0) return null;
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  switch (type) {
    case "pcloud":
      // pCloud offers no way to make another Client secret (Q9): nothing is ever renewed.
      return `This app is also used by ${list}.`;
    case "gdrive":
    case "onedrive":
    case "dropbox":
    case undefined: {
      const secret = secretWords(type).secret;
      return names.length === 1
        ? `This app is also used by ${list}: when its ${secret} is renewed, Reconnect can save the new one for it too.`
        : `This app is also used by ${list}: when its ${secret} is renewed, Reconnect can save the new one for all of them.`;
    }
    default:
      return unknownType(type);
  }
}

/* ------------------------------------------------------------------ one pCloud sign-in per app and account (R22) */

/** A public config's account (the email shown), or "" (none, or not a string). */
function accountOf(r: PublicRemote): string {
  const a = r.config === null ? undefined : r.config["account"];
  return typeof a === "string" ? a : "";
}

/**
 * The connect form's warning for a pCloud remote whose app (the chosen one, or a client ID typed)
 * is that of pCloud remotes already there, or null: none of them, no client ID, or remotes of
 * another type only (their client IDs are other providers' apps). The account is not known before
 * the sign-in (pCloud's own session decides it), so it names every pCloud remote of that client ID.
 * One wording when they all use one account (one remote, or several), another when they use
 * several (the plan's 10.3 drafts, and the owner's wording of 2026-12-18 for several accounts).
 * An account is the shown email with the region: the public config carries no account id (see
 * pcloudReconnectWarning for what that leaves out).
 */
export function pcloudSameAppWarning(remotes: readonly PublicRemote[], clientId: string): string | null {
  const id = clientId.trim();
  if (id === "") return null;
  const same = remotes.filter((r) => r.type === "pcloud" && clientIdOf(r) === id);
  if (same.length === 0) return null;
  const names = namesText(same.map((r) => r.name));
  const tail = "One remote is enough for one pCloud account: every job can choose its own folder.";
  // One account is one email in one region (a token of one region is refused at the other's host).
  if (new Set(same.map((r) => JSON.stringify([accountOf(r), r.config?.["region"] ?? null]))).size > 1) {
    return `pCloud keeps one sign-in for each app and account. ${names} use this app with different pCloud accounts. If your browser is signed in to the account of one of them, every one of them with that account stops working until it is reconnected, and reconnecting any of those remotes stops this one. ${tail}`;
  }
  return same.length === 1
    ? `pCloud keeps one sign-in for each app and account. If your browser is signed in to the pCloud account that ${names} uses, that remote stops working until it is reconnected, and reconnecting it stops this one. ${tail}`
    : `pCloud keeps one sign-in for each app and account. If your browser is signed in to the pCloud account that ${names} use, those remotes stop working until they are reconnected, and reconnecting one of them stops this one. ${tail}`;
}

/** The connect form's warning above Connect for `type` (pcloudSameAppWarning), or null; only pCloud has one. */
export function connectSignInWarning(type: OAuthType, remotes: readonly PublicRemote[], clientId: string): string | null {
  switch (type) {
    case "gdrive":
    case "onedrive":
    case "dropbox":
      return null;
    case "pcloud":
      return pcloudSameAppWarning(remotes, clientId);
    default:
      return unknownType(type);
  }
}

/**
 * The Reconnect panel's warning for a pCloud remote, or null: the other pCloud remotes with the
 * same client ID, account and region (the public configs carry all three; R20 holds a reconnect to
 * them), whose sign-in this reconnect ends (R22); then the other pCloud remotes of the same client
 * ID with another account or region (audit A L2): pCloud shows no account chooser, so a browser
 * signed in to one of their accounts signs that one in, which ends its sign-in, and the callback
 * refuses it for this remote (`account_mismatch`). null for another type, or when none matches.
 * Known limit: "the same account" is the shown email, since the public config holds no account id
 * (the userid stays on the server). An email changed at pCloud between two sign-ins makes one
 * account look like two: this warning is then missed, and the connect warning reads "different
 * pCloud accounts".
 */
export function pcloudReconnectWarning(remotes: readonly PublicRemote[], remote: PublicRemote): string | null {
  if (remote.type !== "pcloud" || remote.config === null) return null;
  const clientId = clientIdOf(remote);
  const account = accountOf(remote);
  const region = remote.config["region"];
  if (clientId === null || account === "") return null;
  const sameApp = remotes.filter((r) => r.type === "pcloud" && r.id !== remote.id && clientIdOf(r) === clientId);
  const isSameAccount = (r: PublicRemote) => accountOf(r) === account && r.config?.["region"] === region;
  const same = sameApp.filter(isSameAccount);
  const other = sameApp.filter((r) => !isSameAccount(r));
  const lines: string[] = [];
  if (same.length > 0) {
    const names = namesText(same.map((r) => r.name));
    lines.push(
      same.length === 1
        ? `Reconnecting ends the sign-in of ${names}, which uses the same pCloud app and account.`
        : `Reconnecting ends the sign-in of ${names}, which use the same pCloud app and account.`,
    );
  }
  if (other.length > 0) {
    const names = namesText(other.map((r) => r.name));
    lines.push(
      other.length === 1
        ? `pCloud signs in the account your browser is signed in to. If that is the account of ${names}, which uses the same pCloud app, ${names} stops working until it is reconnected, and this remote is not changed.`
        : `pCloud signs in the account your browser is signed in to. If that is the account of one of ${names}, which use the same pCloud app, the ones with that account stop working until they are reconnected, and this remote is not changed.`,
    );
  }
  return lines.length === 0 ? null : lines.join(" ");
}

/**
 * The Reconnect panel's "also used by" line (sameAppText for `others`, the remotes of the same
 * app, sameAppRemotes), or null. pCloud: null while pcloudReconnectWarning shows, as that warning
 * names every other pCloud remote of the client ID (same account or another) and pCloud renews
 * no secret, so the panel says it once. A remote the warning would not name keeps the line.
 */
export function reconnectSameAppText(others: readonly PublicRemote[], remote: PublicRemote, type: OAuthType): string | null {
  const clientId = clientIdOf(remote);
  const allNamed = others.every((o) => o.type === "pcloud" && clientId !== null && clientIdOf(o) === clientId);
  if (type === "pcloud" && allNamed && pcloudReconnectWarning(others, remote) !== null) return null;
  return sameAppText(
    others.map((o) => o.name),
    type,
  );
}

/**
 * The Reconnect panel's secret field: its label and hint. Google, Microsoft and Dropbox ask for a
 * new secret (one may expire, or be replaced); pCloud offers no way to make another Client secret
 * and its secret has no expiry (Q9), so its field takes the saved one again, only when that is wrong.
 */
export function reconnectSecretField(type: OAuthType): { label: string; hint: string } {
  switch (type) {
    case "gdrive":
    case "onedrive":
    case "dropbox":
      return {
        label: `New ${oauthFormKind(type).clientSecretName}`,
        hint: "Only if you created a new one (for example, the old one expired). Leave empty to keep the saved secret.",
      };
    case "pcloud":
      return {
        label: "Client secret",
        hint: "Only if the saved one is wrong: copy it again from the app's Details in My Apps, which offers no way to make another one. Leave empty to keep the saved secret.",
      };
    default:
      return unknownType(type);
  }
}
