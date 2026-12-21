/**
 * Remotes (spec §9.2): the list (status chip, Test, Edit, Delete) beside an always-visible
 * add/edit form. Secrets are write-only: the API never returns them, the form never shows a
 * stored one, and a typed secret is dropped from state as soon as a save finishes or the form
 * is cancelled.
 *
 * The API can only test a saved remote, so the form offers "Save and test". Test results are
 * kept per remote for the page session (see test-results.ts): the API stores none.
 *
 * SFTP (Plan 3B): the server's host key is fetched (no login), shown in full, and must be compared
 * by the user with the server's real fingerprint, obtained another way, and confirmed before the
 * remote can be saved with it as its pin. Changing the host, port or pin needs the password or
 * key typed again (the API refuses to send a saved one to another server); the form also asks
 * for it after a user change, its own stricter rule (the API would keep it). Under the folder,
 * "This server takes whole files only" (plan 2026-12-04), sent on every save (remote-form.ts).
 * A save refused while a job using the remote runs (409 run_active) says so (SAVE_RUN_ACTIVE).
 *
 * Google Drive, OneDrive (Plan 3C), Dropbox and pCloud (their plans' Task 8) are connected, not saved: the
 * connect form (ConnectForm) guides the registration of the user's own app, then "Connect" starts the flow on the server and
 * navigates the whole page to the provider's sign-in (never a popup). The provider's return lands
 * on /remotes?connected=<id> or ?oauth_error=<code>: read once on mount, shown as a notice, and
 * removed from the address. The registration steps' console addresses are links that open in a
 * new tab, their targets from a fixed table (`Rich`, oauth-form.ts richSegments; 10.12). Their rows offer Reconnect (optionally with a new client secret) and
 * Rename instead of Edit; a "Reconnect needed" badge shows when the provider refused the stored
 * authorization. When the provider reported when the access expires (`accessExpiresAt`: Google,
 * for an app in Testing), the row says so under its notes ("Access expires in 2 days 3 h", or
 * "Access expired … Reconnect it."), in the warning colour once within WARN_WITHIN_MS (2 days) or
 * past it; nothing when none was reported, and nothing on a row that needs a reconnect while the
 * reported time is still ahead (expiryNote, shared/expiry-text.ts). One app can serve several accounts: the connect form can use the app of an
 * existing remote of the type (the Worker copies its client; no secret reaches the page), and a
 * row whose app other remotes share names them (computed from the public client IDs).
 *
 * What a delete leaves at the provider is the last sentence of the delete confirmation
 * (deleteAccessNote): for pCloud, where the user ends the sign-in (Settings, Linked Apps), since
 * StorageRelay cannot. After a reconnect that succeeded, the row of a type with a reconnectedNote
 * (pCloud: the earlier sign-in is expected to have ended; Linked Apps is the sure way) shows it once,
 * with a Dismiss button; the page tells a reconnect from a connect by the reconnect memo of that remote (connect-memo.ts
 * reconnectedRemoteId), so the note is in this page's state only and a reload does not bring it
 * back.
 *
 * A stored remote of a type this build does not know (the API marks it `unknown`; the database
 * was written by a newer build) is listed after the others with its name, the stored type, a note
 * (UNKNOWN_TYPE_NOTE) and Delete only: nothing of it can be read, tested, edited or browsed here.
 *
 * A failed sign-in does not cost the form (connect-memo.ts, Ruling R10): just before Connect or
 * Continue leaves for the provider, the form's non-secret fields are remembered in this tab's
 * sessionStorage (a connect: type, name, client ID, tenant, "Encode special names", the app
 * choice; a reconnect: the remote's id and the "Also save the client secret" box). The client
 * secret is never part of it, so a restored form asks for it again (restoredNote). The memo is
 * read once, when the page mounts, and only on an error return or on the first Remotes mount of a
 * document loaded by Back/Forward on /remotes (a connect memo opens the connect form with its
 * fields; a reconnect memo opens that row's Reconnect panel, at once on Back/Forward, through
 * the notice's Edit on an error return); never on an ordinary visit or a reload. A
 * back/forward-cache restore keeps the page's own state and reads nothing. It is removed on a
 * successful return, when another type is picked in the restored form, when the reopened
 * Reconnect panel is cancelled, when its remote is not in the list, when a write fails, and when
 * it is stale (an hour) or malformed, which every mount checks. Without storage the page behaves
 * as before.
 *
 * Try again and Edit (Rulings R7, R8): a failed sign-in the Worker kept returns with a `retry`
 * token beside the error code. It leaves the address with the code and lives only in this page's
 * memory (React state, mirrored in a ref for the handlers): never in sessionStorage,
 * `history.state`, an attribute or a log. Under the error notice, **Try again** (while a token is
 * held) asks /api/oauth/retry for a new sign-in URL with the same app and settings and goes there;
 * **Edit** (while a token is held or the form was restored) discards the kept sign-in and goes
 * back to the form or to the remembered row's Reconnect panel. A failed Try again shows a fixed
 * text (RETRY_GONE_TEXT, retryFailureText) and keeps Edit; one that got no answer from the Worker
 * (no connection, an expired Access sign-in: retryKeepsToken) keeps Try again too. Any other
 * notice drops both buttons and discards a held token; a Try again still in flight then neither
 * navigates nor replaces that notice, and one that comes back after the page was left does not
 * navigate either.
 *
 * Settings import (Plan 3D decision 16): "Add this remote…" on the Settings page opens this page
 * with `history.state` naming a remote of the settings file (never the URL). The add form, or for
 * Google Drive and OneDrive the Connect form, starts pre-filled from it with every secret empty; an
 * SFTP pin from the file is only compared with the key the user fetches, never taken as confirmed.
 *
 * Each row links to Browse for that remote (Plan 3D): its files with names decrypted where they can be.
 *
 * A WebDAV remote whose URL points at pCloud (no longer a preset) shows a warning under the URL
 * (pcloudWebdavNote); the remote itself opens as Custom and is saved unchanged.
 */
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  ApiFailure,
  createRemote,
  deleteRemote,
  discardOAuthRetry,
  fetchSftpHostKey,
  isOAuthType,
  isUnknownTypeRemote,
  listAllRemotes,
  renameRemote,
  retryOAuth,
  startOAuth,
  testRemote,
  updateOAuthRemote,
  updateRemote,
  type FormRemoteType,
  type OAuthType,
  type PublicRemote,
  type RemoteType,
  type SftpHostKey,
  type UnknownTypeRemote,
} from "../api.js";
import {
  clearMemo,
  draftFromMemo,
  dropStaleMemo,
  landedOnRemotes,
  readMemo,
  reconnectedRemoteId,
  reopenedNote,
  restoredNote,
  RESTORED_NOTE_REUSE,
  saveConnectMemo,
  saveReconnectMemo,
  shouldRestore,
  takeFirstLoad,
  type ConnectMemo,
  type Memo,
} from "../connect-memo.js";
import {
  ACCOUNT_TYPES,
  accountTypeOf,
  appChoiceLabel,
  appChoices,
  callbackNotice,
  connectSignInWarning,
  deleteAccessNote,
  EDIT_LABEL,
  emptyOAuthDraft,
  oauthFormKind,
  oauthRowNote,
  pcloudReconnectWarning,
  reconnectSameAppText,
  PROVIDER_NAMES,
  reconnectedNote,
  reconnectSecretField,
  retryButtons,
  retryFailureText,
  retryKeepsToken,
  richSegments,
  tryAgainHint,
  needsSecretText,
  TRY_AGAIN_LABEL,
  oauthDraftFromImported,
  isAuthorizeUrl,
  oauthFieldOfError,
  oauthLocation,
  reconnectText,
  resolveApp,
  sameAppRemotes,
  sameAppText,
  redirectUriOf,
  registrationSteps,
  searchWithoutCallback,
  secretSharedText,
  SHARE_SECRET_HINT,
  shareSecretLabel,
  startBody,
  tenantLabel,
  TYPE_NAMES,
  validateOAuthDraft,
  type AccountType,
  type OAuthDraft,
  type RichSegment,
} from "../oauth-form.js";
import { expiryNote } from "../../../shared/expiry-text.js";
import { visibleName } from "../listing.js";
import { isSftpHostKeyType } from "../../../shared/sftp-host-keys.js";
import { HOST_KEY_INTERCEPT_WARNING } from "../progress.js";
import { Link } from "../router.js";
import {
  CUSTOM,
  credentialLabels,
  deleteFailureMessage,
  detailLine,
  WEBDAV_SIZE_NOTE,
  draftFromImported,
  draftFromRemote,
  emptyDraft,
  encodingChange,
  ENCODING_CONFIRM_ERROR,
  ENCODING_CONFIRM_LABEL,
  ENCODING_CONFIRM_TEXT,
  ENCODING_HINTS,
  OPTION_LABEL,
  applyFetchedHostKey,
  withOrdinaryFetchStarted,
  hostKeyFileOf,
  hostKeyTypeLine,
  importedHostKeyType,
  otherKeyText,
  savedHostKeyType,
  SFTP_KEY_HINT,
  STRONGEST_CHANGED_TEXT,
  strongestNoAnswerText,
  STRONGEST_KEY_HINT,
  STRONGEST_KEY_LABEL,
  weakRsaText,
  pcloudWebdavNote,
  fieldOfError,
  fullSentence,
  hostKeyView,
  importedHostKey,
  inSentence,
  isFormType,
  keepSavedHostKey,
  placeholdersOf,
  presetHelp,
  presetOptions,
  resolvedConfig,
  saveFailureMessage,
  savedHostKey,
  secretMode,
  selectAuth,
  selectPreset,
  selectType,
  serviceUrlOf,
  setVar,
  sftpAddress,
  sftpAddressReady,
  sftpHostPreview,
  sftpLocation,
  sftpSecretAgain,
  savedTestNotice,
  shownField,
  toRequest,
  updateSftp,
  validateDraft,
  varLabel,
  WHOLE_FILES_HINT,
  WHOLE_FILES_LABEL,
  withoutSecrets,
  type Draft,
  type FieldErrors,
  type NoticeTone,
  type S3Fields,
  type SftpFields,
  type WebdavFields,
} from "../remote-form.js";
import {
  IMPORT_CHOOSE_AGAIN,
  IMPORT_CONNECT_NOTICE,
  IMPORT_FORM_NOTICE,
  importedRemoteFromState,
  markImportConnect,
  takeImportConnect,
  type FlagStore,
  type ImportedRemote,
} from "../settings-file.js";
import {
  clearTestResult,
  getTestResult,
  setTestResult,
  statusChip,
  subscribeTestResults,
  type TestState,
} from "../test-results.js";
import { UNKNOWN_TYPE_NOTE } from "../text.js";

function messageOf(err: unknown): string {
  return err instanceof ApiFailure ? err.message : "Something went wrong — reload the page";
}

function withoutError(errors: FieldErrors, field: string): FieldErrors {
  if (!(field in errors)) return errors;
  const next = { ...errors };
  delete next[field];
  return next;
}

const TYPE_LABELS: Record<RemoteType, string> = { s3: "S3-compatible", webdav: "WebDAV", sftp: "SFTP", ...TYPE_NAMES };
const TYPES: readonly RemoteType[] = ["s3", "webdav", "sftp", "gdrive", "onedrive", "dropbox", "pcloud"];

/** Shown instead of navigating when the server's answer is not a Google, Microsoft, Dropbox or pCloud sign-in URL. */
const UNEXPECTED_SIGN_IN = "The app answered with an unexpected sign-in address, so it was not opened. Reload the page and try again.";

/**
 * What a row says under the name: "WebDAV · host/path", "S3-compatible · bucket/prefix · host",
 * "SFTP · user@host" or "Google Drive · account".
 */
function locationOf(remote: PublicRemote): string {
  const type = remote.type;
  if (isOAuthType(type)) return oauthLocation(type, remote.config);
  if (remote.config === null) return TYPE_LABELS[type];
  if (type === "sftp") return sftpLocation(remote.config);
  const url = serviceUrlOf(type, remote.config);
  let host = url;
  try {
    const u = new URL(url);
    host = type === "s3" ? u.host : `${u.host}${u.pathname === "/" ? "" : u.pathname}`;
  } catch {
    // shown as stored
  }
  if (type === "webdav") return `WebDAV · ${host}`;
  const bucket = typeof remote.config["bucket"] === "string" ? remote.config["bucket"] : "";
  const prefix = typeof remote.config["prefix"] === "string" && remote.config["prefix"] !== "" ? `/${remote.config["prefix"]}` : "";
  return `S3-compatible · bucket ${bucket}${prefix} · ${host}`;
}

/** Runs a connection test and records the result for the row's chip. */
async function runTest(id: string): Promise<TestState> {
  setTestResult(id, { state: "running" });
  let result: TestState;
  try {
    const r = await testRemote(id);
    if (!r.ok) result = { state: "failed", detail: r.detail };
    else result = r.note === undefined || r.note === "" ? { state: "ok" } : { state: "ok", note: r.note };
  } catch (err) {
    result = { state: "failed", detail: messageOf(err) };
  }
  setTestResult(id, result);
  return result;
}

function useTestResult(id: string): TestState {
  return useSyncExternalStore(subscribeTestResults, () => getTestResult(id));
}

/* ------------------------------------------------------------------ form pieces */

interface TextFieldProps {
  name: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  errors: FieldErrors;
  required: boolean;
  hint?: ReactNode;
  type?: "text" | "password" | "url" | "email";
  placeholder?: string;
  autoComplete?: string;
  mono?: boolean;
  wide?: boolean;
  inputMode?: "numeric";
  inputRef?: (el: HTMLInputElement | null) => void;
}

function TextField(props: TextFieldProps) {
  const id = useId();
  const error = props.errors[props.name];
  const describedBy = [props.hint !== undefined ? `${id}-hint` : "", error !== undefined ? `${id}-error` : ""]
    .filter(Boolean)
    .join(" ");
  const classes = ["field", error === undefined ? "" : "field-invalid", props.wide ? "field-wide" : ""].filter(Boolean).join(" ");
  return (
    <div className={classes}>
      <label htmlFor={id}>
        {props.label}
        {!props.required && <span className="optional"> (optional)</span>}
      </label>
      <input
        id={id}
        name={props.name}
        ref={props.inputRef}
        className={props.mono ? "mono" : undefined}
        type={props.type ?? "text"}
        inputMode={props.inputMode}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        placeholder={props.placeholder}
        autoComplete={props.autoComplete ?? "off"}
        spellCheck={false}
        autoCapitalize="off"
        aria-invalid={error !== undefined}
        aria-describedby={describedBy === "" ? undefined : describedBy}
        required={props.required}
        data-field={props.name}
      />
      {props.hint !== undefined && (
        <p className="hint" id={`${id}-hint`}>
          {props.hint}
        </p>
      )}
      {error !== undefined && (
        <p className="field-error" id={`${id}-error`}>
          {error}
        </p>
      )}
    </div>
  );
}

/** A multi-line monospace box (an SSH private key): always full width, never spell-checked or autofilled. */
function TextAreaField(props: {
  name: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  errors: FieldErrors;
  required: boolean;
  hint?: ReactNode;
  placeholder?: string;
  inputRef?: (el: HTMLTextAreaElement | null) => void;
}) {
  const id = useId();
  const error = props.errors[props.name];
  const describedBy = [props.hint !== undefined ? `${id}-hint` : "", error !== undefined ? `${id}-error` : ""]
    .filter(Boolean)
    .join(" ");
  return (
    <div className={error === undefined ? "field field-wide" : "field field-wide field-invalid"}>
      <label htmlFor={id}>
        {props.label}
        {!props.required && <span className="optional"> (optional)</span>}
      </label>
      <textarea
        id={id}
        name={props.name}
        ref={props.inputRef}
        className="mono"
        rows={6}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        placeholder={props.placeholder}
        autoComplete="off"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        aria-invalid={error !== undefined}
        aria-describedby={describedBy === "" ? undefined : describedBy}
        required={props.required}
        data-field={props.name}
      />
      {props.hint !== undefined && (
        <p className="hint" id={`${id}-hint`}>
          {props.hint}
        </p>
      )}
      {error !== undefined && (
        <p className="field-error" id={`${id}-error`}>
          {error}
        </p>
      )}
    </div>
  );
}

function CheckField(props: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  /** The error key this box answers to (`data-field`, so a failed save can focus it). */
  field?: string;
  error?: string | undefined;
}) {
  const id = useId();
  const describedBy = [props.hint !== undefined ? `${id}-hint` : "", props.error !== undefined ? `${id}-error` : ""]
    .filter(Boolean)
    .join(" ");
  return (
    <div className="field-check">
      <input
        id={id}
        type="checkbox"
        checked={props.checked}
        onChange={(e) => props.onChange(e.target.checked)}
        aria-invalid={props.error !== undefined ? true : undefined}
        aria-describedby={describedBy === "" ? undefined : describedBy}
        data-field={props.field}
      />
      <label htmlFor={id}>{props.label}</label>
      {props.hint !== undefined && (
        <p className="hint" id={`${id}-hint`}>
          {props.hint}
        </p>
      )}
      {props.error !== undefined && (
        <p className="field-error" id={`${id}-error`}>
          {props.error}
        </p>
      )}
    </div>
  );
}

/**
 * "Encode special names" (OPTION_LABEL) with its hint, and, while the box differs from the saved
 * remote's value (encodingChange), the confirmation box of that direction in a status region: a
 * short label (ENCODING_CONFIRM_LABEL) with the long text (ENCODING_CONFIRM_TEXT) as its hint,
 * referenced by aria-describedby. An unticked confirmation shows `error` (ENCODING_CONFIRM_ERROR,
 * field key `encodeNames`).
 */
function EncodeNamesField(props: {
  type: "s3" | "gdrive" | "onedrive";
  checked: boolean;
  onChange: (v: boolean) => void;
  /** encodingChange(existing, checked): the confirmation is shown when not null. */
  change: "on" | "off" | null;
  confirmed: boolean;
  onConfirm: (v: boolean) => void;
  error?: string | undefined;
}) {
  return (
    <>
      <CheckField label={OPTION_LABEL} hint={ENCODING_HINTS[props.type]} checked={props.checked} onChange={props.onChange} />
      {props.change !== null && (
        <div role="status">
          <CheckField
            label={ENCODING_CONFIRM_LABEL[props.change]}
            hint={ENCODING_CONFIRM_TEXT[props.change]}
            checked={props.confirmed}
            onChange={props.onConfirm}
            field="encodeNames"
            error={props.error}
          />
        </div>
      )}
    </>
  );
}

/** The URL a preset builds, with unfilled placeholders marked. */
function UrlPreview(props: { label: string; url: string; error?: string | undefined }) {
  const parts = props.url.split(/(<[a-z]+>)/g);
  return (
    <div className={props.error === undefined ? "preview field-wide" : "preview field-wide field-invalid"}>
      <span className="preview-label">{props.label}</span>
      <code className="preview-url">
        {parts.map((part, i) =>
          /^<[a-z]+>$/.test(part) ? (
            <mark key={i} className="placeholder">
              {part}
            </mark>
          ) : (
            <span key={i}>{part}</span>
          ),
        )}
      </code>
      {props.error !== undefined && (
        <p className="field-error" role="alert">
          {props.error}
        </p>
      )}
    </div>
  );
}

/**
 * The SFTP host key: fetch it (no login), show its type and full fingerprint, and have the user
 * compare it with the server's real one, obtained another way, and tick the confirmation. On an
 * edit the saved pin is shown as confirmed; fetching again asks for the saved key's type (Ruling 5)
 * and says whether the server still shows it, and a different key can be dropped again with
 * "Keep the saved key". Beside a pin, "Use the server's strongest key" fetches in the app's own
 * order (Ruling 6); after an ordinary fetch here, answered or failed, a key it did not return gets the
 * warning (Ruling 10).
 */
function HostKeyPanel(props: {
  draft: Draft;
  /** The saved remote's pin for the current host and port (savedHostKey), or null. */
  saved: string | null;
  /** The type saved with `saved` (savedHostKeyType / importedHostKeyType; "" for none), or null. */
  savedType: string | null;
  /** `saved` is a settings file's pin (importedHostKey): compared with, never taken as confirmed. */
  fromFile: boolean;
  errors: FieldErrors;
  /** `address`: the sftpAddress the key was fetched for (the draft may have moved on since); `strongest`: which button. */
  onFetched: (key: SftpHostKey, address: string, strongest: boolean) => void;
  /** An ordinary fetch was started for `address`: recorded before the answer, so a failed one counts too (Ruling 10). */
  onOrdinaryFetchStarted: (address: string) => void;
  onAddressError: (field: "host" | "port", message: string) => void;
  onConfirm: (confirmed: boolean) => void;
  onKeepSaved: () => void;
}) {
  const id = useId();
  const [fetching, setFetching] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  /** The last fetch's fingerprint and the API's notice for it. */
  const [fetched, setFetched] = useState<{ sha256: string; notice: string } | null>(null);
  const s = props.draft.sftp;
  const view = hostKeyView(props.draft, props.saved, fetched, { fromFile: props.fromFile, savedType: props.savedType, fetching });
  const fromFile = props.fromFile;
  const fetchButtonRef = useRef<HTMLButtonElement>(null);
  const error = props.errors["hostKey"];
  const ready = sftpAddressReady(props.draft);
  const host = s.host.trim();
  const port = s.port.trim();

  /** `strongest`: "Use the server's strongest key" (no saved type sent); else beside a pin its type is asked for first. */
  const fetchKey = async (strongest: boolean) => {
    if (fetching || !ready) return;
    // Read once, at the click, with the address: a late answer is judged against what was asked.
    const address = sftpAddress(s.host, s.port);
    const savedType = !strongest && props.saved !== null ? (props.savedType ?? "") : undefined;
    setFetching(true);
    setFetchError(null);
    if (!strongest) props.onOrdinaryFetchStarted(address);
    try {
      const key = await fetchSftpHostKey(host, Number(port), savedType);
      setFetched({ sha256: key.sha256, notice: key.notice });
      props.onFetched(key, address, strongest);
    } catch (err) {
      const field = err instanceof ApiFailure ? fieldOfError(err, "sftp") : undefined;
      if (field === "host" || field === "port") props.onAddressError(field, messageOf(err));
      else setFetchError(messageOf(err));
    } finally {
      setFetching(false);
    }
  };

  return (
    <section className={error === undefined ? "hostkey field-wide" : "hostkey hostkey-invalid field-wide"} aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`} className="hostkey-title">
        Host key
      </h3>
      <p className="hint">
        The server's fingerprint is saved with this remote. Every connection checks it before any password or key is sent.
      </p>
      {fromFile && props.saved !== null && (
        <p className="hint">
          The settings file names a key for this server. Fetch the server's key: the form says whether it is the same one. Compare it
          and confirm it either way.
        </p>
      )}

      <div aria-live="polite" className="live hostkey-live">
        {view.shown && (
          <div className="hostkey-print">
            <span className="hostkey-type">{hostKeyTypeLine(s)}</span>
            <code className="hostkey-value">{s.hostKey}</code>
          </div>
        )}
        {fromFile && view.isSaved && (
          <p className="hostkey-status">
            <span className="chip chip-info">Same as in the settings file</span>
          </p>
        )}
        {!fromFile && view.isSaved && view.state === "confirmed" && (
          <p className="hostkey-status">
            <span className="chip chip-ok">Confirmed</span> <span className="hint">You compared and confirmed this key when the remote was saved.</span>
          </p>
        )}
        {!fromFile && view.state === "matches-saved" && (
          <p className="hostkey-status">
            <span className="chip chip-ok">Matches the saved key</span>
          </p>
        )}
        {view.weakRsa && <p className="alert alert-warn">{weakRsaText(s.hostKeyBits)}</p>}
        {fetchError !== null && <p className="alert alert-error">{fetchError}</p>}
      </div>

      {/* Not a polite update: a key that is not the saved one is announced at once. */}
      {view.differs && (
        <div className="hostkey-mismatch" role="alert">
          <p className="hostkey-mismatch-title">
            {fromFile
              ? "This is NOT the key named in the settings file. Only continue if you know the server's key changed since the export."
              : "This is NOT the key saved with this remote. Only continue if you changed the server's key yourself."}
          </p>
          {view.strongestChanged && <p>{STRONGEST_CHANGED_TEXT}</p>}
          {view.strongestNoAnswer && <p>{strongestNoAnswerText(fromFile)}</p>}
          {isSftpHostKeyType(s.hostKeyType) && <p>The answer shows an {s.hostKeyType} key.</p>}
          <p>{HOST_KEY_INTERCEPT_WARNING}</p>
          {view.offerKeep && (
            <button
              type="button"
              className="button button-danger-outline"
              onClick={() => {
                props.onKeepSaved();
                // The warning and this button go away: keep focus in the panel.
                requestAnimationFrame(() => fetchButtonRef.current?.focus());
              }}
            >
              Keep the saved key
            </button>
          )}
        </div>
      )}

      {view.askConfirm && (
        <>
          {view.notice !== null && <p className="alert alert-warn">{view.notice}</p>}
          {view.otherKey && (
            <div className="alert alert-info">
              <p>{otherKeyText(s.hostKeyType, fromFile)}</p>
              {view.offerKeep && (
                <button
                  type="button"
                  className="button"
                  onClick={() => {
                    props.onKeepSaved();
                    requestAnimationFrame(() => fetchButtonRef.current?.focus());
                  }}
                >
                  Keep the saved key
                </button>
              )}
            </div>
          )}
          <p className="hint">
            Compare this with the server's own key before you continue. On the server:{" "}
            {hostKeyFileOf(s.hostKeyType) !== null ? (
              <code>ssh-keygen -lf {hostKeyFileOf(s.hostKeyType)}</code>
            ) : (
              <>
                <code>ssh-keygen -lf /etc/ssh/ssh_host_&lt;type&gt;_key.pub</code> for each key type the server has
              </>
            )}
            . From a computer you trust:{" "}
            <code>
              ssh-keyscan -p {port} {host} | ssh-keygen -lf -
            </code>
            .
          </p>
          <div className="field-check">
            <input
              id={`${id}-confirm`}
              type="checkbox"
              checked={s.confirmed}
              onChange={(e) => props.onConfirm(e.target.checked)}
              aria-invalid={error !== undefined}
              aria-describedby={error === undefined ? undefined : `${id}-error`}
              data-field="hostKey"
            />
            <label htmlFor={`${id}-confirm`}>I compared the fingerprint and it matches</label>
          </div>
        </>
      )}

      <div className="hostkey-actions">
        <button
          ref={fetchButtonRef}
          type="button"
          className="button"
          disabled={!ready || fetching}
          onClick={() => void fetchKey(false)}
          aria-describedby={error === undefined ? undefined : `${id}-error`}
          {...(view.askConfirm ? {} : { "data-field": "hostKey" })}
        >
          {fetching ? "Fetching…" : view.fetchLabel}
        </button>
        {props.saved !== null && (
          <button
            type="button"
            className="button"
            disabled={!ready || fetching}
            onClick={() => void fetchKey(true)}
            aria-describedby={`${id}-strongest`}
          >
            {STRONGEST_KEY_LABEL}
          </button>
        )}
        {!ready && (
          <span className="hint">{props.draft.preset === CUSTOM ? "Enter the host and port first." : "Fill in the fields above and the port first."}</span>
        )}
      </div>
      {props.saved !== null && (
        <p className="hint" id={`${id}-strongest`}>
          {STRONGEST_KEY_HINT}
        </p>
      )}
      {error !== undefined && (
        <p className="field-error" id={`${id}-error`}>
          {error}
        </p>
      )}
    </section>
  );
}

/** The remote type selector shared by the add form and the connect form. */
function TypeChips(props: { current: RemoteType; editing: boolean; onPick: (type: RemoteType) => void }) {
  return (
    <>
      <div className="type-group" role="group" aria-label="Remote type">
        {TYPES.map((t) => (
          <button
            key={t}
            type="button"
            className="type-chip"
            data-type-chip={t}
            aria-pressed={props.current === t}
            disabled={props.editing}
            onClick={() => props.onPick(t)}
          >
            {TYPE_LABELS[t]}
          </button>
        ))}
      </div>
      {props.editing && <p className="hint">The type of a saved remote cannot be changed.</p>}
    </>
  );
}

/**
 * Text with `**bold**` markers (registration steps); a console address of the fixed table
 * (richSegments, CONSOLE_LINKS) is a link that opens in a new tab, its target the table's.
 */
function Rich(props: { text: string }) {
  return (
    <>
      {richSegments(props.text).map((p, i) => (
        <RichPiece key={i} piece={p} />
      ))}
    </>
  );
}

/** One piece of `Rich`: a link when it carries the table's `href`, in bold when it is bold. */
function RichPiece({ piece }: { piece: RichSegment }) {
  const inner =
    piece.href === undefined ? (
      piece.text
    ) : (
      <a href={piece.href} target="_blank" rel="noopener noreferrer">
        {piece.text}
      </a>
    );
  return piece.bold ? <strong>{inner}</strong> : <span>{inner}</span>;
}

/** A value to paste somewhere else exactly (the redirect URI, the Drive scope): read-only, with Copy. */
function CopyField(props: { label: string; value: string }) {
  const id = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [status, setStatus] = useState("");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(props.value);
      setStatus("Copied.");
    } catch {
      // No clipboard access (an insecure origin, a denied permission): select it for a manual copy.
      inputRef.current?.focus();
      inputRef.current?.select();
      setStatus("Copying is not allowed here: the text is selected, press Ctrl+C (⌘C on a Mac).");
    }
  };
  return (
    <div className="copy-field">
      <label htmlFor={id} className="field-label">
        {props.label}
      </label>
      <div className="copy-row">
        <input
          id={id}
          ref={inputRef}
          type="text"
          className="mono"
          readOnly
          value={props.value}
          spellCheck={false}
          autoComplete="off"
          onFocus={(e) => e.currentTarget.select()}
        />
        <button type="button" className="button" onClick={() => void copy()}>
          Copy<span className="visually-hidden"> {props.label}</span>
        </button>
      </div>
      <p className="hint" aria-live="polite">
        {status}
      </p>
    </div>
  );
}

/**
 * Clears a "navigating to sign-in" busy state when the browser shows this page again from its
 * back/forward cache (the user came back from the provider with the Back button).
 */
function useResetOnPageShow(reset: () => void) {
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) reset();
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, [reset]);
}

/** Focuses the first field (by `data-field`) of `form` that has an error. */
function focusFirstField(form: HTMLElement | null, errors: FieldErrors) {
  const first = Object.keys(errors)[0];
  if (first !== undefined) form?.querySelector<HTMLElement>(`[data-field="${CSS.escape(first)}"]`)?.focus();
}

/* ------------------------------------------------------------------ the form */

interface RemoteFormProps {
  /** The remote being edited; undefined to add one. */
  existing?: PublicRemote | undefined;
  /** Adding: the type and name the form starts with. */
  initialType?: FormRemoteType;
  initialName?: string;
  /** Adding a remote named in a settings file: the form starts from it (draftFromImported). */
  imported?: ImportedRemote | undefined;
  /** Another type was picked in a form pre-filled from a settings file: the page forgets the file's remote. */
  onLeaveImported?: (() => void) | undefined;
  onSaved: (saved: { id: string; name: string; test: boolean }) => void;
  onCancel?: (() => void) | undefined;
  /** Adding: a connected type (Google Drive, OneDrive, Dropbox) was picked; the page shows the connect form instead. */
  onConnectType: (type: OAuthType, name: string) => void;
}

/** Server errors about URL fields go to the placeholder inputs when a preset hides the raw ones. */
const URL_FIELDS = new Set(["endpoint", "region", "baseUrl"]);

function RemoteForm({ existing, initialType, initialName, imported, onLeaveImported, onSaved, onCancel, onConnectType }: RemoteFormProps) {
  const editing = existing !== undefined;
  const unreadable = editing && (existing.config === null || !existing.hasSecret);
  const [draft, setDraft] = useState<Draft>(() =>
    existing
      ? draftFromRemote(existing)
      : ((imported === undefined ? null : draftFromImported(imported.type, imported.name, imported.config)) ?? {
          ...emptyDraft(initialType ?? "s3"),
          name: initialName ?? "",
        }),
  );
  /** Adding a remote of a settings file (never while editing; not once another type was picked). */
  const fileRemote = editing || imported === undefined || imported.type !== draft.type ? undefined : imported;
  const fromFile = fileRemote !== undefined;
  const [replaceRequested, setReplaceRequested] = useState(false);
  /** The "Encode special names" change is confirmed (ENCODING_CONFIRM_LABEL[change]); reset by each toggle. */
  const [encodingConfirmed, setEncodingConfirmed] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const secretRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const titleId = useId();
  const helpId = useId();

  useEffect(() => {
    if (editing) headingRef.current?.focus();
  }, [editing]);

  const secret = secretMode(existing, draft, replaceRequested);
  // A settings file's pin is compared with, never taken as confirmed (savedFromFile).
  const savedPin = fileRemote !== undefined ? importedHostKey(fileRemote.config, draft) : savedHostKey(existing, draft);
  // Its type, from the same source (a settings file's or the remote's): "" for a pin without one.
  const savedType = fileRemote !== undefined ? importedHostKeyType(fileRemote.config, draft) : savedHostKeyType(existing, draft);
  /** SFTP: why the secret must be typed again ("server", "user"), or null. */
  const againWhy = sftpSecretAgain(existing, draft);
  const labels = credentialLabels(draft.type, draft.preset);
  const resolved = resolvedConfig(draft);
  const pcloudNote = draft.type === "webdav" ? pcloudWebdavNote((resolved as WebdavFields).baseUrl) : null;
  const help = presetHelp(draft.type, draft.preset);
  const vars = placeholdersOf(draft.type, draft.preset);
  const isPreset = draft.preset !== CUSTOM;

  const update = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  const updateS3 = (patch: Partial<S3Fields>) => setDraft((d) => ({ ...d, s3: { ...d.s3, ...patch } }));
  const updateWebdav = (patch: Partial<WebdavFields>) => setDraft((d) => ({ ...d, webdav: { ...d.webdav, ...patch } }));
  const updateSftpFields = (patch: Partial<SftpFields>) => setDraft((d) => updateSftp(d, patch));

  const focusFirstError = (errs: FieldErrors) => {
    const first = Object.keys(errs)[0];
    if (first === undefined) return;
    const form = formRef.current;
    const el =
      form?.querySelector<HTMLElement>(`[data-field="${CSS.escape(first)}"]`) ??
      (URL_FIELDS.has(first) ? (form?.querySelector<HTMLElement>('[data-field^="var:"]') ?? form?.querySelector<HTMLElement>('[data-field="preset"]')) : null);
    el?.focus();
  };

  const save = async (test: boolean) => {
    if (saving) return;
    setFormError(null);
    const errs = validateDraft(draft, {
      needSecret: secret.required,
      moved: draft.type === "sftp" ? (againWhy ?? false) : secret.moved,
      savedHostKey: savedPin,
      savedHostKeyType: savedType,
      savedFromFile: fromFile,
      existing,
      encodingConfirmed,
    });
    setErrors(errs);
    if (Object.keys(errs).length > 0) {
      const n = Object.keys(errs).length;
      setFormError(n === 1 ? "Fix the highlighted field." : `Fix the ${n} highlighted fields.`);
      focusFirstError(errs);
      return;
    }
    setSaving(true);
    try {
      const body = toRequest(draft, { keepSecret: secret.keep, existing });
      const { id } = existing ? await updateRemote(existing.id, body) : await createRemote(body);
      setDraft(withoutSecrets);
      onSaved({ id, name: body.name, test });
    } catch (err) {
      const field = err instanceof ApiFailure ? fieldOfError(err, draft.type) : undefined;
      const message = err instanceof ApiFailure ? saveFailureMessage(err.code, err.message) : messageOf(err);
      if (field !== undefined) {
        // An SFTP preset hides the Host input: a host error goes to the first placeholder input.
        const fieldErrors = { [shownField(draft, field)]: message };
        if (field === "secret" || field === "passphrase") setReplaceRequested(true);
        setErrors(fieldErrors);
        setFormError("The remote was not saved: fix the highlighted field.");
        // A hidden secret input appears on the next render.
        requestAnimationFrame(() => focusFirstError(fieldErrors));
      } else {
        setFormError(message);
      }
      setSaving(false);
    }
  };

  const urlError = draft.type === "s3" ? (errors["endpoint"] ?? errors["region"]) : errors["baseUrl"];

  const secretField = secret.visible ? (
    <TextField
      name="secret"
      label={labels.secret}
      type="password"
      mono={draft.type === "s3"}
      autoComplete="new-password"
      required={secret.required}
      value={draft.secret}
      onChange={(v) => update({ secret: v })}
      errors={errors}
      inputRef={(el) => (secretRef.current = el)}
      placeholder={secret.saved && !secret.required ? "unchanged" : "write-only, never shown again"}
      {...(secret.moved
        ? {
            hint:
              draft.type === "sftp"
                ? againWhy === "user"
                  ? "The user changed, so enter the password again: a saved password is only used for the account it was entered for."
                  : "The server, its port or its host key changed, so enter the password again: a saved password is only sent to the server it was entered for."
                : `The server address changed, so enter the ${inSentence(labels.secret)} again: a saved secret is only sent to the server it was entered for.`,
          }
        : secret.saved && !secret.required
          ? { hint: "Leave empty to keep the saved one." }
          : {})}
    />
  ) : (
    <div className="field">
      <span className="field-label">{labels.secret}</span>
      <div className="secret-saved">
        <span className="chip chip-ok">Secret saved</span>
        <span className="hint">Encrypted; never shown.</span>
        <button
          type="button"
          className="button button-small"
          onClick={() => {
            setReplaceRequested(true);
            requestAnimationFrame(() => secretRef.current?.focus());
          }}
        >
          Replace
        </button>
      </div>
    </div>
  );

  // SFTP with a private key: the key and its passphrase are one secret, kept or replaced together.
  const keyHint = (
    <>
      {SFTP_KEY_HINT}
      {secret.moved
        ? againWhy === "user"
          ? " The user changed, so paste the key again: a saved key is only used for the account it was entered for."
          : " The server, its port or its host key changed, so paste the key again: a saved key is only sent to the server it was entered for."
        : secret.saved && !secret.required
          ? " Leave empty to keep the saved key and its passphrase; a new key replaces both."
          : ""}
    </>
  );
  const keyFields = secret.visible ? (
    <>
      <TextAreaField
        name="secret"
        label="Private key"
        required={secret.required}
        value={draft.sftp.privateKey}
        onChange={(v) => updateSftpFields({ privateKey: v })}
        errors={errors}
        inputRef={(el) => (secretRef.current = el)}
        placeholder={secret.saved && !secret.required ? "unchanged" : "-----BEGIN OPENSSH PRIVATE KEY-----"}
        hint={keyHint}
      />
      <TextField
        name="passphrase"
        label="Passphrase"
        type="password"
        autoComplete="new-password"
        required={false}
        value={draft.sftp.passphrase}
        onChange={(v) => updateSftpFields({ passphrase: v })}
        errors={errors}
        placeholder="write-only, never shown again"
        hint="Only if the key file is protected by one. It is saved with the key."
      />
    </>
  ) : (
    <div className="field field-wide">
      <span className="field-label">Private key</span>
      <div className="secret-saved">
        <span className="chip chip-ok">Key saved</span>
        <span className="hint">The key and its passphrase are stored encrypted; never shown.</span>
        <button
          type="button"
          className="button button-small"
          onClick={() => {
            setReplaceRequested(true);
            requestAnimationFrame(() => secretRef.current?.focus());
          }}
        >
          Replace key
        </button>
      </div>
    </div>
  );

  const authError = errors["auth"];
  const authChoice = (
    <div className="field field-wide">
      <fieldset className="choice-group" aria-describedby={authError === undefined ? undefined : `${titleId}-auth-error`}>
        <legend className="field-label">Sign in with</legend>
        {(["password", "key"] as const).map((m) => (
          <label key={m} className={draft.sftp.auth === m ? "choice choice-selected" : "choice"}>
            <input
              type="radio"
              name={`${titleId}-auth`}
              value={m}
              checked={draft.sftp.auth === m}
              onChange={() => setDraft((d) => selectAuth(d, m))}
              {...(m === "password" ? { "data-field": "auth" } : {})}
            />
            <span>
              <strong>{m === "password" ? "Password" : "Private key"}</strong>
              <span className="choice-hint">{m === "password" ? "The account's SSH password." : "An SSH key file, with its passphrase if it has one."}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {authError !== undefined && (
        <p className="field-error" id={`${titleId}-auth-error`}>
          {authError}
        </p>
      )}
    </div>
  );

  const nameField = (
    <TextField name="name" label="Name" required value={draft.name} onChange={(v) => update({ name: v })} errors={errors} />
  );

  const varFields = vars.map((name) => {
    const { label, hint } = varLabel(draft.preset, name);
    return (
      <TextField
        key={`${draft.preset}-${name}`}
        name={`var:${name}`}
        label={label}
        mono
        required
        value={draft.vars[name] ?? ""}
        onChange={(v) => setDraft((d) => setVar(d, name, v))}
        errors={errors}
        {...(hint === undefined ? {} : { hint })}
      />
    );
  });

  return (
    <section className="card remote-form" aria-labelledby={titleId}>
      <form ref={formRef} onSubmit={(e) => {
        e.preventDefault();
        void save(false);
      }} noValidate className="form-stack">
        <div className="remote-form-head">
          <h2 id={titleId} ref={headingRef} tabIndex={-1} data-form-heading="">
            {editing ? `Edit “${existing.name}”` : fromFile ? "Add a remote from the settings file" : "Add a remote"}
          </h2>
        </div>

        {fileRemote !== undefined && (
          <p className="alert alert-info">
            {fileRemote.config === null
              ? "The settings file holds no settings for this remote (they could not be read when it was exported): fill in the form."
              : `Filled in from the settings file, which holds no password or key: enter the ${
                  draft.type === "sftp" ? "password or key, fetch the host key and confirm it" : inSentence(labels.secret)
                }, then save.`}{" "}
            Afterwards, open Settings and choose the settings file again to import its jobs.
          </p>
        )}

        {unreadable && (
          <p className="alert alert-warn">
            The stored credentials for this remote cannot be read (the app secret may have changed).{" "}
            {draft.type === "sftp"
              ? "Enter the settings and the password or key again, and fetch the host key, to repair it."
              : `Enter the settings and the ${inSentence(labels.secret)} again to repair it.`}
          </p>
        )}

        <TypeChips
          current={draft.type}
          editing={editing}
          onPick={(t) => {
            setErrors({});
            setFormError(null);
            if (isOAuthType(t)) {
              setDraft(withoutSecrets);
              onConnectType(t, draft.name);
            } else {
              if (fileRemote !== undefined && t !== draft.type) onLeaveImported?.();
              setDraft((d) => selectType(d, t));
            }
          }}
        />

        <div className="field">
          <label htmlFor={`${titleId}-preset`}>Provider</label>
          <select
            id={`${titleId}-preset`}
            data-field="preset"
            value={draft.preset}
            onChange={(e) => {
              setErrors({});
              const preset = e.target.value;
              setDraft((d) => selectPreset(d, preset));
            }}
            aria-describedby={help !== undefined ? helpId : undefined}
          >
            {presetOptions(draft.type).map((o) => (
              <option key={o.key} value={o.key}>
                {o.label}
              </option>
            ))}
          </select>
          {help !== undefined && (
            <p className="help" id={helpId}>
              {help}
            </p>
          )}
        </div>

        <div className="field-grid">
          {draft.type === "s3" ? (
            <>
              {nameField}
              <TextField name="bucket" label="Bucket" mono required value={draft.s3.bucket} onChange={(v) => updateS3({ bucket: v })} errors={errors} placeholder="e.g. archive" />
              {isPreset ? (
                <>
                  {varFields}
                  <UrlPreview label={`Endpoint · region ${(resolved as S3Fields).region}`} url={(resolved as S3Fields).endpoint} error={urlError} />
                </>
              ) : (
                <>
                  <TextField
                    name="endpoint"
                    label="Endpoint"
                    type="url"
                    mono
                    wide
                    required
                    value={draft.s3.endpoint}
                    onChange={(v) => updateS3({ endpoint: v })}
                    errors={errors}
                    placeholder="https://s3.example.com"
                    hint="https only (http is allowed for localhost). The Worker cannot reach private network addresses."
                  />
                  <TextField name="region" label="Region" mono required value={draft.s3.region} onChange={(v) => updateS3({ region: v })} errors={errors} placeholder="us-east-1" />
                </>
              )}
              <TextField name="accessKeyId" label={labels.user} mono required value={draft.s3.accessKeyId} onChange={(v) => updateS3({ accessKeyId: v })} errors={errors} />
              {secretField}
              <TextField
                name="prefix"
                label="Folder prefix"
                mono
                required={false}
                value={draft.s3.prefix}
                onChange={(v) => updateS3({ prefix: v })}
                errors={errors}
                placeholder="e.g. backups"
              />
            </>
          ) : draft.type === "sftp" ? (
            <>
              {nameField}
              <p className="alert alert-info field-wide">
                The server must be reachable from the internet. A Worker cannot connect to a home or office network address (192.168.x.x,
                10.x.x.x), to localhost, or to a host behind Cloudflare's proxy.
              </p>
              {isPreset ? (
                <>
                  {varFields}
                  <UrlPreview label="Host" url={sftpHostPreview(draft)} />
                </>
              ) : (
                <TextField
                  name="host"
                  label="Host"
                  mono
                  required
                  value={draft.sftp.host}
                  onChange={(v) => updateSftpFields({ host: v })}
                  errors={errors}
                  placeholder="sftp.example.com"
                />
              )}
              <TextField
                name="port"
                label="Port"
                mono
                required
                inputMode="numeric"
                value={draft.sftp.port}
                onChange={(v) => updateSftpFields({ port: v })}
                errors={errors}
              />
              <TextField
                name="username"
                label="User"
                required
                value={draft.sftp.username}
                onChange={(v) => updateSftpFields({ username: v })}
                errors={errors}
              />
              {authChoice}
              {draft.sftp.auth === "password" ? secretField : keyFields}
              <TextField
                name="folder"
                label="Folder"
                mono
                required={false}
                value={draft.sftp.folder}
                onChange={(v) => updateSftpFields({ folder: v })}
                errors={errors}
                placeholder="e.g. backups"
                hint="Leave empty for the folder you land in after login"
              />
              <CheckField
                label={WHOLE_FILES_LABEL}
                hint={WHOLE_FILES_HINT}
                checked={draft.sftp.wholeFiles}
                onChange={(v) => updateSftpFields({ wholeFiles: v })}
                field="wholeFiles"
                error={errors["wholeFiles"]}
              />
              <HostKeyPanel
                draft={draft}
                saved={savedPin}
                savedType={savedType}
                fromFile={fromFile}
                errors={errors}
                onFetched={(key, address, strongest) => {
                  setDraft((d) => applyFetchedHostKey(d, key, address, { strongest }));
                  setErrors((e) => withoutError(e, "hostKey"));
                }}
                onOrdinaryFetchStarted={(address) => setDraft((d) => withOrdinaryFetchStarted(d, address))}
                onKeepSaved={() => {
                  if (savedPin === null) return;
                  setDraft((d) => keepSavedHostKey(d, savedPin, savedType ?? ""));
                  setErrors((e) => withoutError(e, "hostKey"));
                }}
                onAddressError={(field, message) => setErrors((e) => ({ ...e, [shownField(draft, field)]: message }))}
                onConfirm={(confirmed) => {
                  updateSftpFields({ confirmed });
                  if (confirmed) setErrors((e) => withoutError(e, "hostKey"));
                }}
              />
            </>
          ) : (
            <>
              {nameField}
              <TextField
                name="folder"
                label="Folder"
                mono
                required={false}
                value={draft.webdav.folder}
                onChange={(v) => updateWebdav({ folder: v })}
                errors={errors}
                placeholder="e.g. Backups"
                hint="Limits the remote to this folder."
              />
              {isPreset ? (
                <>
                  {varFields}
                  <UrlPreview label="Server URL" url={(resolved as WebdavFields).baseUrl} error={urlError} />
                </>
              ) : (
                <TextField
                  name="baseUrl"
                  label="Server URL"
                  type="url"
                  mono
                  wide
                  required
                  value={draft.webdav.baseUrl}
                  onChange={(v) => updateWebdav({ baseUrl: v })}
                  errors={errors}
                  placeholder="https://dav.example.com/files/me/"
                />
              )}
              {pcloudNote !== null && (
                <p className="hint tone-warn field-wide" role="status">
                  {pcloudNote}
                </p>
              )}
              <TextField
                name="username"
                label={labels.user}
                type={labels.user.toLowerCase().includes("email") ? "email" : "text"}
                required
                value={draft.webdav.username}
                onChange={(v) => updateWebdav({ username: v })}
                errors={errors}
              />
              {secretField}
            </>
          )}
        </div>

        <p className="detail-line">{detailLine(draft)}</p>
        {draft.type === "webdav" && <p className="hint">{WEBDAV_SIZE_NOTE}</p>}

        {draft.type === "s3" && (
          <EncodeNamesField
            type="s3"
            checked={draft.s3.encodeNames}
            onChange={(v) => {
              updateS3({ encodeNames: v });
              setEncodingConfirmed(false);
              setErrors((e) => withoutError(e, "encodeNames"));
            }}
            change={encodingChange(existing, draft.s3.encodeNames)}
            confirmed={encodingConfirmed}
            onConfirm={(v) => {
              setEncodingConfirmed(v);
              if (v) setErrors((e) => withoutError(e, "encodeNames"));
            }}
            error={errors["encodeNames"]}
          />
        )}

        {draft.type === "s3" && (
          <details className="advanced" open={draft.preset === CUSTOM}>
            <summary>Advanced</summary>
            <CheckField
              label="Path-style URLs"
              hint="https://host/bucket/key instead of https://bucket.host/key. Most S3-compatible services need this."
              checked={draft.s3.pathStyle}
              onChange={(v) => updateS3({ pathStyle: v })}
            />
            <CheckField
              label="Equal multipart part sizes"
              hint="Required by Cloudflare R2: every part but the last has the same size."
              checked={draft.s3.fixedPartSize}
              onChange={(v) => updateS3({ fixedPartSize: v })}
            />
          </details>
        )}

        <div aria-live="assertive" className="live">
          {formError !== null && <p className="alert alert-error">{formError}</p>}
        </div>

        <div className="actions actions-end">
          {onCancel !== undefined && (
            <button
              type="button"
              className="button"
              onClick={() => {
                setDraft(withoutSecrets);
                onCancel();
              }}
            >
              Cancel
            </button>
          )}
          <button type="button" className="button button-outline" disabled={saving} onClick={() => void save(true)}>
            Save and test
          </button>
          <button type="submit" className="button button-primary" disabled={saving}>
            {saving ? "Saving…" : "Save remote"}
          </button>
        </div>
      </form>
    </section>
  );
}

/* ------------------------------------------------------------------ connect (Google Drive, OneDrive, Dropbox, pCloud) */

/**
 * Connecting a Google Drive, OneDrive, Dropbox or pCloud remote: the guide to registering the user's own
 * app, its client id and secret (Dropbox: app key and app secret), and (OneDrive) the account
 * type; pCloud adds a line under the button about the account it connects (accountLine). What
 * differs by type comes from oauthFormKind (oauth-form.ts), never from a two-way test. "Connect" asks the server for the provider's sign-in URL and navigates the page there; the secret is dropped from state first,
 * and the non-secret fields are remembered in the tab (saveConnectMemo). A form `restored` from
 * that memo says so above the fields (restoredNote: the secret must be typed again); picking
 * another type forgets the memo.
 *
 * When a remote of the type already holds an app, the form offers "Use the app of another
 * remote" (the default, Ruling R6, unless a client was typed or the settings file names another
 * app): a select of the apps (appChoices) replaces the guide, the client ID and secret fields and
 * the OneDrive account type, which are not rendered at all. The Worker copies the client from the
 * chosen remote; the browser never holds that secret. Switching to reuse drops a typed secret.
 * pCloud: when the chosen app, or a typed client ID, is that of a pCloud remote already there, a
 * warning stands above Connect and describes it (connectSignInWarning; one sign-in for each app and
 * account, its plan's R22).
 */
function ConnectForm(props: {
  type: OAuthType;
  initialName: string;
  /** The remotes of the list: their public configs say which apps can be reused. */
  remotes: readonly PublicRemote[];
  /** Connecting a remote named in a settings file: name, client ID and tenant from it (oauthDraftFromImported). */
  imported?: ImportedRemote | undefined;
  /** Another provider was picked in a form pre-filled from a settings file: the page forgets the file's remote. */
  onLeaveImported?: (() => void) | undefined;
  onPickFormType: (type: FormRemoteType, name: string) => void;
  /** The fields remembered before a sign-in that did not finish (connect-memo.ts): they win over `imported`; never a secret. */
  restored?: ConnectMemo | undefined;
}) {
  const [initial] = useState<OAuthDraft>(() => {
    const base =
      props.imported === undefined
        ? { ...emptyOAuthDraft(props.type), name: props.initialName }
        : oauthDraftFromImported(props.type, props.imported.name, props.imported.config);
    return props.restored === undefined ? base : draftFromMemo(props.restored, base);
  });
  const [draft, setDraft] = useState<OAuthDraft>(initial);
  /** The form was restored from the memo, until another type is picked (which forgets the memo). */
  const [restored, setRestored] = useState(props.restored !== undefined);
  const leaveRestored = () => {
    if (!restored) return;
    setRestored(false);
    clearMemo(sessionStore());
  };
  /** Connecting a remote of a settings file (not once another type was picked). */
  const fromFile = props.imported !== undefined && props.imported.type === draft.type;
  const [accountType, setAccountType] = useState<AccountType>(() => accountTypeOf(initial.tenant));
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const titleId = useId();
  const provider = PROVIDER_NAMES[draft.type];
  /** What this type's form shows: field names, the guide's intro, the note, the tenant and name options. */
  const kind = oauthFormKind(draft.type);
  const steps = registrationSteps(draft.type, location.origin);
  useResetOnPageShow(useCallback(() => setBusy(false), []));
  /** The apps of this type already held by a remote; [] keeps the form as it was without them. */
  const choices = appChoices(props.remotes, draft.type);
  /** "" (a client by hand) or the id of the remote whose app is used. */
  const app = resolveApp(draft, choices);
  const chosen = choices.find((c) => c.remoteId === app);
  const firstUsable = choices.find((c) => !c.needsSecret);
  /** The app the reuse radio picks: a settings file's own app when the list holds it, else the first usable. */
  const reuseDefault = resolveApp(initial, choices) || firstUsable?.remoteId || "";
  const fileApp = fromFile && chosen !== undefined && chosen.clientId === initial.clientId.trim();
  /** pCloud: the remotes this sign-in may stop (the app chosen, or a client ID typed); null for none. */
  const signInWarning = connectSignInWarning(draft.type, props.remotes, app !== "" ? (chosen?.clientId ?? "") : draft.clientId);
  const describedBy = [signInWarning !== null ? `${titleId}-sign-in-warning` : null, kind.accountLine !== null ? `${titleId}-account-line` : null]
    .filter((x) => x !== null)
    .join(" ");

  // The form turned to reuse with a secret in state (the list arrived after one was typed into a
  // form whose client ID is an existing app's): the field is gone, so the secret goes too.
  useEffect(() => {
    if (app !== "" && draft.clientSecret !== "") setDraft((d) => ({ ...d, clientSecret: "" }));
  }, [app, draft.clientSecret]);

  const update = (patch: Partial<OAuthDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const updateField = (field: "name" | "clientId" | "clientSecret" | "tenant", value: string) => {
    // Typing a client while the app choice shows "Enter another app" makes that choice explicit,
    // so erasing what was typed, or a list reload that makes a stale choice usable again, does
    // not switch the form back to reuse under the cursor (and the effect above does not erase
    // the typed secret).
    const pin = field !== "name" && choices.length > 0 && app === "" && draft.appFrom !== "" ? { appFrom: "" } : {};
    update({ [field]: value, ...pin } as Partial<OAuthDraft>);
    setErrors((e) => withoutError(e, field));
  };

  const pickAccount = (a: AccountType) => {
    setAccountType(a);
    update({ tenant: a === "tenant" ? "" : a });
    setErrors((e) => withoutError(e, "tenant"));
  };

  /** Reuse: the first usable app; the client fields are not rendered then, so a typed client is dropped. */
  const pickReuse = (id: string) => {
    update({ appFrom: id, clientId: "", clientSecret: "" });
    setErrors((e) => ["appFrom", "clientId", "clientSecret", "tenant"].reduce(withoutError, e));
  };
  const pickByHand = () => {
    update({ appFrom: "" });
    setErrors((e) => withoutError(e, "appFrom"));
  };

  const connect = async () => {
    if (busy) return;
    setFormError(null);
    // The app as shown: a default or a settings file's client ID becomes an explicit choice.
    const d: OAuthDraft = { ...draft, appFrom: app };
    const errs = validateOAuthDraft(d, { reconnect: false });
    setErrors(errs);
    const n = Object.keys(errs).length;
    if (n > 0) {
      setFormError(n === 1 ? "Fix the highlighted field." : `Fix the ${n} highlighted fields.`);
      focusFirstField(formRef.current, errs);
      return;
    }
    setBusy(true);
    let url: string;
    try {
      url = (await startOAuth(startBody(d))).authorizeUrl;
    } catch (err) {
      const field = err instanceof ApiFailure ? oauthFieldOfError(err.code, err.message) : undefined;
      // An appFrom error has a field only while the app select is shown.
      if (field !== undefined && (field !== "appFrom" || app !== "")) {
        const fieldErrors = { [field]: messageOf(err) };
        setErrors(fieldErrors);
        setFormError("Nothing was connected: fix the highlighted field.");
        focusFirstField(formRef.current, fieldErrors);
      } else setFormError(messageOf(err));
      setBusy(false);
      return;
    }
    if (!isAuthorizeUrl(url)) {
      setFormError(UNEXPECTED_SIGN_IN);
      setBusy(false);
      return;
    }
    update({ clientSecret: "" });
    // Only a constant and the time: the return to /remotes then says to choose the file again.
    if (fromFile) markImportConnect(sessionStore(), Date.now());
    // The non-secret fields, for a failed or abandoned sign-in (connect-memo.ts; never the secret).
    saveConnectMemo(sessionStore(), d, Date.now());
    window.location.assign(url);
  };

  return (
    <section className="card remote-form" aria-labelledby={titleId}>
      <form ref={formRef} onSubmit={(e) => {
        e.preventDefault();
        void connect();
      }} noValidate className="form-stack">
        <div className="remote-form-head">
          <h2 id={titleId} tabIndex={-1} data-form-heading="">
            {fromFile ? "Connect a remote from the settings file" : "Add a remote"}
          </h2>
        </div>

        {fromFile && app === "" && (
          <p className="alert alert-info">
            The name
            {props.imported?.config === null ? "" : kind.tenant ? `, the ${kind.clientIdName} and the account type` : ` and the ${kind.clientIdName}`} come
            from the settings file, which holds no {kind.clientSecretName}: paste the secret of the same app, then connect and sign in. Connecting leaves this
            page: afterwards, open Settings and choose the settings file again to import its jobs.
          </p>
        )}
        {fromFile && app !== "" && (
          <p className="alert alert-info">
            {fileApp
              ? `The name comes from the settings file. Its ${kind.clientIdName} is the app of a remote you already have, so no secret is needed: connect and sign in.`
              : "The name comes from the settings file."}{" "}
            Connecting leaves this page: afterwards, open Settings and choose the settings file again to import its jobs.
          </p>
        )}
        {restored && <p className="alert alert-info">{app === "" ? restoredNote(draft.type) : RESTORED_NOTE_REUSE}</p>}

        <TypeChips
          current={draft.type}
          editing={false}
          onPick={(t) => {
            setErrors({});
            setFormError(null);
            if (!isOAuthType(t)) {
              update({ clientSecret: "" });
              leaveRestored();
              props.onPickFormType(t, draft.name);
            } else if (t !== draft.type) {
              leaveRestored();
              if (fromFile) props.onLeaveImported?.();
              // Another provider's app: its client id and secret do not carry over.
              setDraft((d) => ({ ...emptyOAuthDraft(t), name: d.name }));
              setAccountType(accountTypeOf(emptyOAuthDraft(t).tenant));
            }
          }}
        />

        <div className="field-grid">
          <TextField name="name" label="Name" required value={draft.name} onChange={(v) => updateField("name", v)} errors={errors} />

          {choices.length > 0 && (
            <div className="field field-wide">
              <fieldset className="choice-group">
                <legend className="field-label">OAuth app</legend>
                <label className={app !== "" ? "choice choice-selected" : "choice"}>
                  <input
                    type="radio"
                    name={`${titleId}-app`}
                    value="reuse"
                    checked={app !== ""}
                    disabled={firstUsable === undefined}
                    onChange={() => {
                      if (reuseDefault !== "") pickReuse(reuseDefault);
                    }}
                  />
                  <span>
                    <strong>
                      Use the app of another remote{firstUsable === undefined ? needsSecretText(draft.type) : ""}
                    </strong>
                    <span className="choice-hint">
                      The {kind.clientIdName} and secret are copied from that remote inside the app; the secret is never shown. You only
                      sign in with the other account.
                    </span>
                  </span>
                </label>
                <label className={app === "" ? "choice choice-selected" : "choice"}>
                  <input type="radio" name={`${titleId}-app`} value="enter" checked={app === ""} onChange={pickByHand} />
                  <span>
                    <strong>Enter another app</strong>
                    <span className="choice-hint">Paste the {kind.clientIdName} and secret of an app you registered.</span>
                  </span>
                </label>
              </fieldset>
            </div>
          )}

          {app !== "" ? (
            <>
              <div className={errors["appFrom"] === undefined ? "field field-wide" : "field field-wide field-invalid"}>
                <label htmlFor={`${titleId}-app-from`}>App used by</label>
                <select
                  id={`${titleId}-app-from`}
                  name="appFrom"
                  data-field="appFrom"
                  value={app}
                  onChange={(e) => {
                    update({ appFrom: e.target.value });
                    setErrors((er) => withoutError(er, "appFrom"));
                  }}
                  aria-invalid={errors["appFrom"] !== undefined}
                  aria-describedby={
                    errors["appFrom"] === undefined ? `${titleId}-app-from-hint` : `${titleId}-app-from-hint ${titleId}-app-from-error`
                  }
                >
                  {choices.map((c) => (
                    <option key={c.remoteId} value={c.remoteId} disabled={c.needsSecret}>
                      {`${appChoiceLabel(draft.type, c)}${c.needsSecret ? needsSecretText(draft.type) : ""}`}
                    </option>
                  ))}
                </select>
                <p className="hint" id={`${titleId}-app-from-hint`}>
                  {kind.clientIdLabel}: <span className="mono">{chosen?.clientId}</span>
                </p>
                {errors["appFrom"] !== undefined && (
                  <p className="field-error" id={`${titleId}-app-from-error`}>
                    {errors["appFrom"]}
                  </p>
                )}
              </div>
              {kind.note !== null && <p className="alert alert-info field-wide">{kind.note}</p>}
              {kind.reuseLine !== null && <p className="detail-line field-wide">{kind.reuseLine}</p>}
              {kind.tenant && (
                <p className="detail-line field-wide">
                  Account type: {tenantLabel(chosen?.tenant ?? "common")}, as that remote. Sign in with an account the app's registration allows.
                </p>
              )}
            </>
          ) : (
            <>
              <details className="advanced oauth-guide field-wide" open>
                <summary>Register your app at {provider}</summary>
                <p className="hint">{kind.guideIntro}</p>
                <ol className="oauth-steps">
                  {steps.map((step, i) => (
                    <li key={i} className="oauth-step">
                      <strong className="oauth-step-title">{step.title}</strong>
                      <p className="oauth-step-body">
                        <Rich text={step.body} />
                      </p>
                      {step.copy !== undefined && <CopyField label={step.copyLabel ?? "Value"} value={step.copy} />}
                    </li>
                  ))}
                </ol>
                {kind.guideDoc !== null && (
                  <p className="hint">
                    More in the guide:{" "}
                    <a href={kind.guideDoc} target="_blank" rel="noopener noreferrer">
                      {TYPE_NAMES[draft.type]} setup
                    </a>
                    .
                  </p>
                )}
              </details>

              <TextField
                name="clientId"
                label={kind.clientIdLabel}
                mono
                wide
                required
                value={draft.clientId}
                onChange={(v) => updateField("clientId", v)}
                errors={errors}
                placeholder={kind.clientIdPlaceholder}
              />
              <TextField
                name="clientSecret"
                label={kind.clientSecretLabel}
                type="password"
                mono
                wide
                required
                autoComplete="new-password"
                value={draft.clientSecret}
                onChange={(v) => updateField("clientSecret", v)}
                errors={errors}
                placeholder="write-only, never shown again"
              />

              {kind.note !== null && <p className="alert alert-info field-wide">{kind.note}</p>}
              {kind.tenant && (
                <>
                  <div className="field field-wide">
                    <fieldset className="choice-group">
                      <legend className="field-label">Account type</legend>
                      {ACCOUNT_TYPES.map((a) => (
                        <label key={a.value} className={accountType === a.value ? "choice choice-selected" : "choice"}>
                          <input
                            type="radio"
                            name={`${titleId}-account`}
                            value={a.value}
                            checked={accountType === a.value}
                            onChange={() => pickAccount(a.value)}
                          />
                          <span>
                            <strong>{a.label}</strong>
                            <span className="choice-hint">{a.hint}</span>
                          </span>
                        </label>
                      ))}
                    </fieldset>
                  </div>
                  {accountType === "tenant" && (
                    <TextField
                      name="tenant"
                      label="Tenant ID or domain"
                      mono
                      wide
                      required
                      value={draft.tenant}
                      onChange={(v) => updateField("tenant", v)}
                      errors={errors}
                      placeholder="contoso.onmicrosoft.com"
                      hint="The Directory (tenant) ID on the app's Overview page, or the organisation's domain."
                    />
                  )}
                </>
              )}
            </>
          )}
        </div>

        {kind.nameOption !== null && (
          <EncodeNamesField
            type={kind.nameOption}
            checked={draft.encodeNames}
            onChange={(v) => update({ encodeNames: v })}
            change={null}
            confirmed={false}
            onConfirm={() => {}}
          />
        )}

        <p className="detail-line">
          Connect opens {provider}'s sign-in page in this tab; you come back here once you allow access.
        </p>
        {signInWarning !== null && (
          <p className="alert alert-warn" id={`${titleId}-sign-in-warning`}>
            {signInWarning}
          </p>
        )}

        <div aria-live="assertive" className="live">
          {formError !== null && <p className="alert alert-error">{formError}</p>}
        </div>

        <div className="actions actions-end">
          <button
            type="submit"
            className="button button-primary"
            disabled={busy}
            aria-describedby={describedBy !== "" ? describedBy : undefined}
          >
            {busy ? "Opening sign-in…" : `Connect with ${provider}`}
          </button>
        </div>
        {kind.accountLine !== null && (
          <p className="detail-line" id={`${titleId}-account-line`}>
            {kind.accountLine}
          </p>
        )}
      </form>
    </section>
  );
}

/**
 * Reconnecting a Google Drive, OneDrive, Dropbox or pCloud remote: optionally a new client secret
 * (Dropbox: app secret; pCloud: the saved Client secret again, as pCloud makes no other one,
 * reconnectSecretField; the stored one is kept otherwise), then the same navigation to the
 * provider's sign-in. No secret is pre-filled. pCloud's account line shows under Continue too.
 * When other remotes use the same app (`others`, sameAppRemotes), it says so above the secret
 * field: a new client secret belongs to the app, so each of them needs it too. A box below the
 * field, ticked by default, sends `sameApp`: the Worker saves the secret for those remotes once
 * the sign-in proved it (Ruling R7). Continue remembers the remote's id and the box in the tab
 * (saveReconnectMemo; never the secret); a panel reopened from that memo starts with the box as
 * it was, and its Cancel forgets the memo. pCloud: when another remote has the same app, account
 * and region, a warning above Continue says this sign-in ends theirs, and when one has the same app
 * with another account, that a browser signed in to that account stops it (audit A L2); the warning
 * describes the button (pcloudReconnectWarning, from `others`, which holds every remote of the same
 * app; R22).
 */
function ReconnectPanel(props: {
  remote: PublicRemote;
  type: OAuthType;
  others: readonly PublicRemote[];
  onCancel: () => void;
  /** Reopened from the memo (connect-memo.ts): the box as it was; Cancel then forgets the memo. */
  initialShare?: boolean | undefined;
}) {
  const { remote, type } = props;
  const otherNames = props.others.map((o) => o.name);
  /** "Also used by" (pCloud: left to signInWarning when that names them, reconnectSameAppText). */
  const sharedText = reconnectSameAppText(props.others, remote, type);
  /** Reopened from the memo: the note above says so, and describes the panel. */
  const reopened = props.initialShare !== undefined;
  const noteId = useId();
  const [shareSecret, setShareSecret] = useState(props.initialShare ?? true);
  const [secret, setSecret] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const provider = PROVIDER_NAMES[type];
  /** The secret field's label and hint (pCloud: the saved Client secret again, never a new one). */
  const secretField = reconnectSecretField(type);
  /** pCloud: which account the sign-in connects, under the Continue button (described by it). */
  const accountLine = oauthFormKind(type).accountLine;
  const accountLineId = useId();
  /** pCloud: the remotes of the same app whose sign-in this one ends or may end (R22, audit A L2). */
  const signInWarning = pcloudReconnectWarning(props.others, remote);
  const signInWarningId = useId();
  const describedBy = [signInWarning !== null ? signInWarningId : null, accountLine !== null ? accountLineId : null].filter((x) => x !== null).join(" ");
  useResetOnPageShow(useCallback(() => setBusy(false), []));

  useEffect(() => {
    formRef.current?.querySelector<HTMLElement>('[data-field="clientSecret"]')?.focus();
  }, []);

  const go = async () => {
    if (busy) return;
    setFormError(null);
    const draft: OAuthDraft = { ...emptyOAuthDraft(type), clientSecret: secret };
    const errs = validateOAuthDraft(draft, { reconnect: true });
    setErrors(errs);
    if (Object.keys(errs).length > 0) {
      focusFirstField(formRef.current, errs);
      return;
    }
    setBusy(true);
    let url: string;
    try {
      url = (await startOAuth(startBody(draft, remote.id, { sameApp: otherNames.length > 0 && shareSecret && secret.trim() !== "" }))).authorizeUrl;
    } catch (err) {
      const field = err instanceof ApiFailure ? oauthFieldOfError(err.code, err.message) : undefined;
      if (field === "clientSecret") {
        const fieldErrors = { clientSecret: messageOf(err) };
        setErrors(fieldErrors);
        focusFirstField(formRef.current, fieldErrors);
      } else setFormError(messageOf(err));
      setBusy(false);
      return;
    }
    if (!isAuthorizeUrl(url)) {
      setFormError(UNEXPECTED_SIGN_IN);
      setBusy(false);
      return;
    }
    setSecret("");
    // The remote and the box, for a failed or abandoned sign-in (connect-memo.ts; never the secret).
    saveReconnectMemo(sessionStore(), remote.id, shareSecret, Date.now());
    window.location.assign(url);
  };

  return (
    <form
      ref={formRef}
      className="confirm"
      aria-label={`Reconnect ${remote.name}`}
      aria-describedby={reopened ? noteId : undefined}
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void go();
      }}
    >
      {reopened && (
        <p className="alert alert-info" id={noteId}>
          {reopenedNote(type)}
        </p>
      )}
      <p>
        Sign in at {provider} again with the same {oauthFormKind(type).account}. The redirect URI registered
        with your app must be <code className="break-anywhere">{redirectUriOf(location.origin, type)}</code>.
      </p>
      {sharedText !== null && <p className="detail-line">{sharedText}</p>}
      <TextField
        name="clientSecret"
        label={secretField.label}
        type="password"
        mono
        required={false}
        autoComplete="new-password"
        value={secret}
        onChange={(v) => {
          setSecret(v);
          setErrors((e) => withoutError(e, "clientSecret"));
        }}
        errors={errors}
        placeholder="unchanged"
        hint={secretField.hint}
      />
      {/* Only a typed (new) secret is shared: sharing the saved one could overwrite a newer secret another remote already holds. */}
      {otherNames.length > 0 && secret.trim() !== "" && (
        <CheckField label={shareSecretLabel(otherNames, type)} hint={SHARE_SECRET_HINT} checked={shareSecret} onChange={setShareSecret} />
      )}
      {signInWarning !== null && (
        <p className="alert alert-warn" id={signInWarningId}>
          {signInWarning}
        </p>
      )}
      <div aria-live="assertive" className="live">
        {formError !== null && <p className="alert alert-error">{formError}</p>}
      </div>
      <div className="actions">
        <button
          type="submit"
          className="button button-primary"
          disabled={busy}
          aria-describedby={describedBy !== "" ? describedBy : undefined}
        >
          {busy ? "Opening sign-in…" : `Continue to ${provider}`}
        </button>
        <button
          type="button"
          className="button"
          onClick={() => {
            setSecret("");
            if (props.initialShare !== undefined) clearMemo(sessionStore());
            props.onCancel();
          }}
        >
          Cancel
        </button>
      </div>
      {accountLine !== null && (
        <p className="detail-line" id={accountLineId}>
          {accountLine}
        </p>
      )}
    </form>
  );
}

/**
 * Renaming a connected remote in its row, with its "Encode special names" (Google Drive, OneDrive;
 * a Dropbox remote has no such option and is only renamed): the only changes PUT makes to a
 * connected remote. A changed option needs the confirmation and is saved
 * with updateOAuthRemote (the API refuses it while a job using the remote runs); otherwise
 * renameRemote, which never touches the option. The option is not offered when the stored config
 * cannot be read: the API could not change it.
 */
function RenamePanel(props: { remote: PublicRemote; type: OAuthType; onSaved: (name: string) => void; onCancel: () => void }) {
  const { remote } = props;
  /** The type's "Encode special names" (null for Dropbox: no option, so the panel only renames). */
  const nameOption = oauthFormKind(props.type).nameOption;
  const [name, setName] = useState(remote.name);
  const [encodeNames, setEncodeNames] = useState(() => remote.config !== null && remote.config["encodeNames"] === true);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmError, setConfirmError] = useState<string | undefined>(undefined);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const change = encodingChange(remote, encodeNames);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const save = async () => {
    if (saving) return;
    setSaveError(null);
    const trimmed = name.trim();
    if (trimmed === "") {
      setError("Enter a name for this remote");
      inputRef.current?.focus();
      return;
    }
    if (change !== null && !confirmed) {
      setConfirmError(ENCODING_CONFIRM_ERROR);
      focusFirstField(formRef.current, { encodeNames: ENCODING_CONFIRM_ERROR });
      return;
    }
    setSaving(true);
    setError(null);
    try {
      if (change !== null) await updateOAuthRemote(remote.id, trimmed, encodeNames);
      else await renameRemote(remote.id, trimmed);
      props.onSaved(trimmed);
    } catch (err) {
      setSaving(false);
      // By the error's code: a name the server refused goes to the name field; anything else (a
      // running job, a config that does not open, a remote deleted meanwhile) is not the name's fault.
      if (err instanceof ApiFailure && (err.code === "invalid_name" || err.code === "name_taken")) {
        setError(messageOf(err));
        inputRef.current?.focus();
        return;
      }
      setSaveError(err instanceof ApiFailure ? saveFailureMessage(err.code, err.message) : messageOf(err));
    }
  };

  return (
    <form ref={formRef} className="confirm" aria-label={`Edit ${remote.name}`} noValidate onSubmit={(e) => {
      e.preventDefault();
      void save();
    }}>
      <TextField
        name="name"
        label="New name"
        required
        value={name}
        onChange={(v) => {
          setName(v);
          setError(null);
        }}
        errors={error === null ? {} : { name: error }}
        inputRef={(el) => (inputRef.current = el)}
      />
      {remote.config !== null && nameOption !== null && (
        <EncodeNamesField
          type={nameOption}
          checked={encodeNames}
          onChange={(v) => {
            setEncodeNames(v);
            setConfirmed(false);
            setConfirmError(undefined);
            setSaveError(null);
          }}
          change={change}
          confirmed={confirmed}
          onConfirm={(v) => {
            setConfirmed(v);
            if (v) setConfirmError(undefined);
          }}
          error={confirmError}
        />
      )}
      <div aria-live="assertive" className="live">
        {saveError !== null && <p className="alert alert-error">{saveError}</p>}
      </div>
      <div className="actions">
        <button type="submit" className="button button-primary" disabled={saving}>
          {saving ? "Saving…" : "Save"}
        </button>
        <button type="button" className="button" onClick={props.onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/* ------------------------------------------------------------------ list rows */

/**
 * A stored remote of a type this build does not know: its name, the stored type as the server
 * sent it, UNKNOWN_TYPE_NOTE and Delete (the server's delete reads no config). Nothing else.
 */
function UnknownRemoteRow(props: { remote: UnknownTypeRemote; onDeleted: () => void }) {
  const { remote } = props;
  const nameId = useId();
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deleteButtonRef = useRef<HTMLButtonElement>(null);
  const cancelDeleteRef = useRef<HTMLButtonElement>(null);
  const opened = useRef(false);

  // As RemoteRow: focus onto Cancel when the step opens, back to Delete when it closes.
  useEffect(() => {
    if (confirming) cancelDeleteRef.current?.focus();
    else if (opened.current) deleteButtonRef.current?.focus();
    opened.current = confirming;
  }, [confirming]);

  const confirmDelete = async () => {
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteRemote(remote.id);
      props.onDeleted();
    } catch (err) {
      setDeleteError(err instanceof ApiFailure ? deleteFailureMessage(err.code, err.message) : messageOf(err));
      setDeleting(false);
    }
  };

  return (
    <li className="remote" aria-labelledby={nameId}>
      <div className="remote-main">
        <h2 id={nameId} className="remote-name">
          {remote.name}
        </h2>
        <span className="remote-location">Unknown type · {visibleName(remote.type)}</span>
      </div>
      <span className="chip chip-danger">
        <span className="visually-hidden">Status: </span>
        Unknown type
      </span>
      {!confirming && (
        <div className="remote-actions">
          <button ref={deleteButtonRef} type="button" className="button button-quiet-danger" onClick={() => setConfirming(true)}>
            Delete<span className="visually-hidden"> {remote.name}</span>
          </button>
        </div>
      )}
      <div className="remote-note">
        <p className="remote-note-warn">{UNKNOWN_TYPE_NOTE}</p>
      </div>
      {confirming && (
        <div className="confirm" role="group" aria-label={`Confirm deleting ${remote.name}`}>
          <p>
            Delete <strong>{remote.name}</strong>? Its saved credentials are removed; files on the remote are not touched.
          </p>
          <div aria-live="assertive" className="live">
            {deleteError !== null && <p className="alert alert-error">{deleteError}</p>}
          </div>
          <div className="actions">
            <button type="button" className="button button-danger" onClick={confirmDelete} disabled={deleting}>
              {deleting ? "Deleting…" : "Delete remote"}
            </button>
            <button
              ref={cancelDeleteRef}
              type="button"
              className="button"
              onClick={() => {
                setConfirming(false);
                setDeleteError(null);
              }}
            >
              Keep remote
            </button>
          </div>
        </div>
      )}
    </li>
  );
}

/** The step open in a row: none, the delete confirmation, or (a connected remote) rename or reconnect. */
type RowPanel = "none" | "delete" | "rename" | "reconnect";

function RemoteRow(props: {
  remote: PublicRemote;
  /** The other remotes of the same OAuth app (sameAppRemotes): [] for most. */
  others: readonly PublicRemote[];
  onEdit: () => void;
  onDeleted: () => void;
  onRenamed: (name: string) => void;
  /**
   * Open the Reconnect panel with the box as remembered (connect-memo.ts): on a Back/Forward load,
   * or from the notice's Edit. A stable object held in the page's state; each new one opens the
   * panel again (a fresh panel, focused on its secret field).
   */
  reopenReconnect?: { shareSecret: boolean } | undefined;
  /** The panel opened from `reopenReconnect` closed or was replaced: the page drops its request. */
  onReopenClosed?: (() => void) | undefined;
  /** After a reconnect of this remote succeeded: its type's note (reconnectedNote), shown until dismissed. */
  reconnected?: string | undefined;
  /** Dismiss on that note: the page drops it. */
  onDismissReconnected?: (() => void) | undefined;
}) {
  const { remote } = props;
  const type = remote.type;
  const oauthType = isOAuthType(type) ? type : null;
  const sharedText = sameAppText(
    props.others.map((o) => o.name),
    oauthType ?? undefined,
  );
  /** A standing note about the account (a Dropbox team account: its own folder only). */
  const rowNote = oauthType === null ? null : oauthRowNote(oauthType, remote.config);
  const test = useTestResult(remote.id);
  /** The remembered Reconnect, while the panel it opened is open (dropped on every way that panel goes). */
  const [reopened, setReopened] = useState<{ shareSecret: boolean } | undefined>(undefined);
  /** Counts the reopenings, so a new one mounts a fresh panel even over an open one. */
  const [reopenCount, setReopenCount] = useState(0);
  const [panel, setPanel] = useState<RowPanel>("none");
  const reopenRequest = oauthType === null ? undefined : props.reopenReconnect;
  useEffect(() => {
    if (reopenRequest === undefined) return;
    setReopened(reopenRequest);
    setReopenCount((n) => n + 1);
    setPanel("reconnect");
  }, [reopenRequest]);
  /** Every change of the open step goes through here: leaving the reopened panel forgets it. */
  const showPanel = (next: RowPanel) => {
    if (next !== "reconnect" && reopened !== undefined) {
      setReopened(undefined);
      props.onReopenClosed?.();
    }
    setPanel(next);
  };
  const confirming = panel === "delete";
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const readable = remote.config !== null && remote.hasSecret;
  const needsReconnect = oauthType !== null && remote.auth === "reconnect";
  const chip = needsReconnect ? { label: "Reconnect needed", tone: "warn" } : statusChip(test, readable);
  /** The access expiry line (expiryNote): none on a flagged row while the reported time is still ahead. */
  const expiry = oauthType !== null ? expiryNote(remote.accessExpiresAt, needsReconnect, Date.now()) : null;
  const nameId = useId();
  const deleteButtonRef = useRef<HTMLButtonElement>(null);
  const renameButtonRef = useRef<HTMLButtonElement>(null);
  const reconnectButtonRef = useRef<HTMLButtonElement>(null);
  const cancelDeleteRef = useRef<HTMLButtonElement>(null);
  const lastPanel = useRef<RowPanel>("none");

  // Keyboard focus follows the open step: onto the delete step's Cancel button (rename and
  // reconnect focus their own field), then back to the button that opened it.
  useEffect(() => {
    const opener = { delete: deleteButtonRef, rename: renameButtonRef, reconnect: reconnectButtonRef };
    if (panel === "delete") cancelDeleteRef.current?.focus();
    else if (panel === "none" && lastPanel.current !== "none") opener[lastPanel.current].current?.focus();
    lastPanel.current = panel;
  }, [panel]);

  const confirmDelete = async () => {
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteRemote(remote.id);
      props.onDeleted();
    } catch (err) {
      setDeleteError(err instanceof ApiFailure ? deleteFailureMessage(err.code, err.message) : messageOf(err));
      setDeleting(false);
    }
  };

  return (
    <li className="remote" aria-labelledby={nameId}>
      <div className="remote-main">
        <h2 id={nameId} className="remote-name">
          {remote.name}
        </h2>
        <span className="remote-location">{locationOf(remote)}</span>
      </div>
      <span className={`chip chip-${chip.tone}`}>
        <span className="visually-hidden">Status: </span>
        {chip.label}
      </span>
      {panel === "none" && (
        <div className="remote-actions">
          {oauthType !== null && (
            <button
              ref={reconnectButtonRef}
              type="button"
              className={needsReconnect ? "button button-primary" : "button"}
              onClick={() => showPanel("reconnect")}
            >
              Reconnect<span className="visually-hidden"> {remote.name}</span>
            </button>
          )}
          <button type="button" className="button" onClick={() => void runTest(remote.id)} disabled={test.state === "running"}>
            Test<span className="visually-hidden"> {remote.name}</span>
          </button>
          {oauthType !== null ? (
            <button ref={renameButtonRef} type="button" className="button" onClick={() => showPanel("rename")}>
              Rename<span className="visually-hidden"> {remote.name}</span>
            </button>
          ) : (
            <button type="button" className="button" data-edit-id={remote.id} onClick={props.onEdit}>
              Edit<span className="visually-hidden"> {remote.name}</span>
            </button>
          )}
          <Link to={`/browse/remote/${encodeURIComponent(remote.id)}`} className="button">
            Browse<span className="visually-hidden"> {remote.name}</span>
          </Link>
          <button ref={deleteButtonRef} type="button" className="button button-quiet-danger" onClick={() => showPanel("delete")}>
            Delete<span className="visually-hidden"> {remote.name}</span>
          </button>
        </div>
      )}

      <div aria-live="polite" className="live remote-note">
        {needsReconnect && <p className="remote-note-failed">{reconnectText(remote.reconnectReason, oauthType ?? undefined)}</p>}
        {!readable && oauthType !== null && (
          <p className="remote-note-warn">The saved settings cannot be read (the app secret may have changed). Delete this remote and connect it again.</p>
        )}
        {!readable && oauthType === null && (
          <p className="remote-note-warn">
            The saved credentials cannot be read —{" "}
            <button type="button" className="link-button" onClick={props.onEdit}>
              re-enter them
            </button>
            .
          </p>
        )}
        {readable && test.state === "failed" && (
          <p className="remote-note-failed">
            <span className="visually-hidden">Connection test failed: </span>
            {test.detail}
          </p>
        )}
        {readable && test.state === "ok" && test.note === undefined && <p className="visually-hidden">Connection test passed</p>}
        {readable && test.state === "ok" && test.note !== undefined && (
          <p className="remote-note-ok">
            <span className="visually-hidden">Connection test passed. </span>
            {fullSentence(test.note)}
          </p>
        )}
      </div>
      {/* Outside the live region: a standing fact about the row, not news to announce. */}
      {/* While the Reconnect panel is open, the panel says it (once): not here too. */}
      {sharedText !== null && panel !== "reconnect" && (
        <div className="remote-note">
          <p className="detail-line">{sharedText}</p>
        </div>
      )}
      {rowNote !== null && (
        <div className="remote-note">
          <p className="detail-line">{rowNote}</p>
        </div>
      )}
      {props.reconnected !== undefined && (
        <div className="remote-note">
          <p className="detail-line">{props.reconnected}</p>
          <button
            type="button"
            className="link-button"
            onClick={() => {
              props.onDismissReconnected?.();
              reconnectButtonRef.current?.focus();
            }}
          >
            Dismiss<span className="visually-hidden"> the note about {remote.name}</span>
          </button>
        </div>
      )}
      {expiry !== null && (
        <div className="remote-note">
          <p className={expiry.warn ? "remote-note-failed" : "detail-line"}>{expiry.text}</p>
        </div>
      )}

      {confirming && (
        <div className="confirm" role="group" aria-label={`Confirm deleting ${remote.name}`}>
          <p>
            Delete <strong>{remote.name}</strong>? Its saved credentials are removed; files on the remote are not touched.
            {oauthType !== null && ` ${deleteAccessNote(oauthType)}`}
          </p>
          <div aria-live="assertive" className="live">
            {deleteError !== null && <p className="alert alert-error">{deleteError}</p>}
          </div>
          <div className="actions">
            <button type="button" className="button button-danger" onClick={confirmDelete} disabled={deleting}>
              {deleting ? "Deleting…" : "Delete remote"}
            </button>
            <button
              ref={cancelDeleteRef}
              type="button"
              className="button"
              onClick={() => {
                showPanel("none");
                setDeleteError(null);
              }}
            >
              Keep remote
            </button>
          </div>
        </div>
      )}

      {panel === "rename" && oauthType !== null && (
        <RenamePanel
          remote={remote}
          type={oauthType}
          onSaved={(name) => {
            showPanel("none");
            props.onRenamed(name);
          }}
          onCancel={() => showPanel("none")}
        />
      )}
      {/* A reopening replaces an open panel with a fresh one (its box, its note, its focus). */}
      {panel === "reconnect" && oauthType !== null && (
        <ReconnectPanel
          key={reopened === undefined ? "reconnect" : `reopened-${reopenCount}`}
          remote={remote}
          type={oauthType}
          others={props.others}
          initialShare={reopened?.shareSecret}
          onCancel={() => showPanel("none")}
        />
      )}
    </li>
  );
}

/* ------------------------------------------------------------------ page */

/**
 * `imported`: the form was opened from the Settings page's import plan, pre-filled from the file.
 * `restored`: the connect form's fields remembered before a sign-in that did not finish.
 */
type FormState =
  | { mode: "add"; key: number; type: FormRemoteType; name: string; imported?: ImportedRemote }
  | { mode: "connect"; key: number; type: OAuthType; name: string; imported?: ImportedRemote; restored?: ConnectMemo }
  | { mode: "edit"; remote: PublicRemote };

/**
 * The form the page opens with: a restored connect memo's form; else a settings file's remote when
 * `history.state` names one; else an empty add form. A memo and a file's remote of the same type
 * both stay (the memo's fields win); of another type, the memo wins and the file's remote is dropped.
 */
function initialForm(memo: Memo | null): FormState {
  const imported = importedRemoteFromState(history.state);
  if (memo?.kind === "connect") {
    const keep = imported !== null && imported.type === memo.type ? { imported } : {};
    return { mode: "connect", key: 0, type: memo.type, name: memo.name, restored: memo, ...keep };
  }
  if (imported !== null) {
    if (isOAuthType(imported.type)) return { mode: "connect", key: 0, type: imported.type, name: imported.name, imported };
    if (isFormType(imported.type)) return { mode: "add", key: 0, type: imported.type, name: imported.name, imported };
  }
  return { mode: "add", key: 0, type: "s3", name: "" };
}

/** This tab's sessionStorage, or null where it cannot be reached (disabled, sandboxed). */
function sessionStore(): FlagStore | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/** The notice's class by tone (each class is in the stylesheet). */
const NOTICE_CLASS: Record<NoticeTone, string> = { ok: "alert alert-ok", warn: "alert alert-warn", error: "alert alert-error" };

/** The address without changing it, for history.replaceState. */
const currentUrl = () => `${location.pathname}${location.search}${location.hash}`;

/** How the document was loaded ("navigate", "reload", "back_forward"…); undefined where the browser does not say. */
function navigationType(): string | undefined {
  try {
    return (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type;
  } catch {
    return undefined;
  }
}

export function Remotes() {
  const [remotes, setRemotes] = useState<PublicRemote[] | null>(null);
  /** The stored remotes of a type this build does not know: listed with Delete only (UnknownRemoteRow). */
  const [unknownRemotes, setUnknownRemotes] = useState<UnknownTypeRemote[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  /**
   * Read once, in one initializer (React may call an initializer twice in development; the first
   * result is kept): the provider's return (?connected / ?oauth_error), and the memo of the form
   * when this load restores one (connect-memo.ts shouldRestore; takeFirstLoad is consumed here,
   * on the document's first Remotes mount, whatever it answers).
   */
  const [mount] = useState(() => {
    const search = location.search;
    const plain = callbackNotice(search);
    const firstLoad = takeFirstLoad(landedOnRemotes());
    const store = sessionStore();
    let memo: Memo | null = null;
    // A success return of a reconnect: the reconnect memo of the same remote says so (it is not
    // restored; the success clears it below). Its row may then show the type's reconnectedNote.
    const reconnected = plain?.kind === "ok" ? reconnectedRemoteId(readMemo(store, Date.now()), plain.remoteId) : null;
    if (shouldRestore(plain?.kind ?? null, navigationType(), firstLoad)) memo = readMemo(store, Date.now());
    // Restored or not, a memo older than an hour (or malformed) does not stay in the tab.
    else dropStaleMemo(store, Date.now());
    // A restored connect names the type the return is for: the texts use that type's names of the
    // client ID and secret (Dropbox: app key, app secret).
    const returned = memo?.kind === "connect" ? callbackNotice(search, memo.type) : plain;
    return { returned, memo, search, reconnected };
  });
  const returned = mount.returned;
  const restoredMemo = mount.memo;
  /** The remote a successful return reconnected (null: a connect, an error, or no return). */
  const reconnectedId = mount.reconnected;
  /** The note shown on that remote's row after its reconnect (reconnectedNote), until dismissed. */
  const [afterReconnect, setAfterReconnect] = useState<{ remoteId: string; text: string } | null>(null);
  /**
   * The type the provider's return is for, when known: a restored connect's, or a restored
   * reconnect's remote's once the list is in. Undefined: the texts say "client ID" and "client secret".
   */
  const returnType: OAuthType | undefined = (() => {
    if (restoredMemo?.kind === "connect") return restoredMemo.type;
    if (restoredMemo?.kind !== "reconnect") return undefined;
    const r = remotes?.find((x) => x.id === restoredMemo.remoteId);
    return r !== undefined && isOAuthType(r.type) ? r.type : undefined;
  })();
  /**
   * The row whose Reconnect panel opens with the remembered box: a Back/Forward load with a
   * reconnect memo opens it at once; on an error return the notice's Edit does. One object per
   * request (each one opens a fresh panel), dropped when that panel closes.
   */
  const [reopenTarget, setReopenTarget] = useState<{ remoteId: string; shareSecret: boolean } | null>(() =>
    returned === null && restoredMemo?.kind === "reconnect" ? { remoteId: restoredMemo.remoteId, shareSecret: restoredMemo.shareSecret } : null,
  );
  const [form, setForm] = useState<FormState>(() => initialForm(restoredMemo));
  /** `focus`: move focus to the notice once it has rendered; every announce is a new object. */
  const [notice, setNotice] = useState<{ text: string; focus: boolean; tone: NoticeTone } | null>(null);
  const noticeRef = useRef<HTMLParagraphElement>(null);
  const connectedShown = useRef(false);
  const memoChecked = useRef(false);
  /**
   * The retry token of a kept sign-in (`?retry=`, Try again), held only here in memory: in state
   * for rendering and mirrored in a ref for the handlers. Never in storage, `history.state`, an
   * attribute or a log; it left the address with the error code.
   */
  const [retryToken, setRetryTokenState] = useState<string | null>(() => (returned?.kind === "error" ? (returned.retry ?? null) : null));
  const retryRef = useRef(retryToken);
  const setRetryToken = (token: string | null) => {
    retryRef.current = token;
    setRetryTokenState(token);
  };
  /**
   * The return's error notice is still the one shown: its Try again and Edit go with it. Mirrored
   * in a ref, so a Try again that comes back after another notice replaced it does nothing more.
   */
  const [offer, setOfferState] = useState(returned?.kind === "error");
  const offerRef = useRef(offer);
  const setOffer = (shown: boolean) => {
    offerRef.current = shown;
    setOfferState(shown);
  };
  /**
   * Whether this page is still mounted: a Try again that comes back after the page was left (an
   * in-app link) must not navigate to the provider. Set in the effect, so React's StrictMode
   * remount sets it back to true.
   */
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [retrying, setRetrying] = useState(false);
  /** A Try again failed: its text points at Edit, so Edit stays even with no token and no memo. */
  const [retryFailed, setRetryFailed] = useState(false);
  useResetOnPageShow(useCallback(() => setRetrying(false), []));
  /** After switching between the add and connect forms: the type chip to focus once it has rendered. */
  const [focusChip, setFocusChip] = useState<RemoteType | null>(null);

  const reload = useCallback(async () => {
    try {
      const all = await listAllRemotes();
      setRemotes(all.filter((r): r is PublicRemote => !isUnknownTypeRemote(r)));
      setUnknownRemotes(all.filter(isUnknownTypeRemote));
      setLoadError(null);
    } catch (err) {
      setLoadError(messageOf(err));
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  /** Deletes the kept sign-in, if one is held; the page does not wait (it expires anyway). */
  const discardRetry = () => {
    const token = retryRef.current;
    if (token === null) return;
    setRetryToken(null);
    void discardOAuthRetry(token).catch(() => {});
  };
  /** Any other notice (or none) replaces the return's: Try again and Edit go, a held token is discarded. */
  const replaceNotice = (next: { text: string; focus: boolean; tone: NoticeTone } | null) => {
    setOffer(false);
    discardRetry();
    setNotice(next);
  };
  const announce = (text: string, focus = false, tone: NoticeTone = "ok") => replaceNotice({ text, focus, tone });

  /** Try again: a new sign-in from the kept request (POST /api/oauth/retry); nothing is typed. */
  const tryAgain = async () => {
    const token = retryRef.current;
    if (retrying || token === null) return;
    // Taken from the page while in flight (the button stays disabled through `retrying`): a
    // notice that replaces the return's meanwhile finds no token to discard, so the two never race.
    retryRef.current = null;
    setRetrying(true);
    let url: string;
    try {
      url = (await retryOAuth(token)).authorizeUrl;
    } catch (err) {
      const code = err instanceof ApiFailure ? err.code : undefined;
      // No answer from the Worker (no connection, an expired Access sign-in): the request is still
      // kept. Any answer used it up (single use).
      const kept = retryKeepsToken(code);
      if (!offerRef.current || !mountedRef.current) {
        // Another notice replaced the return's meanwhile, or the page was left: that notice (or
        // page) stays; a still-kept request goes, since no Try again can reach it any more.
        setRetryToken(null);
        if (kept) void discardOAuthRetry(token).catch(() => {});
        setRetrying(false);
        return;
      }
      setRetryToken(kept ? token : null);
      setRetryFailed(true);
      setNotice({ text: retryFailureText(code, messageOf(err), returnType), focus: true, tone: "error" });
      setRetrying(false);
      return;
    }
    setRetryToken(null);
    if (!offerRef.current || !mountedRef.current) {
      // Another notice replaced the return's meanwhile, or the page was left: no navigation; the
      // newer notice, or the page now shown, stays.
      setRetrying(false);
      return;
    }
    if (!isAuthorizeUrl(url)) {
      setRetryFailed(true);
      setNotice({ text: UNEXPECTED_SIGN_IN, focus: true, tone: "error" });
      setRetrying(false);
      return;
    }
    // The memo and the settings-import flag stay as they are, for the next return.
    window.location.assign(url);
  };

  /**
   * Edit (Ruling R7): the kept sign-in is discarded, then back to the form: a remembered reconnect
   * whose remote is in the list opens that row's Reconnect panel (focused on its secret field);
   * otherwise the form's heading takes the focus. The notice text stays.
   */
  const editAfterFailure = () => {
    discardRetry();
    const memo = restoredMemo;
    if (memo?.kind === "reconnect" && remotes?.some((r) => r.id === memo.remoteId) === true) {
      setReopenTarget({ remoteId: memo.remoteId, shareSecret: memo.shareSecret });
      return;
    }
    document.querySelector<HTMLElement>("[data-form-heading]")?.focus();
  };
  const buttons = retryButtons({ tokenHeld: retryToken !== null, retrying, memoRestored: restoredMemo !== null, retryFailed });
  /** A remembered reconnect is opened only from the list: Edit waits for it (a failed load falls back to the form). */
  const editWaits = restoredMemo?.kind === "reconnect" && remotes === null && loadError === null;
  // Focus after React has committed the notice: a requestAnimationFrame queued after an await can
  // run before that commit and find no element (then focus stayed on <body>).
  useEffect(() => {
    if (notice?.focus === true) noticeRef.current?.focus();
  }, [notice]);

  // The provider's return: the query is removed at once (a reload must not show it again); an
  // error is shown now, a success once the list says which remote it was.
  useEffect(() => {
    if (returned === null) return;
    history.replaceState(history.state, "", `${location.pathname}${searchWithoutCallback(location.search)}${location.hash}`);
    if (returned.kind === "error") {
      // A connect from a settings file may be tried again: its flag stays (unless stale).
      takeImportConnect(sessionStore(), "error", Date.now());
      setNotice({ text: returned.text, focus: true, tone: "error" });
    }
  }, [returned]);

  // A reconnect's return: its remote's type is known once the list is in. When that type names
  // its fields otherwise (Dropbox), the error notice, if it is still the return's, says so; no
  // other notice is replaced and the focus stays where it is.
  useEffect(() => {
    if (returned?.kind !== "error" || restoredMemo?.kind !== "reconnect" || returnType === undefined) return;
    const named = callbackNotice(mount.search, returnType);
    if (named?.kind !== "error" || named.text === returned.text) return;
    setNotice((n) => (n !== null && n.text === returned.text ? { ...n, text: named.text, focus: false } : n));
  }, [returned, restoredMemo, returnType, mount.search]);

  useEffect(() => {
    // Once the list has loaded, or failed to: the query is already gone, so the user always gets
    // a confirmation. Only a remote the list knows is named (nothing from the URL is shown).
    if (returned?.kind !== "ok" || (remotes === null && loadError === null) || connectedShown.current) return;
    connectedShown.current = true;
    // Connected: the form remembered before the sign-in is no longer needed.
    clearMemo(sessionStore());
    clearTestResult(returned.remoteId);
    const r = remotes?.find((x) => x.id === returned.remoteId);
    // A reconnect of a type with a note about the earlier sign-in (pCloud: Linked Apps is the sure way): the row says so, once.
    const note = r !== undefined && r.id === reconnectedId && isOAuthType(r.type) ? reconnectedNote(r.type) : null;
    if (r !== undefined && note !== null) setAfterReconnect({ remoteId: r.id, text: note });
    const fromFile = takeImportConnect(sessionStore(), "connected", Date.now());
    // A reconnect with "Also save the client secret": how many other remotes got it (counts only).
    const shared = secretSharedText(returned.secretUpdated, returned.secretFailed, r !== undefined && isOAuthType(r.type) ? r.type : undefined);
    setNotice({
      text: `${r === undefined ? "Connected." : `Connected “${r.name}”. Test it, then use it in a job.`}${shared === null ? "" : ` ${shared}`}${fromFile ? ` ${IMPORT_CHOOSE_AGAIN}` : ""}`,
      focus: true,
      tone: "ok",
    });
  }, [returned, remotes, loadError, reconnectedId]);

  // A restored reconnect memo whose remote is not in the list (deleted meanwhile) is forgotten
  // once the list has loaded.
  useEffect(() => {
    if (restoredMemo?.kind !== "reconnect" || remotes === null || memoChecked.current) return;
    memoChecked.current = true;
    if (!remotes.some((r) => r.id === restoredMemo.remoteId)) clearMemo(sessionStore());
  }, [restoredMemo, remotes]);

  // The file's remote stays in history.state only while its pre-filled form is open (add or
  // connect): once the user saved, reset, switched or edited another remote, a reload or Back must
  // not open it again.
  const formImported = form.mode === "edit" ? undefined : form.imported;
  useEffect(() => {
    if (formImported !== undefined || importedRemoteFromState(history.state) === null) return;
    history.replaceState(null, "", currentUrl());
  }, [formImported]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: form is a deliberate extra trigger (a form change in the same tick re-runs the focus), kept as before lint
  useEffect(() => {
    if (focusChip === null) return;
    document.querySelector<HTMLElement>(`[data-type-chip="${CSS.escape(focusChip)}"]`)?.focus();
    setFocusChip(null);
  }, [focusChip, form]);

  const nextKey = (f: FormState) => (f.mode === "edit" ? Date.now() : f.key) + 1;
  const resetForm = () => setForm((f) => ({ mode: "add", key: nextKey(f), type: "s3", name: "" }));
  const switchForm = (type: RemoteType, name: string) => {
    setForm((f) => (isOAuthType(type) ? { mode: "connect", key: nextKey(f), type, name } : { mode: "add", key: nextKey(f), type, name }));
    setFocusChip(type);
  };

  const onSaved = async ({ id, name, test }: { id: string; name: string; test: boolean }) => {
    const fromFile = form.mode === "add" && form.imported !== undefined;
    // The old result described the old settings.
    clearTestResult(id);
    resetForm();
    const after = fromFile ? ` ${IMPORT_CHOOSE_AGAIN}` : "";
    announce(test ? `Saved “${name}”. Testing the connection…` : `Saved “${name}”.${after}`, true);
    void reload();
    if (test) {
      const result = await runTest(id);
      // A failed test after a successful save is a warning: the remote was saved.
      const done = savedTestNotice(name, result, fromFile ? IMPORT_CHOOSE_AGAIN : "");
      announce(done.text, false, done.tone);
    }
  };

  return (
    <section className="page">
      <div className="page-head">
        <h1 tabIndex={-1}>Remotes</h1>
        <p className="lede">
          Storage the app can read from and write to. Credentials are encrypted in your own Cloudflare account and never shown again.
        </p>
      </div>

      <div aria-live="polite" className="live">
        {notice !== null && (
          <p className={NOTICE_CLASS[notice.tone]} ref={noticeRef} tabIndex={-1}>
            {notice.text}
          </p>
        )}
        {/* The return's error notice: Try again while a kept sign-in is held, Edit then too, after a restore and after a failed Try again (retryButtons). */}
        {notice !== null && offer && buttons.edit && (
          <>
            {buttons.tryAgain && <p className="hint">{tryAgainHint(returnType)}</p>}
            <div className="actions">
              {buttons.tryAgain && (
                <button type="button" className="button button-primary" disabled={retrying} onClick={() => void tryAgain()}>
                  {retrying ? "Opening sign-in…" : TRY_AGAIN_LABEL}
                </button>
              )}
              <button type="button" className="button" disabled={retrying || editWaits} onClick={editAfterFailure}>
                {EDIT_LABEL}
                {/* Not the rows' "Edit <name>": this one goes back to the sign-in's own details. */}
                <span className="visually-hidden"> the sign-in details</span>
              </button>
            </div>
          </>
        )}
        {loadError !== null && <p className="alert alert-error">{loadError}</p>}
      </div>

      {formImported !== undefined && (
        <div className="alert alert-info import-banner">
          <p>{form.mode === "connect" ? IMPORT_CONNECT_NOTICE : IMPORT_FORM_NOTICE}</p>
          <button
            type="button"
            className="link-button"
            onClick={() => document.querySelector<HTMLElement>("[data-form-heading]")?.focus()}
          >
            Go to the form
          </button>
        </div>
      )}

      <div className="remotes-layout">
        <section className="remote-column" aria-label="Your remotes">
          {remotes === null && loadError === null && <p className="muted">Loading remotes…</p>}
          {remotes !== null && remotes.length === 0 && unknownRemotes.length === 0 && (
            <div className="empty">No remotes yet. Add the storage you back up from, and the one you back up to.</div>
          )}
          {remotes !== null && (remotes.length > 0 || unknownRemotes.length > 0) && (
            <ul className="remote-list">
              {remotes.map((r) => (
                <RemoteRow
                  key={r.id}
                  remote={r}
                  others={sameAppRemotes(remotes, r)}
                  reopenReconnect={reopenTarget !== null && reopenTarget.remoteId === r.id ? reopenTarget : undefined}
                  onReopenClosed={() => setReopenTarget(null)}
                  reconnected={afterReconnect !== null && afterReconnect.remoteId === r.id ? afterReconnect.text : undefined}
                  onDismissReconnected={() => setAfterReconnect(null)}
                  onEdit={() => {
                    replaceNotice(null);
                    setForm({ mode: "edit", remote: r });
                  }}
                  onDeleted={() => {
                    clearTestResult(r.id);
                    // Gone on the server: drop it now, even if the reload below fails.
                    setRemotes((rs) => rs?.filter((x) => x.id !== r.id) ?? rs);
                    if (form.mode === "edit" && form.remote.id === r.id) resetForm();
                    announce(`Deleted “${r.name}”.`, true);
                    void reload();
                  }}
                  onRenamed={(name) => {
                    announce(name === r.name ? `Saved “${name}”.` : `Renamed “${r.name}” to “${name}”.`);
                    void reload();
                  }}
                />
              ))}
              {unknownRemotes.map((r) => (
                <UnknownRemoteRow
                  key={r.id}
                  remote={r}
                  onDeleted={() => {
                    // Gone on the server: drop it now, even if the reload below fails.
                    setUnknownRemotes((rs) => rs.filter((x) => x.id !== r.id));
                    announce(`Deleted “${r.name}”.`, true);
                    void reload();
                  }}
                />
              ))}
            </ul>
          )}
        </section>

        {form.mode === "connect" ? (
          <ConnectForm
            key={`connect-${form.key}`}
            type={form.type}
            initialName={form.name}
            remotes={remotes ?? []}
            imported={form.imported}
            restored={form.restored}
            onLeaveImported={() =>
              setForm((f) => (f.mode === "connect" ? { mode: "connect", key: f.key, type: f.type, name: f.name } : f))
            }
            onPickFormType={(type, name) => switchForm(type, name)}
          />
        ) : (
          <RemoteForm
            key={form.mode === "edit" ? `edit-${form.remote.id}` : `add-${form.key}`}
            existing={form.mode === "edit" ? form.remote : undefined}
            {...(form.mode === "add" ? { initialType: form.type, initialName: form.name, imported: form.imported } : {})}
            onLeaveImported={() =>
              setForm((f) => (f.mode === "add" ? { mode: "add", key: f.key, type: f.type, name: f.name } : f))
            }
            onConnectType={(type, name) => switchForm(type, name)}
            onSaved={(saved) => void onSaved(saved)}
            onCancel={
              form.mode === "edit"
                ? () => {
                    const id = form.remote.id;
                    resetForm();
                    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-edit-id="${CSS.escape(id)}"]`)?.focus());
                  }
                : undefined
            }
          />
        )}
      </div>
    </section>
  );
}
