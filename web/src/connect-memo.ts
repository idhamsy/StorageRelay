/**
 * The memo of a connect or reconnect across the provider's sign-in (Ruling R10), as plain data: no
 * React, and no I/O beyond the `FlagStore` (the tab's sessionStorage) handed in, so it is tested
 * in Node.
 *
 * "Connect" and "Continue" leave the app for Google's, Microsoft's, Dropbox's or pCloud's sign-in page. Just before the
 * page navigates there, the form's NON-SECRET fields are written to this tab's sessionStorage under
 * one key: for a connect the type, name, client ID, tenant, "Encode special names" and the app
 * choice (`appFrom`); for a reconnect the remote's id and the "Also save the client secret" box.
 * The client secret is never part of it: each field is named when the memo is written (no draft
 * is spread into it, and the draft's secret is never read), and a stored value holding any other
 * key, `clientSecret` included, is void.
 *
 * It is read back on two occasions only (shouldRestore): on the provider's error return
 * (`?oauth_error=`), and on the first Remotes mount of a document that was loaded by Back or
 * Forward with Remotes as its first route (takeFirstLoad, landedOnRemotes): a Back from the
 * provider's own error page after the browser dropped the page from its back/forward cache. Never
 * on an ordinary visit, a reload or a later in-app visit to Remotes. It is removed on a successful
 * return, when another type is picked in the restored form, when a restored Reconnect panel is
 * cancelled, when a write fails (an older memo never stands in for a newer attempt), and whenever
 * it is found stale (older than an hour) or malformed: every Remotes mount checks (dropStaleMemo).
 * Every function is a no-op where storage cannot be reached.
 *
 * On a successful return (`?connected=<id>`) the memo is not restored, but it is read once before
 * it is removed, for one fact only (reconnectedRemoteId): whether the sign-in was a reconnect of
 * that same remote, so its row can show the type's note after a reconnect (oauth-form.ts
 * reconnectedNote; pCloud: where to make sure the earlier sign-in has ended). Nothing else of it
 * is used.
 */
import { isOAuthType, unknownType, type OAuthType } from "./api.js";
import { secretWords, type OAuthDraft } from "./oauth-form.js";
import { parseRoute } from "./router.js";
import type { FlagStore } from "./settings-file.js";

export const CONNECT_MEMO_KEY = "storagerelay.connect-memo";
/** One hour, the settings-import flag's time (IMPORT_CONNECT_TTL_MS). */
export const CONNECT_MEMO_TTL_MS = 60 * 60 * 1000;

export interface ConnectMemo {
  v: 1;
  at: number;
  kind: "connect";
  type: OAuthType;
  name: string;
  clientId: string;
  tenant: string;
  encodeNames: boolean;
  /** "" (a client by hand) or the id of the remote whose app is used. */
  appFrom: string;
}

export interface ReconnectMemo {
  v: 1;
  at: number;
  kind: "reconnect";
  remoteId: string;
  /** The "Also save the client secret…" box. */
  shareSecret: boolean;
}

export type Memo = ConnectMemo | ReconnectMemo;

/** The keys of each shape, sorted: a stored value must have exactly these. */
const CONNECT_KEYS = ["appFrom", "at", "clientId", "encodeNames", "kind", "name", "tenant", "type", "v"].join(",");
const RECONNECT_KEYS = ["at", "kind", "remoteId", "shareSecret", "v"].join(",");

/** The same limits as the connect form and the server (oauth-form.ts, src/api/remotes.ts). */
const MAX_NAME_LENGTH = 100;
const MAX_CLIENT_ID_LENGTH = 512;
const MAX_TENANT_LENGTH = 128;
const CONTROL_CHARS = /\p{Cc}/u;
/** A remote id as the Worker makes them (oauth-form.ts REMOTE_ID). */
const REMOTE_ID = /^[A-Za-z0-9-]{1,64}$/;

function write(store: FlagStore | null, memo: Memo): void {
  try {
    store?.setItem(CONNECT_MEMO_KEY, JSON.stringify(memo));
  } catch {
    // No storage (disabled, sandboxed or full): the form is simply not restored. An older memo
    // must not be restored with another attempt's fields either, so it goes.
    clearMemo(store);
  }
}

/**
 * Writes the connect form's non-secret fields; `d.appFrom` is the resolved choice ("" or an id).
 * Strings are trimmed as startBody trims them; a reused app's client ID and tenant are not shown
 * by the form, so they are written as "" and "consumers". Never reads `d.clientSecret`. Never throws.
 */
export function saveConnectMemo(store: FlagStore | null, d: OAuthDraft, now: number): void {
  const appFrom = d.appFrom ?? "";
  const reuse = appFrom !== "";
  const memo: ConnectMemo = {
    v: 1,
    at: now,
    kind: "connect",
    type: d.type,
    name: d.name.trim(),
    clientId: reuse ? "" : d.clientId.trim(),
    tenant: reuse ? "consumers" : d.tenant.trim(),
    encodeNames: d.encodeNames,
    appFrom,
  };
  write(store, memo);
}

/** Writes the reconnect's remote id and its "Also save the client secret" box. Never throws. */
export function saveReconnectMemo(store: FlagStore | null, remoteId: string, shareSecret: boolean, now: number): void {
  write(store, { v: 1, at: now, kind: "reconnect", remoteId, shareSecret });
}

/** Never throws. */
export function clearMemo(store: FlagStore | null): void {
  try {
    store?.removeItem(CONNECT_MEMO_KEY);
  } catch {
    // Expires on its own.
  }
}

const shortText = (v: unknown, max: number, codePoints = false): v is string =>
  typeof v === "string" && (codePoints ? [...v].length : v.length) <= max && !CONTROL_CHARS.test(v);

/** The parsed value as a memo, or null when it is not exactly one of the two shapes or not fresh. */
function asMemo(raw: string, now: number): Memo | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).sort().join(",");
  if (o["v"] !== 1) return null;
  const at = o["at"];
  if (typeof at !== "number" || !Number.isFinite(at) || now - at < 0 || now - at > CONNECT_MEMO_TTL_MS) return null;
  if (o["kind"] === "connect" && keys === CONNECT_KEYS) {
    const { type: t, name, clientId, tenant, encodeNames, appFrom } = o;
    // Any connected type (api.ts OAUTH_TYPES, the list the type is made from, so none is missed).
    if (typeof t !== "string" || !isOAuthType(t)) return null;
    const type: OAuthType = t;
    if (!shortText(name, MAX_NAME_LENGTH, true) || !shortText(clientId, MAX_CLIENT_ID_LENGTH) || !shortText(tenant, MAX_TENANT_LENGTH)) return null;
    if (typeof encodeNames !== "boolean") return null;
    if (typeof appFrom !== "string" || (appFrom !== "" && !REMOTE_ID.test(appFrom))) return null;
    return { v: 1, at, kind: "connect", type, name, clientId, tenant, encodeNames, appFrom };
  }
  if (o["kind"] === "reconnect" && keys === RECONNECT_KEYS) {
    const { remoteId, shareSecret } = o;
    if (typeof remoteId !== "string" || !REMOTE_ID.test(remoteId) || typeof shareSecret !== "boolean") return null;
    return { v: 1, at, kind: "reconnect", remoteId, shareSecret };
  }
  return null;
}

/**
 * The memo when it is well formed and at most CONNECT_MEMO_TTL_MS old; anything else is removed
 * and null. Never throws.
 */
export function readMemo(store: FlagStore | null, now: number): Memo | null {
  if (store === null) return null;
  let raw: string | null;
  try {
    raw = store.getItem(CONNECT_MEMO_KEY);
  } catch {
    return null;
  }
  if (raw === null) return null;
  const memo = asMemo(raw, now);
  if (memo === null) clearMemo(store);
  return memo;
}

/**
 * Removes a memo that is stale (older than CONNECT_MEMO_TTL_MS) or malformed, and returns nothing:
 * run on every Remotes mount that restores nothing, so an old memo does not linger in the tab. A
 * fresh one stays (it may still serve a Back). Never throws.
 */
export function dropStaleMemo(store: FlagStore | null, now: number): void {
  readMemo(store, now);
}

/** `base` with the memo's fields; the client secret is always "". */
export function draftFromMemo(memo: ConnectMemo, base: OAuthDraft): OAuthDraft {
  return {
    ...base,
    type: memo.type,
    name: memo.name,
    clientId: memo.clientId,
    tenant: memo.tenant,
    encodeNames: memo.encodeNames,
    appFrom: memo.appFrom,
    clientSecret: "",
  };
}

/**
 * Whether a memo is used on this mount (Ruling R10): on an error return; on a Back/Forward load
 * without a callback, but only on the document's first Remotes mount when Remotes is the route
 * the document loaded on; never after a success, on an ordinary visit, on a reload, or on a
 * later in-app visit. `navigationType` is `performance.getEntriesByType("navigation")[0]?.type`:
 * it describes the document's load and never changes, hence `firstLoad`.
 */
export function shouldRestore(returned: "ok" | "error" | null, navigationType: string | undefined, firstLoad: boolean): boolean {
  if (returned === "error") return true;
  if (returned === "ok") return false;
  return navigationType === "back_forward" && firstLoad;
}

/** The path the document loaded on, recorded when this module is evaluated (the app is one bundle). */
const LANDED_PATH = typeof location === "undefined" ? null : location.pathname;

/** The document loaded on the Remotes page (the router's own matcher, so "/remotes/" counts too). */
export function landedOnRemotes(): boolean {
  return LANDED_PATH !== null && parseRoute(LANDED_PATH).page === "remotes";
}

let firstLoadTaken = false;

/**
 * True at most once per document: on the first call, and only when `landedHere` (the document
 * loaded on the Remotes page). A module-level flag; every later call (a later mount of Remotes
 * after in-app navigation) returns false.
 */
export function takeFirstLoad(landedHere: boolean): boolean {
  const first = !firstLoadTaken && landedHere;
  firstLoadTaken = true;
  return first;
}

/** Test seam: clears the module-level flag. */
export function resetFirstLoadForTests(): void {
  firstLoadTaken = false;
}

/**
 * The remote a successful return reconnected: `remoteId` (the return's `connected`) when `memo` is
 * a reconnect memo of that same remote, else null (a connect, another remote's reconnect, or no
 * memo: storage off, stale or malformed, so no note rather than a wrong one).
 */
export function reconnectedRemoteId(memo: Memo | null, remoteId: string): string | null {
  return memo?.kind === "reconnect" && memo.remoteId === remoteId ? remoteId : null;
}

/** The line above a restored connect form that asks for the secret, named as `type` names it (secretWords). */
export function restoredNote(type?: OAuthType): string {
  return `Restored from before the sign-in. The ${secretWords(type).secret} is never kept in this browser: type it again.`;
}
/** restoredNote without a known type. */
export const RESTORED_NOTE = restoredNote();
/** The same, when the form uses the app of an existing remote (no secret to type). */
export const RESTORED_NOTE_REUSE = "Restored from before the sign-in.";
/** The line at the top of a Reconnect panel reopened from the memo, its secret named as `type` names it. */
export function reopenedNote(type?: OAuthType): string {
  // pCloud's Reconnect takes the saved Client secret again, never another one (Q9): no "new".
  const which = type === undefined ? "new" : reconnectSecretWord(type);
  return `Reopened from before the sign-in. A${which === "" ? "" : ` ${which}`} ${secretWords(type).secret}, if you typed one, must be typed again: it is never kept in this browser.`;
}

/** The word before the secret in reopenedNote: "new" where the Reconnect panel asks for a new one. */
function reconnectSecretWord(type: OAuthType): string {
  switch (type) {
    case "gdrive":
    case "onedrive":
    case "dropbox":
      return "new";
    case "pcloud":
      return "";
    default:
      return unknownType(type);
  }
}
/** reopenedNote without a known type. */
export const REOPENED_NOTE = reopenedNote();
