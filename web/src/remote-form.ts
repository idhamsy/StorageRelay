/**
 * The add/edit remote form as plain data: presets from shared/presets.ts, the fields each one
 * needs, validation, and the request body. No React and no I/O, so it is tested in Node.
 *
 * A preset's URL is a template (`https://<accountid>.r2.cloudflarestorage.com`); each
 * `<placeholder>` becomes its own input ("vars"), and the URL is built from them. "Custom"
 * shows the raw URL fields instead. A WebDAV remote can also be limited to a folder, which is
 * appended to the URL (the API has no separate folder field: the base URL is the remote's root).
 * pCloud is not a WebDAV preset: a saved remote at pCloud's WebDAV servers opens as Custom,
 * unchanged, and pcloudWebdavNote gives the warning shown under its URL, which points at the
 * pCloud storage type (connected in oauth-form.ts).
 *
 * SFTP: host, port, user, a login method (password, or a private key with its passphrase), a
 * folder, and the server's host key. Its presets (SFTP_PRESETS) fill the port and build the host
 * from a host pattern (`<user>.your-storagebox.de`) the same way; "Generic SFTP server" (CUSTOM,
 * the default) shows the raw Host input. A preset never carries a fingerprint: the key is fetched
 * (`fetchSftpHostKey`), shown, compared by the user with the server's real fingerprint obtained
 * another way, and confirmed; only then can the remote be saved with it as its pin. Any change of
 * host or port, a preset switch included, clears a fetched key (updateSftp).
 *
 * "Encode special names" (S3 here; Google Drive and OneDrive in oauth-form.ts and the rename
 * panel): ticked for a new remote, as stored for a saved one (absent → off), as the settings file
 * says for one pre-filled from it. Changing it on a saved remote clears the index of every job
 * using it, so the form asks for a confirmation (encodingChange) and sends the field only when it
 * changed.
 *
 * "This server takes whole files only" (SFTP, plan 2026-12-04): off for a new remote, as stored
 * for a saved one (absent → off), as the settings file says for one pre-filled from it. The API
 * stores it only when true and switches it off on a PUT without it, so `toRequest` always sends
 * it as a boolean. A save refused with 409 run_active (a job using the remote is running) shows
 * SAVE_RUN_ACTIVE (saveFailureMessage).
 */
import { OPTION_LABEL } from "../../shared/item-messages.js";
import { MAX_REQUEST_PART_MIB } from "../../shared/request-limit.js";
import { S3_PRESETS, SFTP_PRESETS, WEBDAV_PRESETS } from "../../shared/presets.js";
import { SFTP_WHOLE_MAX_GIB } from "../../shared/whole-file-limits.js";
import { isSftpHostKeyType } from "../../shared/sftp-host-keys.js";
import type { ApiFailure, PublicRemote, RemoteInput, FormRemoteType, S3Config, SftpConfig } from "./api.js";
import type { TestState } from "./test-results.js";

export const CUSTOM = "custom";

export interface S3Fields {
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  pathStyle: boolean;
  fixedPartSize: boolean;
  /** "Encode special names" (OPTION_LABEL). */
  encodeNames: boolean;
}

export interface WebdavFields {
  /** The raw URL, used only by Custom (presets build theirs from the template). */
  baseUrl: string;
  username: string;
  /** Optional folder under the URL, "/"-separated and unencoded; "" is the URL itself. */
  folder: string;
}

export interface SftpFields {
  host: string;
  /** As typed; "22" by default. */
  port: string;
  username: string;
  auth: "password" | "key";
  /** Write-only, like `secret` (which holds the SFTP password). Sent only together with `passphrase`. */
  privateKey: string;
  passphrase: string;
  /** The remote's root: "" is the folder the login lands in. */
  folder: string;
  /** The fingerprint fetched for exactly this host and port, or "" */
  hostKey: string;
  /**
   * Its key type ("ssh-ed25519", "ssh-rsa", …): as fetched, or as saved with the remote's pin; ""
   * for a pin saved without one. Sent with the pin when it is one of the five host-key types
   * (toRequest): every connection asks for that type first.
   */
  hostKeyType: string;
  /** An RSA key's size in bits as the fetch reported it; 0 when unknown (not fetched, not RSA). */
  hostKeyBits: number;
  /**
   * The key came from "Use the server's strongest key" (a fetch without the saved type): a key of
   * another type than the saved pin's is then compared and confirmed, not warned about (hostKeyView
   * `otherKey`), but only while no ordinary fetch ran for this address (Ruling 10). The mark is
   * cleared by any other fetch, a host or port change and "Keep the saved key".
   */
  strongest: boolean;
  /**
   * Ruling 9: every fingerprint an ordinary "Fetch host key" returned for this address; such a key, when it is not
   * the pin, is always `differs`. Ruling 10: while it holds any key (or `ordinaryFetchStarted`), a strongest key that
   * is not the pin is `differs` too. Emptied only with the pin fields for a new address (NO_HOST_KEY); never sent.
   */
  ordinaryKeys: readonly string[];
  /**
   * An ordinary "Fetch host key" was started for this address (withOrdinaryFetchStarted), whether it
   * answered or failed: Ruling 10 counts it like a key in `ordinaryKeys`, so a dropped ordinary fetch
   * still makes a strongest key that is not the pin `differs`. Cleared on any host or port change
   * and with the pin fields (NO_HOST_KEY); never sent.
   */
  ordinaryFetchStarted: boolean;
  /** "<host>:<port>" the fingerprint was fetched for: editing either field clears the confirmation. */
  hostKeyFor: string;
  /** The user ticked "I compared the fingerprint and it matches" (true for a saved remote's pin). */
  confirmed: boolean;
  /** "This server takes whole files only" (WHOLE_FILES_LABEL); always sent (toRequest). */
  wholeFiles: boolean;
}

/**
 * Where an SFTP draft's host key stands. `matches-saved` / `differs-from-saved`: fetched again
 * on an edit, compared with the remote's saved pin (same host and port only).
 */
export type HostKeyState = "none" | "fetched" | "confirmed" | "matches-saved" | "differs-from-saved";

/** Everything the form holds. `secret` is the S3 secret key, the WebDAV password or the SFTP password. */
export interface Draft {
  type: FormRemoteType;
  /** A key of S3_PRESETS / WEBDAV_PRESETS / SFTP_PRESETS, or CUSTOM. */
  preset: string;
  name: string;
  /** Values for the preset's `<placeholder>`s, by placeholder name, unencoded. */
  vars: Record<string, string>;
  s3: S3Fields;
  webdav: WebdavFields;
  sftp: SftpFields;
  secret: string;
}

/**
 * Field name → message. Keys: name, endpoint, region, bucket, accessKeyId, baseUrl, username,
 * folder, secret, `var:<placeholder>`; for SFTP also host, port, auth, passphrase and hostKey
 * (`secret` is then the password or the private key, whichever the login method uses).
 */
export type FieldErrors = Record<string, string>;

export interface PresetOption {
  key: string;
  label: string;
}

const PLACEHOLDER = /<([a-z]+)>/g;
const CONTROL_CHARS = /\p{Cc}/u;

/**
 * The order the provider menu lists presets in; data stays in shared/presets.ts. For S3 and
 * WebDAV the first is the default and Custom comes last; for SFTP Custom ("Generic SFTP server")
 * comes first and is the default.
 */
const PRESET_ORDER: Record<FormRemoteType, readonly string[]> = {
  s3: ["r2", "aws", "b2", "wasabi", "digitalocean", "hetzner_s3", "idrive_e2", "ovh", "minio"],
  webdav: ["nextcloud", "owncloud", "hetzner", "koofr", "fastmail", "infinicloud", "yandex"],
  sftp: ["hetzner_box", "rsync_net"],
};

function presetsOf(type: FormRemoteType): Record<string, { label: string; help: string }> {
  if (type === "sftp") return SFTP_PRESETS;
  return type === "s3" ? S3_PRESETS : WEBDAV_PRESETS;
}

/** The preset a new draft of this type starts on. */
function defaultPreset(type: FormRemoteType): string {
  return type === "sftp" ? CUSTOM : (orderedKeys(type)[0] ?? CUSTOM);
}

/** Preset keys in menu order; any preset the order list does not name comes after. */
function orderedKeys(type: FormRemoteType): string[] {
  const keys = Object.keys(presetsOf(type));
  const known = PRESET_ORDER[type].filter((k) => keys.includes(k));
  return [...known, ...keys.filter((k) => !known.includes(k))];
}

/** The preset's help text, or undefined for Custom. */
export function presetHelp(type: FormRemoteType, preset: string): string | undefined {
  return Object.hasOwn(presetsOf(type), preset) ? presetsOf(type)[preset]!.help : undefined;
}

export function presetOptions(type: FormRemoteType): PresetOption[] {
  const presets = presetsOf(type);
  const options = orderedKeys(type).map((key) => ({ key, label: presets[key]!.label }));
  if (type === "sftp") return [{ key: CUSTOM, label: "Generic SFTP server" }, ...options];
  return [...options, { key: CUSTOM, label: type === "s3" ? "Custom S3-compatible endpoint" : "Custom WebDAV server" }];
}

/**
 * The URL (and for S3 the region) templates of a preset; undefined for Custom. For SFTP `url` is
 * the host pattern: it has no scheme, so its placeholders count as host parts (inHost).
 */
function templatesOf(type: FormRemoteType, preset: string): { url: string; region?: string } | undefined {
  if (type === "sftp") {
    const p = Object.hasOwn(SFTP_PRESETS, preset) ? SFTP_PRESETS[preset] : undefined;
    return p && { url: p.host };
  }
  if (type === "s3") {
    const p = Object.hasOwn(S3_PRESETS, preset) ? S3_PRESETS[preset] : undefined;
    return p && { url: p.endpoint, region: p.region };
  }
  const p = Object.hasOwn(WEBDAV_PRESETS, preset) ? WEBDAV_PRESETS[preset] : undefined;
  return p && { url: p.baseUrl };
}

/** Placeholder names in the preset's templates, in order of first appearance. */
export function placeholdersOf(type: FormRemoteType, preset: string): string[] {
  const t = templatesOf(type, preset);
  if (t === undefined) return [];
  const names: string[] = [];
  for (const tpl of [t.url, t.region ?? ""]) {
    for (const m of tpl.matchAll(PLACEHOLDER)) if (!names.includes(m[1]!)) names.push(m[1]!);
  }
  return names;
}

/** True when the placeholder sits in the URL's host (`https://<here>.example.com/...`). */
function inHost(template: string, name: string): boolean {
  const authority = template.replace(/^https?:\/\//, "").split("/")[0] ?? "";
  return authority.includes(`<${name}>`);
}

/** True when the placeholder sits in the URL's path, where its value is percent-encoded. */
function inPath(template: string, name: string): boolean {
  return /^https?:\/\//.test(template) && !inHost(template, name) && template.includes(`<${name}>`);
}

const HOST_VALUE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/;

const VAR_LABELS: Record<string, string> = {
  accountid: "Account ID",
  region: "Region",
  host: "Server host name",
  user: "User",
  server: "Server",
};

const VAR_OVERRIDES: Record<string, Record<string, { label?: string; hint?: string }>> = {
  aws: { region: { hint: "The bucket's region, e.g. us-east-1" } },
  r2: { accountid: { hint: "From the R2 overview page" } },
  b2: { region: { hint: "From the bucket's endpoint, e.g. us-west-004" } },
  wasabi: { region: { hint: "The bucket's region, e.g. eu-central-1" } },
  digitalocean: { region: { label: "Datacenter region", hint: "e.g. nyc3, ams3, fra1, sgp1" } },
  hetzner_s3: { region: { label: "Location", hint: "fsn1, nbg1 or hel1" } },
  idrive_e2: { region: { hint: "From the bucket's endpoint, e.g. us-west-1" } },
  ovh: { region: { hint: "Lower case, e.g. gra, sbg, eu-west-par" } },
  minio: { host: { hint: "e.g. minio.example.com (port 9000; choose Custom for another port)" } },
  nextcloud: {
    host: { hint: "e.g. cloud.example.com" },
    user: { label: "User ID", hint: "As shown in Files settings → WebDAV; can differ from your login name" },
  },
  hetzner: { user: { label: "Storage Box user", hint: "e.g. u123456 or a sub-account such as u123456-sub1" } },
  owncloud: { host: { hint: "e.g. cloud.example.com" } },
  infinicloud: {
    host: { label: "Server name", hint: "The first part of the WebDAV Connection URL on My Page, e.g. sample" },
  },
  hetzner_box: { user: { label: "Storage Box user", hint: "A sub-account such as u123456-sub1" } },
  rsync_net: { server: { hint: "The part before .rsync.net, e.g. xx-s000" } },
};

export function varLabel(preset: string, name: string): { label: string; hint?: string } {
  const o = VAR_OVERRIDES[preset]?.[name];
  const label = o?.label ?? VAR_LABELS[name] ?? name;
  return o?.hint === undefined ? { label } : { label, hint: o.hint };
}

/** Exported for the test that walks every label through the validation messages. */
export const CREDENTIAL_LABELS: Readonly<Record<string, { user: string; secret: string }>> = {
  s3: { user: "Access key ID", secret: "Secret access key" },
  webdav: { user: "Username", secret: "Password" },
  b2: { user: "keyID", secret: "applicationKey" },
  nextcloud: { user: "Login name", secret: "App password" },
  hetzner: { user: "Storage Box user name", secret: "Password" },
  koofr: { user: "Koofr email address", secret: "App password" },
  fastmail: { user: "Fastmail address", secret: "App password" },
  owncloud: { user: "User name", secret: "App password" },
  infinicloud: { user: "Connection ID", secret: "Apps Password" },
  yandex: { user: "Yandex login", secret: "App password" },
  sftp: { user: "User", secret: "Password" },
};

/** What the user / secret inputs are called for this provider. */
export function credentialLabels(type: FormRemoteType, preset: string): { user: string; secret: string } {
  return (preset !== CUSTOM && CREDENTIAL_LABELS[preset]) || CREDENTIAL_LABELS[type]!;
}

/** Proper names in credential labels: kept as written inside a sentence. */
export const PROPER_NAMES = /\b(Storage Box|Hetzner|Koofr|Fastmail|Yandex)\b/;

/**
 * A credential label inside a sentence ("Enter the …"): each capitalised word ("Password",
 * "Apps") is lower-cased, except proper names (PROPER_NAMES) and words with other capitals
 * ("ID", "keyID", "applicationKey"). "Apps Password" → "apps password",
 * "Connection ID" → "connection ID", "Koofr email address" unchanged.
 */
export function inSentence(label: string): string {
  return label
    .split(PROPER_NAMES)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(/\b[A-Z][a-z]+\b/g, (w) => w.toLowerCase())))
    .join("");
}

/** Fills a template; path placeholders are percent-encoded, empty ones stay `<name>`. */
function fill(template: string, vars: Record<string, string>): string {
  return template.replace(PLACEHOLDER, (whole, name: string) => {
    const v = (vars[name] ?? "").trim();
    if (v === "") return whole;
    return inPath(template, name) ? encodeURIComponent(v) : v;
  });
}

/** Folder segments, without leading/trailing "/"; [] for "". */
function folderSegments(folder: string): string[] {
  const trimmed = folder.trim().replace(/^\/+|\/+$/g, "");
  return trimmed === "" ? [] : trimmed.split("/");
}

/** The folder appended to a base URL, each segment percent-encoded. */
function withFolder(base: string, folder: string): string {
  const segments = folderSegments(folder);
  if (segments.length === 0) return base;
  const root = base.endsWith("/") ? base : `${base}/`;
  return `${root}${segments.map((s) => encodeURIComponent(s)).join("/")}/`;
}

function folderError(folder: string): string | undefined {
  if (CONTROL_CHARS.test(folder)) return "Folder must not contain control characters";
  for (const seg of folderSegments(folder)) {
    if (seg === "") return "Folder must not contain empty parts (“//”)";
    if (seg === "." || seg === "..") return "Folder must not contain “.” or “..”";
  }
  return undefined;
}

const EMPTY_SFTP: SftpFields = {
  host: "",
  port: "22",
  username: "",
  auth: "password",
  privateKey: "",
  passphrase: "",
  folder: "",
  hostKey: "",
  hostKeyType: "",
  hostKeyBits: 0,
  strongest: false,
  ordinaryKeys: [],
  ordinaryFetchStarted: false,
  hostKeyFor: "",
  confirmed: false,
  wholeFiles: false,
};

/** The SFTP fields that go with the pin: cleared together with it. */
const NO_HOST_KEY = {
  hostKey: "",
  hostKeyType: "",
  hostKeyBits: 0,
  strongest: false,
  ordinaryKeys: [],
  ordinaryFetchStarted: false,
  hostKeyFor: "",
  confirmed: false,
} as const;

const EMPTY_S3: S3Fields = {
  endpoint: "",
  region: "",
  bucket: "",
  prefix: "",
  accessKeyId: "",
  pathStyle: false,
  fixedPartSize: false,
  encodeNames: true,
};

export function emptyDraft(type: FormRemoteType): Draft {
  const base: Draft = {
    type,
    preset: CUSTOM,
    name: "",
    vars: {},
    s3: { ...EMPTY_S3 },
    webdav: { baseUrl: "", username: "", folder: "" },
    sftp: { ...EMPTY_SFTP },
    secret: "",
  };
  return selectPreset(base, defaultPreset(type));
}

/** Switches the remote type: a fresh draft of that type, keeping the name. */
export function selectType(draft: Draft, type: FormRemoteType): Draft {
  if (type === draft.type) return draft;
  return { ...emptyDraft(type), name: draft.name };
}

/** The service URL without the WebDAV folder: the filled template, or the raw Custom field ("" for SFTP). */
function resolvedBase(draft: Draft): string {
  if (draft.type === "sftp") return "";
  const t = templatesOf(draft.type, draft.preset);
  if (t !== undefined) return fill(t.url, draft.vars);
  return draft.type === "s3" ? draft.s3.endpoint : draft.webdav.baseUrl;
}

/**
 * Switches the preset. A preset sets the S3 flags it requires and keeps any placeholder values
 * it shares with the previous one; Custom starts from the URL the previous preset produced.
 * SFTP: a preset sets its port and the host built from the placeholders (updateSftp, so a host
 * key fetched for another host or port is dropped); Custom keeps host and port as they are.
 */
export function selectPreset(draft: Draft, preset: string): Draft {
  if (draft.type === "sftp") {
    if (preset === CUSTOM) return { ...draft, preset, vars: {} };
    const p = Object.hasOwn(SFTP_PRESETS, preset) ? SFTP_PRESETS[preset] : undefined;
    if (p === undefined) return draft;
    const vars: Record<string, string> = {};
    for (const name of placeholdersOf("sftp", preset)) vars[name] = draft.vars[name] ?? "";
    return updateSftp({ ...draft, preset, vars }, { port: String(p.port), host: sftpBuiltHost(preset, vars) });
  }
  if (preset === CUSTOM) {
    const base = resolvedBase(draft);
    if (draft.type === "s3") {
      const region = resolvedConfig(draft) as S3Fields;
      return { ...draft, preset, vars: {}, s3: { ...draft.s3, endpoint: base, region: region.region } };
    }
    return { ...draft, preset, vars: {}, webdav: { ...draft.webdav, baseUrl: base } };
  }
  const vars: Record<string, string> = {};
  for (const name of placeholdersOf(draft.type, preset)) vars[name] = draft.vars[name] ?? "";
  if (draft.type === "s3") {
    const p = Object.hasOwn(S3_PRESETS, preset) ? S3_PRESETS[preset] : undefined;
    if (p === undefined) return draft;
    return { ...draft, preset, vars, s3: { ...draft.s3, pathStyle: p.pathStyle, fixedPartSize: p.fixedPartSize } };
  }
  return Object.hasOwn(WEBDAV_PRESETS, preset) ? { ...draft, preset, vars } : draft;
}

/**
 * Sets one placeholder value. For Hetzner the Storage Box user is also the WebDAV user name,
 * so that field follows it until the user types something else there; the same for the SFTP
 * Storage Box (hetzner_box). An SFTP preset's host is built again (updateSftp).
 */
export function setVar(draft: Draft, name: string, value: string): Draft {
  const next: Draft = { ...draft, vars: { ...draft.vars, [name]: value } };
  if (draft.type === "sftp") {
    if (templatesOf("sftp", draft.preset) === undefined) return next;
    const follows =
      draft.preset === "hetzner_box" &&
      name === "user" &&
      (draft.sftp.username === "" || draft.sftp.username === (draft.vars["user"] ?? ""));
    const host = sftpBuiltHost(draft.preset, next.vars);
    return updateSftp(next, follows ? { host, username: value } : { host });
  }
  const follows =
    draft.type === "webdav" &&
    draft.preset === "hetzner" &&
    name === "user" &&
    (draft.webdav.username === "" || draft.webdav.username === (draft.vars["user"] ?? ""));
  return follows ? { ...next, webdav: { ...next.webdav, username: value } } : next;
}

/** The non-secret config the draft describes, with preset templates filled in (SFTP: its fields as they are). */
export function resolvedConfig(draft: Draft): S3Fields | WebdavFields | SftpFields {
  if (draft.type === "sftp") return { ...draft.sftp };
  const t = templatesOf(draft.type, draft.preset);
  if (draft.type === "s3") {
    if (t === undefined) return { ...draft.s3 };
    return { ...draft.s3, endpoint: fill(t.url, draft.vars), region: fill(t.region ?? "", draft.vars) };
  }
  return { ...draft.webdav, baseUrl: withFolder(resolvedBase(draft), draft.webdav.folder) };
}

/**
 * Shown under a WebDAV remote's fields: the largest file it can receive as a destination (as a
 * source it has no such limit). WebDAV has no standard way
 * to upload a file in pieces, and Cloudflare limits each request a run sends to 100 MiB.
 */
export const WEBDAV_SIZE_NOTE = `Largest file it can receive: ${MAX_REQUEST_PART_MIB} MiB. WebDAV takes each file in one request, and Cloudflare, which runs this app, limits a request to 100 MiB, so a larger file is not copied. For large files use an S3-type, Dropbox, Google Drive, OneDrive, pCloud or SFTP destination.`;

/** pCloud's two WebDAV servers (US and EU); pCloud is not a preset (docs/providers.md#pcloud). */
const PCLOUD_WEBDAV_HOSTS: ReadonlySet<string> = new Set(["webdav.pcloud.com", "ewebdav.pcloud.com"]);

export const PCLOUD_WEBDAV_NOTE =
  "pCloud over WebDAV signs in with your account password. With two-factor authentication on, pCloud emails you to approve each login from a new place, within 3 minutes, often several times per login: it is not suitable for scheduled backups. Use the pCloud storage type instead.";

/**
 * The warning shown under the URL of a WebDAV remote that points at pCloud (an older remote made
 * from the removed presets, or a URL typed by hand), or null. Only a warning: the remote is a
 * generic WebDAV server like any other, and nothing about it is changed.
 */
export function pcloudWebdavNote(baseUrl: string): string | null {
  let host: string;
  try {
    host = new URL(baseUrl.trim()).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
  return PCLOUD_WEBDAV_HOSTS.has(host) ? PCLOUD_WEBDAV_NOTE : null;
}

/** One line on what the remote's settings mean, shown under the fields. */
export function detailLine(draft: Draft): string {
  if (draft.type === "sftp") return "SFTP over SSH · files are written to a temporary name, then renamed into place";
  if (draft.type === "webdav") {
    const scheme = resolvedBase(draft).trim().toLowerCase().startsWith("http://") ? "HTTP" : "HTTPS";
    return `WebDAV over ${scheme} · files are written to a temporary name, then moved into place`;
  }
  const c = resolvedConfig(draft) as S3Fields;
  const style = c.pathStyle ? "Path-style URLs" : "Virtual-host URLs";
  if (!c.fixedPartSize) return style;
  return `${style} · large files are uploaded in equal-size parts${draft.preset === "r2" ? " (R2 requires this)" : ""}`;
}

/* ------------------------------------------------------------------ SFTP */

/** The port as a number when it is a whole number from 1 to 65535, else null. */
function sftpPort(port: string): number | null {
  const t = port.trim();
  if (!/^\d{1,5}$/.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= 65_535 ? n : null;
}

/**
 * The host an SFTP preset builds: its pattern filled from `vars` when every placeholder value is
 * a valid host part, else "" (a half-typed host is never fetched or saved).
 */
function sftpBuiltHost(preset: string, vars: Record<string, string>): string {
  const t = templatesOf("sftp", preset);
  if (t === undefined) return "";
  for (const name of placeholdersOf("sftp", preset)) {
    if (!HOST_VALUE.test((vars[name] ?? "").trim())) return "";
  }
  return fill(t.url, vars);
}

/** The host an SFTP preset builds, unfilled placeholders shown as `<name>`; "" for Generic (Custom). */
export function sftpHostPreview(draft: Draft): string {
  if (draft.type !== "sftp") return "";
  const t = templatesOf("sftp", draft.preset);
  return t === undefined ? "" : fill(t.url, draft.vars);
}

/** "<host>:<port>" as the server stores them: host trimmed and lower-cased, port as a number. */
export function sftpAddress(host: string, port: string): string {
  const n = sftpPort(port);
  return `${host.trim().toLowerCase()}:${n === null ? port.trim() : String(n)}`;
}

function sftpHostError(host: string): string | undefined {
  const h = host.trim();
  if (h === "") return "Enter the server's host name or IP address";
  if (/[\s/@]/.test(h) || CONTROL_CHARS.test(h)) return "Enter only the host name or IP address: no sftp://, user name or folder";
  return undefined;
}

function sftpPortError(port: string): string | undefined {
  const n = sftpPort(port);
  if (n === null) return "Port must be a whole number from 1 to 65535";
  if (n === 25) return "Port 25 cannot be used: a Worker cannot connect to it";
  return undefined;
}

/** True when host and port look valid, so the host key can be fetched (the server checks again). */
export function sftpAddressReady(draft: Draft): boolean {
  return sftpHostError(draft.sftp.host) === undefined && sftpPortError(draft.sftp.port) === undefined;
}

/**
 * Changes SFTP fields. A host or port that no longer matches the address the host key was
 * fetched for clears the key and its confirmation: a fingerprint vouches for one server only.
 * Any host or port change also clears `ordinaryFetchStarted` (it was for the old address).
 */
export function updateSftp(draft: Draft, patch: Partial<SftpFields>): Draft {
  const sftp = { ...draft.sftp, ...patch };
  const address = sftpAddress(sftp.host, sftp.port);
  if (sftp.hostKeyFor !== "" && address !== sftp.hostKeyFor) {
    return { ...draft, sftp: { ...sftp, ...NO_HOST_KEY } };
  }
  if (address !== sftpAddress(draft.sftp.host, draft.sftp.port)) return { ...draft, sftp: { ...sftp, ordinaryFetchStarted: false } };
  return { ...draft, sftp };
}

/**
 * Switches the login method. The other method's typed secret is dropped (a pasted key does not
 * linger behind "Password", nor a typed password behind "Private key"): it would never be sent.
 */
export function selectAuth(draft: Draft, auth: "password" | "key"): Draft {
  if (auth === draft.sftp.auth) return draft;
  const sftp = auth === "password" ? { ...draft.sftp, auth, privateKey: "", passphrase: "" } : { ...draft.sftp, auth };
  return { ...draft, secret: auth === "key" ? "" : draft.secret, sftp };
}

/** What a host-key fetch answered (SftpHostKey without its notice). */
export interface FetchedKey {
  sha256: string;
  type: string;
  bits?: number;
}

/**
 * A freshly fetched host key for the draft's current host and port; it must be confirmed again.
 * `strongest`: it came from "Use the server's strongest key" (any other fetch clears the mark).
 * An ordinary fetch adds the fingerprint to `ordinaryKeys` (Ruling 9); a strongest one leaves the list as it is.
 */
export function withHostKey(draft: Draft, key: FetchedKey, opts: { strongest?: boolean } = {}): Draft {
  const s = draft.sftp;
  return {
    ...draft,
    sftp: {
      ...s,
      hostKey: key.sha256,
      hostKeyType: key.type,
      hostKeyBits: key.bits ?? 0,
      strongest: opts.strongest === true,
      ordinaryKeys: opts.strongest === true || s.ordinaryKeys.includes(key.sha256) ? s.ordinaryKeys : [...s.ordinaryKeys, key.sha256],
      hostKeyFor: sftpAddress(s.host, s.port),
      confirmed: false,
    },
  };
}

/**
 * The answer of a host-key fetch started for `address`: applied only while the draft still
 * points there. A late answer for a host or port the user has since changed is dropped.
 */
export function applyFetchedHostKey(draft: Draft, key: FetchedKey, address: string, opts: { strongest?: boolean } = {}): Draft {
  return sftpAddress(draft.sftp.host, draft.sftp.port) === address ? withHostKey(draft, key, opts) : draft;
}

/**
 * An ordinary "Fetch host key" was started for `address` (Ruling 10): recorded before its answer,
 * so a fetch that fails still counts. Applied only while the draft still points there. A key from
 * "Use the server's strongest key" on screen loses its tick (owner 2026-12-16): one given under
 * the neutral text must not carry over to the danger warning the flag can turn it into.
 */
export function withOrdinaryFetchStarted(draft: Draft, address: string): Draft {
  const s = draft.sftp;
  if (s.ordinaryFetchStarted || sftpAddress(s.host, s.port) !== address) return draft;
  return { ...draft, sftp: { ...s, ordinaryFetchStarted: true, confirmed: s.strongest ? false : s.confirmed } };
}

/**
 * "Keep the saved key": back to the saved pin (savedHostKey) with its type (savedHostKeyType, from
 * the same source; "" for a pin saved without one), confirmed as when it was saved, after a fetch
 * showed a different key. Clears the size and the "strongest" mark; `ordinaryKeys` stays (Ruling 9).
 */
export function keepSavedHostKey(draft: Draft, saved: string, savedType: string): Draft {
  const s = draft.sftp;
  return {
    ...draft,
    sftp: {
      ...s,
      hostKey: saved,
      hostKeyType: isSftpHostKeyType(savedType) ? savedType : "",
      hostKeyBits: 0,
      strongest: false,
      hostKeyFor: sftpAddress(s.host, s.port),
      confirmed: true,
    },
  };
}

const portText = (v: unknown): string => (typeof v === "number" ? String(v) : typeof v === "string" && v !== "" ? v : "22");

/**
 * The pin saved with `existing`, when the draft still points at the same host and port (a key
 * fetched from another server is never compared with it); null otherwise.
 */
export function savedHostKey(existing: PublicRemote | undefined, draft: Draft): string | null {
  if (existing === undefined || existing.type !== "sftp" || existing.config === null) return null;
  const c = existing.config;
  const pin = str(c["hostKeySha256"]);
  if (pin === "") return null;
  return sftpAddress(str(c["host"]), portText(c["port"])) === sftpAddress(draft.sftp.host, draft.sftp.port) ? pin : null;
}

/**
 * The type saved with `existing`'s pin, under the same conditions as savedHostKey (null when that
 * is null); "" for a pin saved without a type, or with a value that is not one of the five
 * host-key types.
 */
export function savedHostKeyType(existing: PublicRemote | undefined, draft: Draft): string | null {
  if (existing === undefined || existing.config === null || savedHostKey(existing, draft) === null) return null;
  const type = existing.config["hostKeyType"];
  return isSftpHostKeyType(type) ? type : "";
}

/** `saved`: the remote's pin for this host and port (savedHostKey), or null. */
export function hostKeyState(draft: Draft, saved: string | null): HostKeyState {
  const s = draft.sftp;
  if (s.hostKey === "" || s.hostKeyFor !== sftpAddress(s.host, s.port)) return "none";
  if (saved !== null && s.hostKey === saved) return s.confirmed ? "confirmed" : "matches-saved";
  if (s.confirmed) return "confirmed";
  return saved === null ? "fetched" : "differs-from-saved";
}

/** What the host-key panel shows; pure, so its conditions are tested in Node. */
export interface HostKeyView {
  state: HostKeyState;
  /** A fingerprint is on screen. */
  shown: boolean;
  /** It is the remote's saved pin (as loaded, or fetched again unchanged): nothing to compare. */
  isSaved: boolean;
  /** It is NOT the saved pin of this host and port, and not `otherKey`: the danger warning. */
  differs: boolean;
  /**
   * "Use the server's strongest key" brought a key that is not the saved pin and not of the
   * saved pin's type (or the pin has no type), and no ordinary fetch ran for this address: a
   * neutral compare-and-confirm text, not the warning. A key of the saved type with another
   * fingerprint is always `differs`.
   */
  otherKey: boolean;
  /**
   * `differs` because "Use the server's strongest key" answered a key that no ordinary fetch for
   * this address returned, while an ordinary fetch here did return a key (Ruling 10): the warning
   * adds STRONGEST_CHANGED_TEXT. Never true together with `strongestNoAnswer`.
   */
  strongestChanged: boolean;
  /**
   * `differs` because "Use the server's strongest key" answered a key that is not the pin, while
   * every ordinary fetch here got no answer (`ordinaryFetchStarted`, `ordinaryKeys` empty; Ruling
   * 10) and none is running now: the warning adds strongestNoAnswerText instead. Never true
   * together with `strongestChanged`.
   */
  strongestNoAnswer: boolean;
  /** "Keep the saved key" is offered: `differs` or `otherKey`, and the pin is this remote's own (never a settings file's). */
  offerKeep: boolean;
  /** An RSA key of a known size under 2048 bits: the form warns (never refuses). */
  weakRsa: boolean;
  /** The comparison commands and the "I compared…" checkbox are shown. */
  askConfirm: boolean;
  /** The API's notice, only beside the fingerprint it came with. */
  notice: string | null;
  fetchLabel: "Fetch host key" | "Fetch again";
}

/** RSA host keys under this many bits get the form's warning (Ruling 8: reported, not enforced). */
export const WEAK_RSA_BITS = 2048;

/** The second fetch button, shown only beside a saved pin (Ruling 6), and its hint. */
export const STRONGEST_KEY_LABEL = "Use the server's strongest key";
export const STRONGEST_KEY_HINT =
  "A server can hold one key of each type. This asks for an ECDSA P-521 or P-384 key first, then RSA, and shows the answer for you to compare.";

/**
 * Ruling 10: the warning's extra sentence when the strongest fetch answered another key than an
 * ordinary fetch did for this address. The two fetches differ on the wire, so someone on the path
 * can answer only one of them.
 */
export const STRONGEST_CHANGED_TEXT =
  "The server answered with a different key than it did a moment ago. Compare this fingerprint with the server's own before you save.";

/**
 * Ruling 10: the warning's extra sentence when the strongest fetch answered a key that is not the
 * pin after an ordinary fetch for this address got no answer (owner-approved 2026-12-16). Someone
 * on the path can drop the ordinary fetch and answer only the strongest one.
 */
export const STRONGEST_NO_ANSWER_TEXT =
  "The ordinary check a moment ago got no answer from the server, and this key is not the saved one. Compare this fingerprint with the server's own before you save.";

/** The same, when the pin compared with came from a settings file (owner-approved 2026-12-16). */
export const STRONGEST_NO_ANSWER_FILE_TEXT =
  "The ordinary check a moment ago got no answer from the server, and this key is not the one named in the settings file. Compare this fingerprint with the server's own before you save.";

/** The sentence of `strongestNoAnswer`: `fromFile` as in hostKeyView. */
export function strongestNoAnswerText(fromFile: boolean): string {
  return fromFile ? STRONGEST_NO_ANSWER_FILE_TEXT : STRONGEST_NO_ANSWER_TEXT;
}

/** The neutral text of `otherKey` (Ruling 6): never says the key is the server's. */
export function otherKeyText(type: string, fromFile: boolean): string {
  const pin = fromFile ? "the key named in the settings file" : "the key saved with this remote";
  const rest = "Confirming replaces the saved key, and the password or key you type is sent to whoever holds this one. Confirm only after you compared it with the server's own key.";
  // The type is named only when it is one of the five (Minor 2).
  return isSftpHostKeyType(type) ? `The answer shows an ${type} key, which is not ${pin}. ${rest}` : `This key is not ${pin}. ${rest}`;
}

/** The warning of `weakRsa` (Ruling 8). */
export function weakRsaText(bits: number): string {
  return `This RSA host key has only ${bits} bits; keys under ${WEAK_RSA_BITS} bits are weak. Ask the server's administrator for a larger key, or use it at your own risk.`;
}

/** The type line of a shown key: "ssh-rsa (3072 bits)" when the size is known; "Saved host key" for a pin without a type. */
export function hostKeyTypeLine(sftp: Pick<SftpFields, "hostKeyType" | "hostKeyBits">): string {
  if (sftp.hostKeyType === "") return "Saved host key";
  return sftp.hostKeyBits > 0 ? `${sftp.hostKeyType} (${sftp.hostKeyBits} bits)` : sftp.hostKeyType;
}

/**
 * The server's public key file `ssh-keygen -lf` reads for a key of `type` (an OpenSSH server's
 * default names); null for an unknown or missing type (the hint then names the pattern).
 */
export function hostKeyFileOf(type: string): string | null {
  if (!isSftpHostKeyType(type)) return null;
  if (type === "ssh-ed25519") return "/etc/ssh/ssh_host_ed25519_key.pub";
  if (type === "ssh-rsa") return "/etc/ssh/ssh_host_rsa_key.pub";
  return "/etc/ssh/ssh_host_ecdsa_key.pub";
}

/** The private-key hint (Q3): the key types to prefer, and the ones that work too. */
export const SFTP_KEY_HINT =
  "Paste the whole key file, BEGIN and END lines included. ECDSA P-384 or P-521 and RSA 4096 are the ones to prefer; ed25519, ECDSA P-256 and RSA 2048+ work too.";

/** Ruling 10: an ordinary fetch ran for this address: it returned a key, or it was started (answered or failed). */
function ordinaryFetchRan(s: SftpFields): boolean {
  return s.ordinaryKeys.length > 0 || s.ordinaryFetchStarted;
}

/**
 * Ruling 6: the shown key differs from the pin `saved`, came from "Use the server's strongest
 * key", and is not of the pin's type (`savedType` one of the five and equal to the fetched type).
 * Ruling 9: never a key an ordinary fetch returned for this address (`ordinaryKeys`): that one
 * was already the danger case. Ruling 10: false as soon as any ordinary fetch ran for this
 * address (ordinaryFetchRan: the list holds a key, or one was started, even if it failed): the
 * strongest fetch then answered either another key than that fetch (STRONGEST_CHANGED_TEXT, or
 * strongestNoAnswerText when no ordinary fetch answered) or the same one (Ruling 9). Both only
 * grow until the address changes, so a key once shown with the warning keeps it.
 */
function isOtherKey(draft: Draft, saved: string | null, savedType: string | null | undefined): boolean {
  const s = draft.sftp;
  if (saved === null || s.hostKey === "" || s.hostKey === saved || !s.strongest) return false;
  if (ordinaryFetchRan(s)) return false;
  if (s.hostKeyFor !== sftpAddress(s.host, s.port)) return false;
  return !(isSftpHostKeyType(savedType) && savedType === s.hostKeyType);
}

/**
 * `fetched`: the last fetch's fingerprint and the API's notice for it, or null. `fromFile`: `saved`
 * is the pin a settings file named (importedHostKey), not one this deployment saved, so a key that
 * matches it must still be compared and confirmed (anyone can write a settings file).
 * `savedType`: the type saved with `saved` (savedHostKeyType / importedHostKeyType). `fetching`: a
 * fetch is running; the ordinary one sets `ordinaryFetchStarted` before its answer, so
 * `strongestNoAnswer` waits until it is over.
 */
export function hostKeyView(
  draft: Draft,
  saved: string | null,
  fetched: { sha256: string; notice: string } | null,
  opts: { fromFile?: boolean; savedType?: string | null; fetching?: boolean } = {},
): HostKeyView {
  const state = hostKeyState(draft, saved);
  const shown = state !== "none";
  const s = draft.sftp;
  const isSaved = shown && saved !== null && s.hostKey === saved;
  const otherKey = shown && isOtherKey(draft, saved, opts.savedType);
  const differs = shown && saved !== null && s.hostKey !== saved && !otherKey;
  const askConfirm = shown && (!isSaved || opts.fromFile === true);
  return {
    state,
    shown,
    isSaved,
    differs,
    otherKey,
    strongestChanged: differs && s.strongest && s.ordinaryKeys.length > 0 && !s.ordinaryKeys.includes(s.hostKey),
    strongestNoAnswer: differs && s.strongest && s.ordinaryKeys.length === 0 && s.ordinaryFetchStarted && opts.fetching !== true,
    offerKeep: (differs || otherKey) && opts.fromFile !== true,
    weakRsa: shown && s.hostKeyType === "ssh-rsa" && s.hostKeyBits > 0 && s.hostKeyBits < WEAK_RSA_BITS,
    askConfirm,
    notice: askConfirm && fetched !== null && fetched.sha256 === draft.sftp.hostKey ? fetched.notice : null,
    fetchLabel: shown ? "Fetch again" : "Fetch host key",
  };
}

/**
 * Why an edit of a readable SFTP remote needs its secret again: "server" (host, port or pinned
 * host key: the API's rule), "user" (the form's own rule; the API keeps a secret for a new user
 * name on the same server), or null.
 */
export function sftpSecretAgain(existing: PublicRemote | undefined, draft: Draft): "server" | "user" | null {
  if (existing === undefined || existing.type !== "sftp" || existing.config === null || draft.type !== "sftp") return null;
  const c = existing.config;
  const s = draft.sftp;
  if (sftpAddress(str(c["host"]), portText(c["port"])) !== sftpAddress(s.host, s.port) || str(c["hostKeySha256"]) !== s.hostKey) {
    return "server";
  }
  return str(c["username"]) !== s.username.trim() ? "user" : null;
}

/** The draft without any typed secret (after a save or a cancel: secrets are never shown again). */
export function withoutSecrets(draft: Draft): Draft {
  return { ...draft, secret: "", sftp: { ...draft.sftp, privateKey: "", passphrase: "" } };
}

/** The list line of a stored SFTP remote: "SFTP · user@host", plus ":port" when it is not 22. */
export function sftpLocation(config: Record<string, unknown>): string {
  const host = str(config["host"]);
  const port = portText(config["port"]);
  if (port === "22") return `SFTP · ${str(config["username"])}@${host}`;
  return `SFTP · ${str(config["username"])}@${host.includes(":") ? `[${host}]` : host}:${port}`;
}

/** The secret error when the host, port or host key changed (the API's rule). */
export const SECRET_AGAIN = "Enter it again: the server or its key changed";
/** The secret error when only the user changed (the form's own, stricter rule). */
export const SECRET_AGAIN_USER = "Enter it again: the user changed";

function validateSftp(draft: Draft, opts: ValidateOptions, errors: FieldErrors): void {
  const s = draft.sftp;
  const host = sftpHostError(s.host);
  if (host !== undefined) errors["host"] = host;
  const port = sftpPortError(s.port);
  if (port !== undefined) errors["port"] = port;
  if (s.username.trim() === "") errors["username"] = "Enter the user name";
  else if (CONTROL_CHARS.test(s.username)) errors["username"] = "User must not contain control characters";

  const missing = s.auth === "password" ? draft.secret === "" : s.privateKey.trim() === "";
  if (opts.needSecret && missing) {
    if (opts.moved === "user") errors["secret"] = SECRET_AGAIN_USER;
    else if (opts.moved === true || opts.moved === "server") errors["secret"] = SECRET_AGAIN;
    else errors["secret"] = s.auth === "password" ? "Enter the password" : "Paste the private key";
  } else if (s.auth === "key" && s.privateKey.trim() === "" && s.passphrase !== "") {
    // The API takes a passphrase only together with its key; a kept key keeps its passphrase.
    errors["passphrase"] = "A passphrase is saved only with its key: paste the private key too, or clear the passphrase";
  }

  const folder = folderError(s.folder);
  if (folder !== undefined) errors["folder"] = folder;

  const state = hostKeyState(draft, opts.savedHostKey ?? null);
  const fromFile = opts.savedFromFile === true;
  if (state === "none") errors["hostKey"] = "Fetch the server's host key, compare it and confirm it";
  // A pin from a settings file is not one the user confirmed here: a key that matches it is confirmed too.
  else if (state === "fetched" || (fromFile && state === "matches-saved")) errors["hostKey"] = HOST_KEY_CONFIRM;
  // Ruling 6: a key of another type from "Use the server's strongest key" is compared and confirmed like a new one (not after an ordinary fetch here: Ruling 10).
  else if (state === "differs-from-saved" && isOtherKey(draft, opts.savedHostKey ?? null, opts.savedHostKeyType)) errors["hostKey"] = HOST_KEY_CONFIRM;
  else if (state === "differs-from-saved") errors["hostKey"] = fromFile ? HOST_KEY_DIFFERS_FILE : HOST_KEY_DIFFERS;
}

/** The save error while a fetched key is not confirmed. */
export const HOST_KEY_CONFIRM = "Compare the fingerprint with the server's own, then tick the box to confirm it";

/** The save error while a fetched key that is not the saved pin is unconfirmed. */
export const HOST_KEY_DIFFERS =
  "This is not the key saved with this remote: keep the saved key, or confirm the new one only if you changed the server's key yourself";

/** The same, when the pin compared with came from a settings file (importedHostKey). */
export const HOST_KEY_DIFFERS_FILE =
  "This is not the key named in the settings file: confirm it only if you know the server's key changed since the export";

export interface ValidateOptions {
  /** A new secret must be typed (secretMode().required). */
  needSecret: boolean;
  /**
   * SFTP, for the secret's message: why it must be typed again (sftpSecretAgain). `true` reads as
   * "server" (secretMode().moved).
   */
  moved?: boolean | "server" | "user";
  /** SFTP: the saved remote's pin for this host and port (savedHostKey). */
  savedHostKey?: string | null;
  /** SFTP: `savedHostKey` is a settings file's pin (importedHostKey): a matching key is not confirmed by itself. */
  savedFromFile?: boolean;
  /** SFTP: the type saved with `savedHostKey` (savedHostKeyType / importedHostKeyType). */
  savedHostKeyType?: string | null;
  /** The saved remote being edited (undefined when adding): "Encode special names" changed on it needs `encodingConfirmed`. */
  existing?: PublicRemote | undefined;
  /** The confirmation box (ENCODING_CONFIRM_LABEL) is ticked. */
  encodingConfirmed?: boolean;
}

/** Client-side checks; the server validates again and its 400s map back with fieldOfError. */
export function validateDraft(draft: Draft, opts: ValidateOptions): FieldErrors {
  const errors: FieldErrors = {};
  if (draft.name.trim() === "") errors["name"] = "Enter a name for this remote";

  const t = templatesOf(draft.type, draft.preset);
  if (t !== undefined) {
    for (const name of placeholdersOf(draft.type, draft.preset)) {
      const value = (draft.vars[name] ?? "").trim();
      const { label } = varLabel(draft.preset, name);
      if (value === "") errors[`var:${name}`] = `Enter the ${label}`;
      else if (inPath(t.url, name)) {
        if (/[/\\]/.test(value) || CONTROL_CHARS.test(value) || value === "." || value === "..") {
          errors[`var:${name}`] = `${label} must not contain “/”, “\\” or control characters`;
        }
      } else if (!HOST_VALUE.test(value)) {
        errors[`var:${name}`] = `${label} may only contain letters, digits, “-” and “.”`;
      }
    }
  }

  if (draft.type === "sftp") {
    validateSftp(draft, opts, errors);
    // A preset hides the Host input: a host problem is shown on the first placeholder input,
    // unless that field already has its own message.
    const hostField = shownField(draft, "host");
    if (hostField !== "host" && errors["host"] !== undefined) {
      errors[hostField] ??= errors["host"];
      delete errors["host"];
    }
    return errors;
  }

  const labels = credentialLabels(draft.type, draft.preset);
  if (draft.type === "s3") {
    if (t === undefined) {
      if (draft.s3.endpoint.trim() === "") errors["endpoint"] = "Enter the endpoint URL";
      if (draft.s3.region.trim() === "") errors["region"] = "Enter the region";
    }
    if (draft.s3.bucket.trim() === "") errors["bucket"] = "Enter the bucket name";
    if (draft.s3.accessKeyId.trim() === "") errors["accessKeyId"] = `Enter the ${inSentence(labels.user)}`;
  } else {
    if (t === undefined && draft.webdav.baseUrl.trim() === "") errors["baseUrl"] = "Enter the WebDAV URL";
    const folder = folderError(draft.webdav.folder);
    if (folder !== undefined) errors["folder"] = folder;
    if (draft.webdav.username.trim() === "") errors["username"] = `Enter the ${inSentence(labels.user)}`;
    else if (draft.webdav.username.includes(":")) errors["username"] = `${labels.user} must not contain ":"`;
  }
  if (opts.needSecret && draft.secret === "") errors["secret"] = `Enter the ${inSentence(labels.secret)}`;
  if (draft.type === "s3" && encodingChange(opts.existing, draft.s3.encodeNames) !== null && opts.encodingConfirmed !== true) {
    errors["encodeNames"] = ENCODING_CONFIRM_ERROR;
  }
  return errors;
}

/**
 * The POST/PUT body. With `keepSecret` the secret is sent as null: the server keeps the stored one.
 *
 * S3: `encodeNames` is sent for a new remote (no `existing`), and for a saved one only when it
 * changed (encodingChange); left out, the server keeps the stored value.
 *
 * SFTP: only the chosen login method's secret is ever sent. The password is left out (kept) when
 * `keepSecret` and none was typed. A private key is sent only when one was typed, and then always
 * with its passphrase ("" for a key without one): the API refuses a passphrase without a key, and
 * keeps the stored key and passphrase together when neither is sent. `wholeFiles` is always sent
 * as a boolean, on a create and on every edit: the API switches the option off on a PUT without it.
 * `hostKeyType` is sent with the pin whenever the draft's type is one of the five host-key types
 * (Ruling 4): a PUT without it stores none.
 */
export function toRequest(draft: Draft, opts: { keepSecret: boolean; existing?: PublicRemote | undefined }): RemoteInput {
  const name = draft.name.trim();
  if (draft.type === "sftp") {
    const s = draft.sftp;
    const config: SftpConfig = {
      host: s.host.trim(),
      port: sftpPort(s.port) ?? Number(s.port.trim()),
      username: s.username.trim(),
      auth: s.auth,
      root: s.folder.trim(),
      hostKeySha256: s.hostKey,
      wholeFiles: s.wholeFiles,
    };
    if (isSftpHostKeyType(s.hostKeyType)) config.hostKeyType = s.hostKeyType;
    if (s.auth === "password") {
      if (!(opts.keepSecret && draft.secret === "")) config.password = draft.secret;
    } else if (s.privateKey.trim() !== "") {
      config.privateKey = s.privateKey;
      config.passphrase = s.passphrase;
    }
    return { name, type: "sftp", config };
  }
  const secret = opts.keepSecret ? null : draft.secret;
  const resolved = resolvedConfig(draft);
  if (draft.type === "s3") {
    const c = resolved as S3Fields;
    const config: S3Config = {
      endpoint: c.endpoint.trim(),
      region: c.region.trim(),
      bucket: c.bucket.trim(),
      prefix: c.prefix.trim(),
      accessKeyId: c.accessKeyId.trim(),
      secretAccessKey: secret,
      pathStyle: c.pathStyle,
      fixedPartSize: c.fixedPartSize,
    };
    if (opts.existing === undefined || encodingChange(opts.existing, c.encodeNames) !== null) config.encodeNames = c.encodeNames;
    return { name, type: "s3", config };
  }
  const c = resolved as WebdavFields;
  return { name, type: "webdav", config: { baseUrl: c.baseUrl.trim(), username: c.username.trim(), password: secret } };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Matches `value` against a template: the decoded placeholder values and, with `folder`, the
 * decoded path after the template (WebDAV folder). Undefined when it does not match.
 */
function matchTemplate(
  template: string,
  value: string,
  opts: { folder: boolean },
): { vars: Record<string, string>; folder: string } | undefined {
  const names: string[] = [];
  let source = "";
  let last = 0;
  for (const m of template.matchAll(PLACEHOLDER)) {
    source += escapeRegExp(template.slice(last, m.index));
    const name = m[1]!;
    if (names.includes(name)) {
      source += `\\${names.indexOf(name) + 1}`;
    } else {
      names.push(name);
      source += inHost(template, name) ? "([A-Za-z0-9.-]+)" : "([^/?#]+)";
    }
    last = m.index + m[0].length;
  }
  source += escapeRegExp(template.slice(last));
  if (opts.folder) source += "((?:[^/?#]+/)*)";
  const match = new RegExp(`^${source}$`, "i").exec(value);
  if (match === null) return undefined;
  try {
    const vars: Record<string, string> = {};
    names.forEach((n, i) => {
      vars[n] = inPath(template, n) ? decodeURIComponent(match[i + 1]!) : match[i + 1]!;
    });
    const rest = opts.folder ? (match[names.length + 1] ?? "") : "";
    const folder = rest
      .split("/")
      .filter((s) => s !== "")
      .map((s) => decodeURIComponent(s))
      .join("/");
    return { vars, folder };
  } catch {
    return undefined; // a malformed %-escape: not something this form produced
  }
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * Which preset a stored config came from (its placeholder values and WebDAV folder), or CUSTOM.
 * A match must rebuild the stored URL exactly; anything else is Custom. SFTP: by the host only
 * (not the port: a Storage Box also answers on 22), which the preset must rebuild exactly.
 */
export function detectPreset(
  type: FormRemoteType,
  config: Record<string, unknown>,
): { preset: string; vars: Record<string, string>; folder: string } {
  for (const key of orderedKeys(type)) {
    const t = templatesOf(type, key)!;
    if (type === "sftp") {
      const host = str(config["host"]);
      const found = matchTemplate(t.url, host, { folder: false });
      if (found === undefined || sftpBuiltHost(key, found.vars) !== host) continue;
      return { preset: key, vars: found.vars, folder: "" };
    }
    const found = matchTemplate(t.url, str(type === "s3" ? config["endpoint"] : config["baseUrl"]), {
      folder: type === "webdav",
    });
    if (found === undefined) continue;
    // Only when the preset rebuilds the stored URL byte for byte: a hand-typed URL that merely
    // resembles one (other case, lowercase escapes, an encoded "/") opens as Custom, unchanged,
    // so saving it unedited never moves the remote or clears its index.
    const rebuilt = fill(t.url, found.vars);
    if (type === "s3") {
      if (rebuilt !== str(config["endpoint"]) || fill(t.region ?? "", found.vars) !== str(config["region"])) continue;
    } else if (withFolder(rebuilt, found.folder) !== str(config["baseUrl"])) {
      continue;
    }
    return { preset: key, vars: found.vars, folder: found.folder };
  }
  return { preset: CUSTOM, vars: {}, folder: "" };
}

/** True for the types this form edits (Google Drive and OneDrive are connected, see oauth-form.ts). */
export const isFormType = (t: string): t is FormRemoteType => t === "s3" || t === "webdav" || t === "sftp";

/* ------------------------------------------------------------------ Encode special names */

/**
 * How saving `encodeNames` changes a saved remote: "on", "off", or null when it does not (and for
 * a new remote, `existing` undefined). A stored config without the field, or one that cannot be
 * read (null), counts as off.
 */
export function encodingChange(existing: PublicRemote | undefined, encodeNames: boolean): "on" | "off" | null {
  if (existing === undefined) return null;
  const stored = existing.config !== null && existing.config["encodeNames"] === true;
  if (stored === encodeNames) return null;
  return encodeNames ? "on" : "off";
}

/** The option's label (shared/item-messages.ts), for the page. */
export { OPTION_LABEL };

/** The hint under the option, per storage type (WebDAV and SFTP have no option). */
export const ENCODING_HINTS: Readonly<Record<"s3" | "gdrive" | "onedrive", string>> = Object.freeze({
  s3: "Copies objects whose key has an empty folder name (a key that starts with /, or holds //) or ends in / and holds data. The empty name is shown as ‛.",
  gdrive: "Copies files and folders whose name holds / or is . or .. — Browse shows such a name as it is; in a job's folder paths a / in a name is written as ／.",
  onedrive:
    "Stores names OneDrive refuses (\" * : < > ? \\ |, a dot or space at the end, CON, ~$…) under a look-alike character and gives the original name back when you restore.",
});

/**
 * The second box, shown while the option differs from the saved remote's (encodingChange not
 * null): a short label per direction, with ENCODING_CONFIRM_TEXT of that direction as its hint.
 */
export const ENCODING_CONFIRM_LABEL: Readonly<Record<"on" | "off", string>> = Object.freeze({
  on: `I understand what turning “${OPTION_LABEL}” on does`,
  off: `I understand what turning “${OPTION_LABEL}” off does`,
});

/** What saving the change does, per direction (the confirmation box's hint). */
export const ENCODING_CONFIRM_TEXT: Readonly<Record<"on" | "off", string>> = Object.freeze({
  on: "Saving clears what the app remembers about every job that uses this remote (previous versions stay listed). On the next run each file is checked again; copies already there are recognised and not copied again, and names the app could not reach before are copied. Names that hold ‛ or a look-alike character such as ／ or ： get a new name and are copied once more — their old copies stay at the destination, and mirror deletions do not remove them, until you delete them. Saving is refused while a job that uses this remote is running.",
  off: "Saving clears what the app remembers about every job that uses this remote (previous versions stay listed). On the next run each file is checked again; copies already there are recognised and not copied again. Names that only this option let the app reach fail again, each with a message that says why — nothing is deleted. Names that hold ‛ or a look-alike character such as ／ or ： get their old name back and are copied once more — their old copies stay at the destination, and mirror deletions do not remove them, until you delete them. Saving is refused while a job that uses this remote is running.",
});

/** The save is refused while that box is not ticked (field key `encodeNames`). */
export const ENCODING_CONFIRM_ERROR = `Tick the box to confirm the change to “${OPTION_LABEL}”`;

/** The display names of the types this form edits (oauth-form.ts TYPE_NAMES has the connected ones). */
export const FORM_TYPE_NAMES: Record<FormRemoteType, string> = { s3: "S3-compatible", webdav: "WebDAV", sftp: "SFTP" };

/**
 * A remote named in a settings file (its config without secrets, or null when the export could
 * not read it) as a new draft: every non-secret field filled, every secret empty. For SFTP the
 * file's host-key pin and its type are NOT taken: the draft has no host key, and the page compares
 * a fetched key with the file's pin (importedHostKey, importedHostKeyType) while the user still
 * confirms it. null for a type this form does not edit (Google Drive and OneDrive:
 * oauth-form.ts oauthDraftFromImported).
 */
export function draftFromImported(type: string, name: string, config: Record<string, unknown> | null): Draft | null {
  if (!isFormType(type)) return null;
  const draft = draftFromRemote({ id: "", name, type, config, hasSecret: false });
  if (draft.type !== "sftp") return draft;
  return { ...draft, sftp: { ...draft.sftp, ...NO_HOST_KEY } };
}

/**
 * The host-key pin a settings file names for an SFTP remote, when the draft still points at the
 * file's host and port; null otherwise. Passed to hostKeyView and validateDraft as the "saved" key
 * with `fromFile` / `savedFromFile`, so a fetched key is said to match it or not, and is still
 * confirmed by the user.
 */
export function importedHostKey(config: Record<string, unknown> | null, draft: Draft): string | null {
  if (config === null || draft.type !== "sftp") return null;
  return savedHostKey({ id: "", name: "", type: "sftp", config, hasSecret: false }, draft);
}

/**
 * The type a settings file names with its pin, under the same conditions as importedHostKey;
 * "" when it names none, or a value that is not one of the five host-key types (a file's config
 * takes any scalar).
 */
export function importedHostKeyType(config: Record<string, unknown> | null, draft: Draft): string | null {
  if (config === null || draft.type !== "sftp") return null;
  return savedHostKeyType({ id: "", name: "", type: "sftp", config, hasSecret: false }, draft);
}

/**
 * A stored remote as a draft; never holds a secret. An unreadable one starts from scratch. Never
 * called for a Google Drive or OneDrive remote (the page does not open this form for one); such
 * a remote would start an empty S3 draft.
 */
export function draftFromRemote(remote: PublicRemote): Draft {
  const type = remote.type;
  if (!isFormType(type)) return { ...emptyDraft("s3"), name: remote.name };
  if (remote.config === null) {
    // Nothing to read: "Encode special names" counts as off, as for a config without the field.
    const empty = emptyDraft(type);
    return { ...empty, name: remote.name, s3: { ...empty.s3, encodeNames: false } };
  }
  const c = remote.config;
  if (type === "sftp") {
    const host = str(c["host"]);
    const port = portText(c["port"]);
    const hostKey = str(c["hostKeySha256"]);
    const savedType = c["hostKeyType"];
    const { preset, vars } = detectPreset("sftp", c);
    return {
      ...emptyDraft("sftp"),
      preset,
      vars,
      name: remote.name,
      sftp: {
        ...EMPTY_SFTP,
        host,
        port,
        username: str(c["username"]),
        auth: c["auth"] === "key" ? "key" : "password",
        folder: str(c["root"]),
        hostKey,
        // The type saved with the pin; "" for a pin saved without one.
        hostKeyType: hostKey !== "" && isSftpHostKeyType(savedType) ? savedType : "",
        hostKeyFor: hostKey === "" ? "" : sftpAddress(host, port),
        // The saved pin was compared and confirmed when the remote was saved.
        confirmed: hostKey !== "",
        // Stored only when true: absent is off.
        wholeFiles: c["wholeFiles"] === true,
      },
    };
  }
  const { preset, vars, folder } = detectPreset(type, c);
  const base = emptyDraft(type);
  return {
    ...base,
    preset,
    vars,
    name: remote.name,
    s3:
      type === "s3"
        ? {
            endpoint: str(c["endpoint"]),
            region: str(c["region"]),
            bucket: str(c["bucket"]),
            prefix: str(c["prefix"]),
            accessKeyId: str(c["accessKeyId"]),
            pathStyle: c["pathStyle"] === true,
            fixedPartSize: c["fixedPartSize"] === true,
            encodeNames: c["encodeNames"] === true,
          }
        : base.s3,
    webdav: type === "webdav" ? { baseUrl: str(c["baseUrl"]), username: str(c["username"]), folder } : base.webdav,
  };
}

function originOf(url: string): string {
  try {
    return new URL(url.trim()).origin;
  } catch {
    return url.trim().toLowerCase();
  }
}

/** The service URL of a config (S3 endpoint or WebDAV base URL; "" for SFTP, which has none). */
export function serviceUrlOf(type: FormRemoteType, config: S3Fields | WebdavFields | SftpFields | Record<string, unknown>): string {
  if (type === "sftp") return "";
  const c = config as Record<string, unknown>;
  return str(type === "s3" ? c["endpoint"] : c["baseUrl"]);
}

/**
 * True when the draft would send the stored secret to a different scheme/host/port than the one
 * it was entered for; the server refuses that unless the secret is entered again. For SFTP: a
 * different host, port or host key (the API's rule), or user (the form's own, stricter: a password
 * is typed again for another account too).
 */
export function hostChanged(original: PublicRemote, draft: Draft): boolean {
  if (original.config === null) return false;
  const type = original.type;
  // Not a form type (never edited here): nothing stored may be sent with this draft.
  if (!isFormType(type)) return true;
  if (original.type === "sftp" || draft.type === "sftp") {
    const c = original.config;
    const s = draft.sftp;
    return (
      original.type !== draft.type ||
      sftpAddress(str(c["host"]), portText(c["port"])) !== sftpAddress(s.host, s.port) ||
      str(c["username"]) !== s.username.trim() ||
      str(c["hostKeySha256"]) !== s.hostKey
    );
  }
  return originOf(serviceUrlOf(type, original.config)) !== originOf(serviceUrlOf(draft.type, resolvedConfig(draft)));
}

export interface SecretMode {
  /** A stored secret exists and can be kept (editing a readable remote). */
  saved: boolean;
  /** The service host changed, so the stored secret may not be sent there. */
  moved: boolean;
  /** Show the secret input (otherwise "Secret saved" with Replace). */
  visible: boolean;
  /** A new secret must be typed. */
  required: boolean;
  /** Send null: the server keeps the stored secret. */
  keep: boolean;
}

/** True when an SFTP edit switches the login method (its secret must then be typed). */
export function authChanged(existing: PublicRemote | undefined, draft: Draft): boolean {
  return existing?.type === "sftp" && existing.config !== null && draft.type === "sftp" && str(existing.config["auth"]) !== draft.sftp.auth;
}

/**
 * How the secret field behaves for adding, editing, replacing, a moved host and unreadable
 * credentials. SFTP: the secret is the login method's (password, or the private key with its
 * passphrase); switching the method also requires it.
 */
export function secretMode(existing: PublicRemote | undefined, draft: Draft, replaceRequested: boolean): SecretMode {
  const unreadable = existing !== undefined && (existing.config === null || !existing.hasSecret);
  const saved = existing !== undefined && !unreadable;
  const moved = saved && hostChanged(existing, draft);
  if (draft.type === "sftp") {
    const switched = saved && authChanged(existing, draft);
    const typed = draft.sftp.auth === "password" ? draft.secret : draft.sftp.privateKey.trim();
    return {
      saved,
      moved,
      visible: !saved || moved || switched || replaceRequested,
      required: !saved || moved || switched,
      keep: saved && !moved && !switched && typed === "",
    };
  }
  return {
    saved,
    moved,
    visible: !saved || moved || replaceRequested,
    required: !saved || moved,
    keep: saved && !moved && draft.secret === "",
  };
}

const SERVER_FIELDS: Record<string, string> = {
  endpoint: "endpoint",
  region: "region",
  bucket: "bucket",
  prefix: "prefix",
  accesskeyid: "accessKeyId",
  baseurl: "baseUrl",
  username: "username",
};

const SFTP_SERVER_FIELDS: Record<string, string> = {
  host: "host",
  port: "port",
  username: "username",
  auth: "auth",
  root: "folder",
  hostkeysha256: "hostKey",
  hostkeytype: "hostKey",
  password: "secret",
  privatekey: "secret",
  passphrase: "passphrase",
  wholefiles: "wholeFiles",
};

/**
 * The input an error about `field` is shown on: while an SFTP preset hides the Host input, a
 * `host` error goes to the first placeholder input (like validateDraft); other fields unchanged.
 */
export function shownField(draft: Draft, field: string): string {
  if (draft.type !== "sftp" || field !== "host") return field;
  const first = placeholdersOf("sftp", draft.preset)[0];
  return first === undefined ? field : `var:${first}`;
}

/** The form field a server error is about, so it can be shown next to that input. */
export function fieldOfError(err: ApiFailure, type: FormRemoteType): string | undefined {
  if (err.code === "invalid_name" || err.code === "name_taken") return "name";
  if (err.code !== "invalid_config") return undefined;
  const message = err.message.toLowerCase();
  if (type === "sftp") {
    // The field the message starts with ('auth must be "password" or …' is about auth), else
    // a secret it names ("the stored credentials cannot be read — enter privateKey again").
    const first = (message.split(/\s/)[0] ?? "").replace(/[^a-z0-9]/g, "");
    const field = SFTP_SERVER_FIELDS[first];
    if (field !== undefined) return field;
    return /\b(password|privatekey)\b/.test(message) ? "secret" : undefined;
  }
  const secretField = type === "s3" ? "secretaccesskey" : "password";
  if (new RegExp(`\\b${secretField}\\b`).test(message)) return "secret";
  const first = message.split(/\s/)[0] ?? "";
  return SERVER_FIELDS[first];
}

/**
 * What the remote list says when deleting a remote fails. A remote a job still uses cannot go
 * ("Remote is used by job Nightly"): say what to do about it.
 */
export function deleteFailureMessage(code: string, message: string): string {
  if (code === "in_use") return `${message.replace(/[.\s]+$/, "")}. Edit that job to use another remote, or delete the job, first.`;
  return message;
}

/** A save refused with 409 run_active: a job using the remote is running (it reads the remote while it works). */
export const SAVE_RUN_ACTIVE = "A job that uses this remote is running. Wait for the run to end, or cancel it, then save again.";

/** What the form says when saving a remote fails: SAVE_RUN_ACTIVE for run_active, else the server's message. */
export function saveFailureMessage(code: string, message: string): string {
  return code === "run_active" ? SAVE_RUN_ACTIVE : message;
}

/**
 * The SFTP option "This server takes whole files only" (plan 2026-12-04). The item messages that
 * name it (shared/item-messages.ts `partsRefused`) quote this label exactly.
 */
export const WHOLE_FILES_LABEL = "This server takes whole files only";

/** Its hint; the size is SFTP_WHOLE_MAX_GIB (shared/whole-file-limits.ts). */
export const WHOLE_FILES_HINT = `Turn this on for a server that refuses a file uploaded in parts (some hosted servers that keep files in object storage). Each file is then sent in one write: at most ${SFTP_WHOLE_MAX_GIB} GiB, and an interrupted file starts again from its beginning. The run's progress counts a file when it is complete, so a large file shows no progress while it is sent.`;

/** Server notes are lowercase sentence fragments; a note as a full sentence: capitalised, with one final stop. */
export function fullSentence(message: string): string {
  const trimmed = message.trim();
  const text = trimmed === "" ? trimmed : trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** The tone of the Remotes page's notice: alert-ok, alert-warn or alert-error. */
export type NoticeTone = "ok" | "warn" | "error";

/**
 * The notice after a save followed by a connection test: ok when it connected, warn when the
 * remote was saved but the test failed (the save itself did not fail). `after` is
 * IMPORT_CHOOSE_AGAIN (settings-file.ts) for a remote of a settings file, else "".
 */
export function savedTestNotice(name: string, result: TestState, after: string): { text: string; tone: NoticeTone } {
  if (result.state === "ok") {
    const note = result.note === undefined ? "" : ` ${fullSentence(result.note)}`;
    return { text: `Saved “${name}”. Connected.${note}${after === "" ? "" : ` ${after}`}`, tone: "ok" };
  }
  const detail = result.state === "failed" ? result.detail : "";
  return { text: `Saved “${name}”, but the connection test failed: ${detail}${after === "" ? "" : `. ${after}`}`, tone: "warn" };
}
