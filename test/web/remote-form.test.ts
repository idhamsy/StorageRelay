import { describe, expect, it } from "vitest";
import { ApiFailure, type FormRemoteType, type PublicRemote } from "../../web/src/api.js";
import {
  deleteFailureMessage,
  CUSTOM,
  CREDENTIAL_LABELS,
  PROPER_NAMES,
  credentialLabels,
  detectPreset,
  draftFromRemote,
  emptyDraft,
  fieldOfError,
  hostChanged,
  isFormType,
  placeholdersOf,
  presetHelp,
  presetOptions,
  resolvedConfig,
  secretMode,
  selectPreset,
  selectType,
  serviceUrlOf,
  setVar,
  detailLine,
  WEBDAV_SIZE_NOTE,
  toRequest,
  validateDraft,
  HOST_KEY_DIFFERS,
  SECRET_AGAIN,
  SECRET_AGAIN_USER,
  applyFetchedHostKey,
  hostKeyState,
  hostKeyView,
  keepSavedHostKey,
  savedHostKey,
  selectAuth,
  sftpAddress,
  sftpAddressReady,
  sftpHostPreview,
  sftpLocation,
  sftpSecretAgain,
  shownField,
  updateSftp,
  withHostKey,
  withOrdinaryFetchStarted,
  withoutSecrets,
  draftFromImported,
  importedHostKey,
  importedHostKeyType,
  savedHostKeyType,
  hostKeyFileOf,
  hostKeyTypeLine,
  otherKeyText,
  weakRsaText,
  SFTP_KEY_HINT,
  STRONGEST_CHANGED_TEXT,
  STRONGEST_NO_ANSWER_TEXT,
  STRONGEST_NO_ANSWER_FILE_TEXT,
  strongestNoAnswerText,
  STRONGEST_KEY_HINT,
  HOST_KEY_CONFIRM,
  HOST_KEY_DIFFERS_FILE,
  fullSentence,
  savedTestNotice,
  encodingChange,
  ENCODING_CONFIRM_ERROR,
  ENCODING_CONFIRM_LABEL,
  ENCODING_CONFIRM_TEXT,
  ENCODING_HINTS,
  OPTION_LABEL,
  PCLOUD_WEBDAV_NOTE,
  pcloudWebdavNote,
  SAVE_RUN_ACTIVE,
  saveFailureMessage,
  WHOLE_FILES_HINT,
  WHOLE_FILES_LABEL,
  type Draft,
  type SftpFields,
} from "../../web/src/remote-form.js";
import { IMPORT_CHOOSE_AGAIN } from "../../web/src/settings-file.js";
import { overSingleUpload, partsRefused } from "../../shared/item-messages.js";
import { SFTP_WHOLE_MAX_GIB } from "../../shared/whole-file-limits.js";

const SECRET = "form-test-secret";

describe("presets", () => {
  it("lists each type's presets from shared/presets.ts in the design's order, then Custom", () => {
    const s3 = presetOptions("s3").map((o) => o.key);
    expect(s3).toEqual(["r2", "aws", "b2", "wasabi", "digitalocean", "hetzner_s3", "idrive_e2", "ovh", "minio", CUSTOM]);
    const dav = presetOptions("webdav").map((o) => o.key);
    expect(dav).toEqual([
      "nextcloud",
      "owncloud",
      "hetzner",
      "koofr",
      "fastmail",
      "infinicloud",
      "yandex",
      CUSTOM,
    ]);
    expect(presetOptions("s3").find((o) => o.key === "r2")?.label).toBe("Cloudflare R2");
  });

  it("every new preset builds its URL from its fields and re-opens on itself", () => {
    const cases: [FormRemoteType, string, Record<string, string>, Record<string, unknown>][] = [
      ["s3", "digitalocean", { region: "fra1" }, { endpoint: "https://fra1.digitaloceanspaces.com", region: "us-east-1" }],
      ["s3", "hetzner_s3", { region: "fsn1" }, { endpoint: "https://fsn1.your-objectstorage.com", region: "fsn1" }],
      ["s3", "idrive_e2", { region: "us-west-1" }, { endpoint: "https://s3.us-west-1.idrivee2.com", region: "us-west-1" }],
      ["s3", "ovh", { region: "eu-west-par" }, { endpoint: "https://s3.eu-west-par.io.cloud.ovh.net", region: "eu-west-par" }],
      ["webdav", "fastmail", {}, { baseUrl: "https://myfiles.fastmail.com/" }],
      ["webdav", "owncloud", { host: "cloud.example.com" }, { baseUrl: "https://cloud.example.com/remote.php/webdav/" }],
      ["webdav", "infinicloud", { host: "sample" }, { baseUrl: "https://sample.teracloud.jp/dav/" }],
      ["webdav", "yandex", {}, { baseUrl: "https://webdav.yandex.ru/" }],
    ];
    for (const [type, key, vars, config] of cases) {
      let d = selectPreset(emptyDraft(type), key);
      for (const [n, v] of Object.entries(vars)) d = setVar(d, n, v);
      expect(resolvedConfig(d), key).toMatchObject(config);
      expect(detectPreset(type, config), key).toMatchObject({ preset: key, vars });
    }
  });

  it("an ownCloud address is never taken for Nextcloud, nor the reverse", () => {
    expect(detectPreset("webdav", { baseUrl: "https://c.example.com/remote.php/webdav/" }).preset).toBe("owncloud");
    expect(detectPreset("webdav", { baseUrl: "https://c.example.com/remote.php/dav/files/alice/" }).preset).toBe("nextcloud");
  });

  it("the new S3 presets set path-style as their provider documents it", () => {
    expect(selectPreset(emptyDraft("s3"), "idrive_e2").s3.pathStyle).toBe(true);
    for (const k of ["digitalocean", "hetzner_s3", "ovh"]) {
      expect(selectPreset(emptyDraft("s3"), k).s3, k).toMatchObject({ pathStyle: false, fixedPartSize: false });
    }
  });

  it("a new remote starts on Cloudflare R2, or Nextcloud for WebDAV", () => {
    expect(emptyDraft("s3").preset).toBe("r2");
    expect(emptyDraft("webdav").preset).toBe("nextcloud");
    expect(selectType(emptyDraft("s3"), "webdav").preset).toBe("nextcloud");
  });

  it("finds the placeholders a preset's templates need, once each", () => {
    expect(placeholdersOf("s3", "r2")).toEqual(["accountid"]);
    expect(placeholdersOf("s3", "aws")).toEqual(["region"]);
    expect(placeholdersOf("webdav", "nextcloud")).toEqual(["host", "user"]);
    expect(placeholdersOf("webdav", "koofr")).toEqual([]);
    expect(placeholdersOf("s3", CUSTOM)).toEqual([]);
  });

  it("selecting a preset fills endpoint, region and flags from it", () => {
    let d = selectPreset(emptyDraft("s3"), "r2");
    d = { ...d, vars: { accountid: "abc123" } };
    expect(resolvedConfig(d)).toMatchObject({
      endpoint: "https://abc123.r2.cloudflarestorage.com",
      region: "auto",
      pathStyle: true,
      fixedPartSize: true,
    });
    const aws = { ...selectPreset(d, "aws"), vars: { region: "eu-west-1" } };
    expect(resolvedConfig(aws)).toMatchObject({
      endpoint: "https://s3.eu-west-1.amazonaws.com",
      region: "eu-west-1",
      pathStyle: false,
      fixedPartSize: false,
    });
  });

  it("selecting a WebDAV preset fills the base URL", () => {
    const d = selectPreset(selectType(emptyDraft("s3"), "webdav"), "koofr");
    expect(resolvedConfig(d)).toMatchObject({ baseUrl: "https://app.koofr.net/dav/Koofr/" });
    const nc = { ...selectPreset(d, "nextcloud"), vars: { host: "cloud.example.com", user: "alice" } };
    expect(resolvedConfig(nc)).toMatchObject({ baseUrl: "https://cloud.example.com/remote.php/dav/files/alice/" });
  });

  it("switching to Custom keeps the URL the preset produced, so it can be edited", () => {
    const d = { ...selectPreset(emptyDraft("s3"), "r2"), vars: { accountid: "abc" } };
    const custom = selectPreset(d, CUSTOM);
    expect(custom.preset).toBe(CUSTOM);
    expect(resolvedConfig(custom)).toMatchObject({ endpoint: "https://abc.r2.cloudflarestorage.com", region: "auto" });
  });

  it("labels the credential fields for the provider", () => {
    expect(credentialLabels("webdav", "koofr")).toEqual({ user: "Koofr email address", secret: "App password" });
    expect(credentialLabels("webdav", "nextcloud").secret).toBe("App password");
    expect(credentialLabels("s3", "b2")).toEqual({ user: "keyID", secret: "applicationKey" });
    expect(credentialLabels("s3", CUSTOM)).toEqual({ user: "Access key ID", secret: "Secret access key" });
  });
});

describe("validation", () => {
  it("requires the name, each placeholder, the bucket, the key id and the secret", () => {
    const errors = validateDraft(selectPreset(emptyDraft("s3"), "r2"), { needSecret: true });
    expect(Object.keys(errors).sort()).toEqual(["accessKeyId", "bucket", "name", "secret", "var:accountid"]);
  });

  it("rejects a placeholder value that would change the URL's shape", () => {
    const d = { ...selectPreset(emptyDraft("s3"), "r2"), vars: { accountid: "a/b" } };
    expect(validateDraft(d, { needSecret: false })["var:accountid"]).toBeDefined();
  });

  it("does not require the secret when the stored one is kept", () => {
    const d = {
      ...selectPreset(selectType(emptyDraft("s3"), "webdav"), "koofr"),
      name: "p",
      webdav: { baseUrl: "", username: "me@example.com", folder: "" },
    };
    expect(validateDraft(d, { needSecret: false })).toEqual({});
    expect(validateDraft(d, { needSecret: true })).toHaveProperty("secret");
  });

  it("names the missing field in sentence case, keeping provider spellings", () => {
    const dav = selectPreset(selectType(emptyDraft("s3"), "webdav"), CUSTOM);
    expect(validateDraft(dav, { needSecret: true })["secret"]).toBe("Enter the password");
    expect(validateDraft(dav, { needSecret: true })["username"]).toBe("Enter the username");
    const b2 = selectPreset(emptyDraft("s3"), "b2");
    expect(validateDraft(b2, { needSecret: true })["secret"]).toBe("Enter the applicationKey");
    expect(validateDraft(b2, { needSecret: true })["accessKeyId"]).toBe("Enter the keyID");
  });

  it("keeps proper names and acronyms as written, and lower-cases the other words", () => {
    const dav = (preset: string) => validateDraft(selectPreset(emptyDraft("webdav"), preset), { needSecret: true });
    expect(dav("fastmail")["username"]).toBe("Enter the Fastmail address");
    expect(dav("yandex")["username"]).toBe("Enter the Yandex login");
    expect(dav("infinicloud")["secret"]).toBe("Enter the apps password");
    expect(dav("infinicloud")["username"]).toBe("Enter the connection ID");
    expect(dav("koofr")["username"]).toBe("Enter the Koofr email address");
    expect(dav("hetzner")["username"]).toBe("Enter the Storage Box user name");
    expect(dav("nextcloud")["secret"]).toBe("Enter the app password");
    expect(validateDraft(emptyDraft("s3"), { needSecret: true })["accessKeyId"]).toBe("Enter the access key ID");
  });

  it("every credential label reads as a sentence after “Enter the ”: a capital only in a proper name or a mixed-case word", () => {
    const TYPES: readonly FormRemoteType[] = ["s3", "webdav", "sftp"];
    const typeOf = (key: string): FormRemoteType => {
      const type = TYPES.find((t) => t === key) ?? TYPES.find((t) => presetOptions(t).some((o) => o.key === key));
      if (type === undefined) throw new Error(`no form type offers ${key}`);
      return type;
    };
    // A word may keep a capital only inside a proper name, or when it has a capital after its
    // first letter ("ID", "keyID", "applicationKey"); "Password" or "Apps" may not.
    const capitalProblem = (message: string): string | null => {
      if (!message.startsWith("Enter the ")) return `does not start with “Enter the ”: ${message}`;
      const rest = message.slice("Enter the ".length).replace(new RegExp(PROPER_NAMES.source, "g"), "");
      const word = rest.split(/\s+/).find((w) => /^[A-Z]/.test(w) && !/[A-Z]/.test(w.slice(1)));
      return word === undefined ? null : `capitalised word “${word}” in: ${message}`;
    };
    // The rule itself catches a label left in title case.
    expect(capitalProblem("Enter the Apps Password")).not.toBeNull();
    expect(capitalProblem("Enter the Storage Box user name")).toBeNull();

    const keys = Object.keys(CREDENTIAL_LABELS);
    expect(keys.length).toBeGreaterThan(10);
    for (const key of keys) {
      const type = typeOf(key);
      const draft = selectPreset(emptyDraft(type), TYPES.includes(key as FormRemoteType) ? CUSTOM : key);
      const errors = validateDraft(draft, { needSecret: true });
      const userField = type === "s3" ? "accessKeyId" : "username";
      for (const field of [userField, "secret"]) {
        const message = errors[field];
        expect(message, `${key} ${field}`).toEqual(expect.any(String));
        expect(capitalProblem(message!), `${key} ${field}`).toBeNull();
      }
    }
  });

  it("custom S3 needs an endpoint and a region", () => {
    const d = { ...selectPreset(emptyDraft("s3"), CUSTOM), name: "x", secret: SECRET };
    const errors = validateDraft({ ...d, s3: { ...d.s3, endpoint: "", region: "", bucket: "b", accessKeyId: "k" } }, { needSecret: true });
    expect(Object.keys(errors).sort()).toEqual(["endpoint", "region"]);
  });
});

describe("request bodies", () => {
  it("builds a create body with the secret in its own field", () => {
    const r2 = selectPreset(emptyDraft("s3"), "r2");
    const d = {
      ...r2,
      name: " Backups ",
      vars: { accountid: "abc" },
      secret: SECRET,
      s3: { ...r2.s3, bucket: "bk", accessKeyId: "AK", prefix: "p" },
    };
    expect(toRequest(d, { keepSecret: false })).toEqual({
      name: "Backups",
      type: "s3",
      config: {
        endpoint: "https://abc.r2.cloudflarestorage.com",
        region: "auto",
        bucket: "bk",
        prefix: "p",
        accessKeyId: "AK",
        secretAccessKey: SECRET,
        pathStyle: true,
        fixedPartSize: true,
        encodeNames: true,
      },
    });
  });

  it("sends null for a kept secret", () => {
    const d = { ...selectPreset(selectType(emptyDraft("s3"), "webdav"), "koofr"), name: "p", secret: "ignored" };
    const body = toRequest({ ...d, webdav: { baseUrl: "", username: "me", folder: "" } }, { keepSecret: true });
    expect(body).toEqual({
      name: "p",
      type: "webdav",
      config: { baseUrl: "https://app.koofr.net/dav/Koofr/", username: "me", password: null },
    });
  });
});

describe("editing a stored remote", () => {
  const r2: PublicRemote = {
    id: "r1",
    name: "R2",
    type: "s3",
    hasSecret: true,
    config: {
      endpoint: "https://abc.r2.cloudflarestorage.com",
      region: "auto",
      bucket: "bk",
      prefix: "",
      accessKeyId: "AK",
      secretAccessKey: null,
      pathStyle: true,
      fixedPartSize: true,
    },
  };

  it("recognises the preset a stored config came from", () => {
    expect(detectPreset("s3", r2.config!)).toEqual({ preset: "r2", vars: { accountid: "abc" }, folder: "" });
    expect(detectPreset("webdav", { baseUrl: "https://app.koofr.net/dav/Koofr/", username: "u" })).toEqual({ preset: "koofr", vars: {}, folder: "" });
    expect(
      detectPreset("webdav", { baseUrl: "https://cloud.example.com/remote.php/dav/files/alice/", username: "u" }),
    ).toEqual({ preset: "nextcloud", vars: { host: "cloud.example.com", user: "alice" }, folder: "" });
    // An endpoint that matches but a region that does not → custom.
    expect(detectPreset("s3", { ...r2.config!, region: "us-east-1" }).preset).toBe(CUSTOM);
    expect(detectPreset("s3", { ...r2.config!, endpoint: "https://minio.internal.example:9443" }).preset).toBe(CUSTOM);
  });

  it("loads a stored remote into a draft without any secret", () => {
    const d = draftFromRemote(r2);
    expect(d.preset).toBe("r2");
    expect(d.name).toBe("R2");
    expect(d.secret).toBe("");
    expect(toRequest(d, { keepSecret: true, existing: r2 })).toEqual({ name: "R2", type: "s3", config: { ...r2.config, secretAccessKey: null } });
  });

  it("starts an unreadable remote (config null) from its type's default preset", () => {
    const d = draftFromRemote({ id: "x", name: "Old", type: "webdav", config: null, hasSecret: false });
    expect(d.name).toBe("Old");
    expect(d.type).toBe("webdav");
    expect(d.preset).toBe("nextcloud");
  });

  it("notices when the host the credentials go to changes", () => {
    const same = draftFromRemote(r2);
    expect(hostChanged(r2, same)).toBe(false);
    expect(hostChanged(r2, { ...same, vars: { accountid: "other" } })).toBe(true);
    expect(hostChanged({ ...r2, config: null }, same)).toBe(false);
  });
});

describe("fieldOfError", () => {
  it("maps the server's invalid_config message to the field it names", () => {
    const f = (code: string, message: string, type: "s3" | "webdav" = "s3") =>
      fieldOfError(new ApiFailure(400, code, message), type);
    expect(f("invalid_config", "SecretAccessKey must be entered again when the endpoint host changes")).toBe("secret");
    expect(f("invalid_config", "Password must be entered again when the baseUrl host changes", "webdav")).toBe("secret");
    expect(f("invalid_config", "The stored credentials cannot be read — enter password again", "webdav")).toBe("secret");
    expect(f("invalid_config", "Endpoint must use https")).toBe("endpoint");
    expect(f("invalid_config", "Bucket is required")).toBe("bucket");
    expect(f("invalid_name", "Name is required")).toBe("name");
    expect(f("name_taken", "A remote with this name already exists")).toBe("name");
    expect(f("run_active", "A job using this remote has an active run")).toBeUndefined();
  });
});

describe("WebDAV folder", () => {
  const koofr = () => ({ ...selectPreset(emptyDraft("webdav"), "koofr"), name: "p", secret: SECRET });

  it("appends an optional folder to a preset's URL, each segment encoded", () => {
    const d = { ...koofr(), webdav: { baseUrl: "", username: "me@example.com", folder: "/Backups/My photos/" } };
    expect(resolvedConfig(d)).toMatchObject({ baseUrl: "https://app.koofr.net/dav/Koofr/Backups/My%20photos/" });
    expect(toRequest(d, { keepSecret: false }).config).toMatchObject({ baseUrl: "https://app.koofr.net/dav/Koofr/Backups/My%20photos/" });
    expect(resolvedConfig({ ...d, webdav: { ...d.webdav, folder: "" } })).toMatchObject({ baseUrl: "https://app.koofr.net/dav/Koofr/" });
  });

  it("appends it to a custom URL too, adding the missing slash", () => {
    const d = { ...selectPreset(koofr(), CUSTOM), webdav: { baseUrl: "https://dav.example.com/files", username: "u", folder: "a" } };
    expect(resolvedConfig(d)).toMatchObject({ baseUrl: "https://dav.example.com/files/a/" });
  });

  it("re-opens a saved remote on its preset with the folder back in its field", () => {
    expect(detectPreset("webdav", { baseUrl: "https://app.koofr.net/dav/Koofr/Backups/My%20photos/" })).toEqual({
      preset: "koofr",
      vars: {},
      folder: "Backups/My photos",
    });
    expect(detectPreset("webdav", { baseUrl: "https://cloud.example.com/remote.php/dav/files/alice/Docs/" })).toEqual({
      preset: "nextcloud",
      vars: { host: "cloud.example.com", user: "alice" },
      folder: "Docs",
    });
    const saved: PublicRemote = {
      id: "d1",
      name: "p",
      type: "webdav",
      hasSecret: true,
      config: { baseUrl: "https://app.koofr.net/dav/Koofr/Backups/", username: "me", password: null },
    };
    const d = draftFromRemote(saved);
    expect(d.preset).toBe("koofr");
    expect(d.webdav.folder).toBe("Backups");
    expect(toRequest(d, { keepSecret: true }).config).toEqual(saved.config);
    expect(hostChanged(saved, d)).toBe(false);
  });

  it("refuses '.' and '..' segments, empty segments and control characters", () => {
    for (const folder of ["../x", "a/./b", "a//b", "a\u0001b"]) {
      const d = { ...koofr(), webdav: { baseUrl: "", username: "u", folder } };
      expect(validateDraft(d, { needSecret: false })["folder"], folder).toBeDefined();
    }
    const ok = { ...koofr(), webdav: { baseUrl: "", username: "u", folder: "/a b/c/" } };
    expect(validateDraft(ok, { needSecret: false })).toEqual({});
  });
});

describe("placeholder values in a URL path", () => {
  it("encodes them (a Nextcloud user ID with a space) and decodes them on re-open", () => {
    const d = {
      ...selectPreset(emptyDraft("webdav"), "nextcloud"),
      vars: { host: "cloud.example.com", user: "Alice Smith" },
    };
    expect(validateDraft({ ...d, name: "n", webdav: { ...d.webdav, username: "alice" } }, { needSecret: false })).toEqual({});
    const url = (resolvedConfig(d) as { baseUrl: string }).baseUrl;
    expect(url).toBe("https://cloud.example.com/remote.php/dav/files/Alice%20Smith/");
    expect(detectPreset("webdav", { baseUrl: url }).vars).toEqual({ host: "cloud.example.com", user: "Alice Smith" });
  });
});

describe("setVar", () => {
  it("fills the Hetzner user name from the Storage Box user until it is edited", () => {
    let d = selectPreset(emptyDraft("webdav"), "hetzner");
    d = setVar(d, "user", "u1");
    d = setVar(d, "user", "u123456-sub1");
    expect(d.vars["user"]).toBe("u123456-sub1");
    expect(d.webdav.username).toBe("u123456-sub1");
    d = { ...d, webdav: { ...d.webdav, username: "someone-else" } };
    d = setVar(d, "user", "u9");
    expect(d.webdav.username).toBe("someone-else");
    // Other presets never touch the user name.
    const nc = setVar(selectPreset(emptyDraft("webdav"), "nextcloud"), "user", "alice");
    expect(nc.webdav.username).toBe("");
  });
});

describe("detailLine", () => {
  it("summarises the S3 flags and the WebDAV write behaviour", () => {
    expect(detailLine(selectPreset(emptyDraft("s3"), "r2"))).toBe(
      "Path-style URLs · large files are uploaded in equal-size parts (R2 requires this)",
    );
    expect(detailLine(selectPreset(emptyDraft("s3"), "aws"))).toBe("Virtual-host URLs");
    const custom = selectPreset(emptyDraft("s3"), CUSTOM);
    expect(detailLine({ ...custom, s3: { ...custom.s3, pathStyle: true, fixedPartSize: true } })).toBe(
      "Path-style URLs · large files are uploaded in equal-size parts",
    );
    expect(detailLine(emptyDraft("webdav"))).toBe(
      "WebDAV over HTTPS · files are written to a temporary name, then moved into place",
    );
  });

  it("WEBDAV_SIZE_NOTE names the 96 MiB limit and the destinations that take large files", () => {
    expect(WEBDAV_SIZE_NOTE).toContain("Largest file it can receive: 96 MiB.");
    expect(WEBDAV_SIZE_NOTE).toContain("100 MiB");
    // Dropbox plan Task 8 (I6 of the first plan review): Dropbox takes large files too; pCloud plan Task 8: so does pCloud (Task 6, parts).
    expect(WEBDAV_SIZE_NOTE).toContain("For large files use an S3-type, Dropbox, Google Drive, OneDrive, pCloud or SFTP destination.");
  });
});

describe("secretMode", () => {
  const saved: PublicRemote = {
    id: "w1",
    name: "w",
    type: "webdav",
    hasSecret: true,
    config: { baseUrl: "https://app.koofr.net/dav/Koofr/", username: "me", password: null },
  };

  it("adding: the secret is shown and required", () => {
    expect(secretMode(undefined, emptyDraft("webdav"), false)).toEqual({
      saved: false,
      moved: false,
      visible: true,
      required: true,
      keep: false,
    });
  });

  it("editing: the saved secret is kept until replaced", () => {
    const d = draftFromRemote(saved);
    expect(secretMode(saved, d, false)).toEqual({ saved: true, moved: false, visible: false, required: false, keep: true });
    expect(secretMode(saved, d, true)).toEqual({ saved: true, moved: false, visible: true, required: false, keep: true });
    expect(secretMode(saved, { ...d, secret: "new" }, true)).toEqual({
      saved: true,
      moved: false,
      visible: true,
      required: false,
      keep: false,
    });
  });

  it("editing with a new host: a new secret is required", () => {
    const moved = selectPreset(draftFromRemote(saved), "fastmail");
    expect(secretMode(saved, moved, false)).toEqual({ saved: true, moved: true, visible: true, required: true, keep: false });
  });

  it("unreadable credentials: the secret must be entered again", () => {
    const broken: PublicRemote = { ...saved, config: null, hasSecret: false };
    expect(secretMode(broken, draftFromRemote(broken), false)).toEqual({
      saved: false,
      moved: false,
      visible: true,
      required: true,
      keep: false,
    });
  });
});

describe("re-opening a hand-typed URL never rewrites it", () => {
  const webdav = (baseUrl: string): PublicRemote => ({
    id: "h1",
    name: "hand",
    type: "webdav",
    hasSecret: true,
    config: { baseUrl, username: "me", password: null },
  });
  const s3 = (endpoint: string, region: string): PublicRemote => ({
    id: "h2",
    name: "hand",
    type: "s3",
    hasSecret: true,
    config: {
      endpoint,
      region,
      bucket: "b",
      prefix: "",
      accessKeyId: "AK",
      secretAccessKey: null,
      pathStyle: false,
      fixedPartSize: false,
    },
  });

  it.each([
    ["lowercase percent-escapes", "https://app.koofr.net/dav/Koofr/caf%c3%a9/"],
    ["an encoded slash", "https://app.koofr.net/dav/Koofr/a%2Fb/"],
    ["a mixed-case path", "https://cloud.example.com/Remote.php/dav/files/x/"],
  ])("WebDAV with %s opens as Custom and re-saves unchanged", (_why, url) => {
    expect(detectPreset("webdav", { baseUrl: url }).preset).toBe(CUSTOM);
    const remote = webdav(url);
    const d = draftFromRemote(remote);
    expect(d.preset).toBe(CUSTOM);
    expect(toRequest(d, { keepSecret: true }).config).toEqual(remote.config);
    expect(secretMode(remote, d, false).keep).toBe(true);
  });

  it("an S3 endpoint with a mixed-case host opens as Custom and re-saves unchanged", () => {
    const remote = s3("https://S3.us-east-1.amazonaws.com", "us-east-1");
    expect(detectPreset("s3", remote.config!).preset).toBe(CUSTOM);
    const d = draftFromRemote(remote);
    expect(toRequest(d, { keepSecret: true, existing: remote }).config).toEqual(remote.config);
  });

  it("form-produced URLs still re-open on their preset and round-trip byte for byte", () => {
    for (const remote of [
      webdav("https://app.koofr.net/dav/Koofr/caf%C3%A9/My%20photos/"),
      webdav("https://cloud.example.com/remote.php/dav/files/Alice%20Smith/Docs/"),
      s3("https://s3.us-east-1.amazonaws.com", "us-east-1"),
    ]) {
      const d = draftFromRemote(remote);
      expect(d.preset, serviceUrlOf(d.type, remote.config!)).not.toBe(CUSTOM);
      expect(toRequest(d, { keepSecret: true, existing: remote }).config).toEqual(remote.config);
    }
  });
});

describe("a saved WebDAV remote at pCloud (no longer a preset)", () => {
  const saved = (baseUrl: string): PublicRemote => ({
    id: "pc1",
    name: "pcloud",
    type: "webdav",
    hasSecret: true,
    config: { baseUrl, username: "me@example.com", password: null },
  });

  it("the WebDAV menu holds no pCloud entry", () => {
    for (const o of presetOptions("webdav")) {
      expect(o.key, o.key).not.toMatch(/pcloud/i);
      expect(o.label, o.key).not.toMatch(/pcloud/i);
    }
    expect(presetOptions("webdav")[0]?.key).toBe("nextcloud");
  });

  it.each([
    ["the US server", "https://webdav.pcloud.com/"],
    ["the EU server with a folder", "https://ewebdav.pcloud.com/Backups/My%20photos/"],
    ["a URL typed in another case", "https://WebDAV.pCloud.com/Backups/"],
  ])("%s opens as Custom with the stored URL, and saves unchanged", (_why, url) => {
    const remote = saved(url);
    expect(detectPreset("webdav", remote.config!).preset).toBe(CUSTOM);
    const d = draftFromRemote(remote);
    expect(d.preset).toBe(CUSTOM);
    expect(d.webdav.baseUrl).toBe(url);
    expect(d.webdav.folder).toBe("");
    expect(toRequest(d, { keepSecret: true }).config).toEqual({ baseUrl: url, username: "me@example.com", password: null });
    expect(hostChanged(remote, d)).toBe(false);
    expect(secretMode(remote, d, false)).toMatchObject({ moved: false, required: false, keep: true });
    expect(validateDraft(d, { needSecret: false })).toEqual({});
  });

  it("pcloudWebdavNote warns for pCloud's two WebDAV hosts, in any case and with any path", () => {
    expect(PCLOUD_WEBDAV_NOTE).toBe(
      "pCloud over WebDAV signs in with your account password. With two-factor authentication on, pCloud emails you to approve each login from a new place, within 3 minutes, often several times per login: it is not suitable for scheduled backups. Use the pCloud storage type instead.",
    );
    for (const url of [
      "https://webdav.pcloud.com/",
      "https://ewebdav.pcloud.com/",
      "https://ewebdav.pcloud.com/Backups/My%20photos/",
      "https://WEBDAV.PCLOUD.COM/x",
      "https://EWebDAV.pCloud.com",
      " https://webdav.pcloud.com/ ",
      "https://webdav.pcloud.com./",
    ]) {
      expect(pcloudWebdavNote(url), url).toBe(PCLOUD_WEBDAV_NOTE);
    }
  });

  it("pcloudWebdavNote is null for every other URL and for text that is not a URL", () => {
    for (const url of [
      "",
      "webdav.pcloud.com",
      "not a url",
      "https://webdav.pcloud.com.example/",
      "https://webdav.pcloud.com.example/webdav.pcloud.com/",
      "https://dav.example.com/webdav.pcloud.com/",
      "https://webdav.pcloud.com@dav.example.com/",
      "https://xwebdav.pcloud.com/",
      "https://api.pcloud.com/",
      "https://pcloud.com/",
      "https://app.koofr.net/dav/Koofr/",
    ]) {
      expect(pcloudWebdavNote(url), url).toBeNull();
    }
  });
});

describe("deleteFailureMessage", () => {
  it("tells what to do when a job still uses the remote", () => {
    expect(deleteFailureMessage("in_use", "Remote is used by job Nightly")).toBe(
      "Remote is used by job Nightly. Edit that job to use another remote, or delete the job, first.",
    );
  });

  it("passes other messages through", () => {
    expect(deleteFailureMessage("network", "Could not reach the app — check your connection and try again")).toBe(
      "Could not reach the app — check your connection and try again",
    );
  });
});

describe("SFTP (Plan 3B)", () => {
  const PIN = `SHA256:${"A".repeat(43)}`;
  const OTHER_PIN = `SHA256:${"B".repeat(43)}`;
  const KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nform-test-key\n-----END OPENSSH PRIVATE KEY-----\n";

  /** A filled-in new SFTP draft whose host key was fetched and confirmed. */
  const ready = (patch: Partial<SftpFields> = {}): Draft => {
    let d = updateSftp({ ...emptyDraft("sftp"), name: "box", secret: SECRET }, { host: "sftp.example.com", username: "me", ...patch });
    d = withHostKey(d, { sha256: PIN, type: "ssh-ed25519" });
    return updateSftp(d, { confirmed: true });
  };

  const stored = (patch: Record<string, unknown> = {}): PublicRemote => ({
    id: "s1",
    name: "box",
    type: "sftp",
    hasSecret: true,
    config: {
      host: "sftp.example.com",
      port: 22,
      username: "me",
      auth: "password",
      password: null,
      privateKey: null,
      passphrase: null,
      root: "backups",
      hostKeySha256: PIN,
      ...patch,
    },
  });

  /** What the form validates with on an edit, as Remotes.tsx computes it. */
  const editErrors = (remote: PublicRemote, d: Draft) => {
    const mode = secretMode(remote, d, false);
    return validateDraft(d, { needSecret: mode.required, moved: sftpSecretAgain(remote, d) ?? false, savedHostKey: savedHostKey(remote, d) });
  };

  it("a new SFTP draft has port 22, password login and no host key", () => {
    const d = emptyDraft("sftp");
    expect(d.type).toBe("sftp");
    expect(d.preset).toBe(CUSTOM);
    expect(d.sftp).toEqual({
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
    });
    expect(d.secret).toBe("");
    expect(hostKeyState(d, null)).toBe("none");
    expect(selectType(emptyDraft("s3"), "sftp").sftp.port).toBe("22");
  });

  it("validate: host, user and the secret of the chosen method are required; port must be 1–65535", () => {
    const empty = { ...emptyDraft("sftp"), name: "box" };
    expect(Object.keys(validateDraft(empty, { needSecret: true })).sort()).toEqual(["host", "hostKey", "secret", "username"]);
    expect(validateDraft(empty, { needSecret: true })["secret"]).toBe("Enter the password");

    const key = updateSftp(ready(), { auth: "key" });
    expect(validateDraft(key, { needSecret: true })["secret"]).toBe("Paste the private key");
    expect(validateDraft(updateSftp(key, { privateKey: KEY }), { needSecret: true })).toEqual({});
    // The password typed before switching does not count for the key method.
    expect(validateDraft(key, { needSecret: true })).toHaveProperty("secret");

    for (const port of ["0", "65536", "", "2x", "-1", "1.5"]) {
      expect(validateDraft(updateSftp(ready(), { port }), { needSecret: true })["port"], port).toBe(
        "Port must be a whole number from 1 to 65535",
      );
    }
    expect(validateDraft(updateSftp(ready(), { port: "25" }), { needSecret: true })["port"]).toMatch(/25/);
    for (const host of ["sftp://x.example.com", "me@x.example.com", "x.example.com/dir", "a b"]) {
      expect(validateDraft(updateSftp(ready(), { host }), { needSecret: true })["host"], host).toBeDefined();
    }
    expect(validateDraft(updateSftp(ready(), { folder: "a/../b" }), { needSecret: true })["folder"]).toBeDefined();
    expect(validateDraft(ready(), { needSecret: true })).toEqual({});
  });

  it("validate: saving needs a fetched key for this host and port and the confirmation", () => {
    const fetched = withHostKey(updateSftp({ ...emptyDraft("sftp"), name: "b", secret: SECRET }, { host: "h.example.com", username: "u" }), {
      sha256: PIN,
      type: "ssh-ed25519",
    });
    expect(fetched.sftp).toMatchObject({ hostKey: PIN, hostKeyType: "ssh-ed25519", hostKeyFor: "h.example.com:22", confirmed: false });
    expect(hostKeyState(fetched, null)).toBe("fetched");
    expect(validateDraft(fetched, { needSecret: true })).toEqual({ hostKey: expect.any(String) });

    const confirmed = updateSftp(fetched, { confirmed: true });
    expect(hostKeyState(confirmed, null)).toBe("confirmed");
    expect(validateDraft(confirmed, { needSecret: true })).toEqual({});

    // A key fetched for another address (a stale answer) does not count.
    const stale = { ...confirmed, sftp: { ...confirmed.sftp, hostKeyFor: "other.example.com:22" } };
    expect(hostKeyState(stale, null)).toBe("none");
    expect(validateDraft(stale, { needSecret: true })).toHaveProperty("hostKey");
  });

  it("editing host or port clears the fetched key and the confirmation", () => {
    const d = ready();
    const cleared = { hostKey: "", hostKeyType: "", hostKeyFor: "", confirmed: false };
    expect(updateSftp(d, { host: "sftp2.example.com" }).sftp).toMatchObject(cleared);
    expect(updateSftp(d, { port: "2222" }).sftp).toMatchObject(cleared);
    // The same address spelled differently is the same server.
    expect(updateSftp(d, { host: " SFTP.example.com " }).sftp).toMatchObject({ hostKey: PIN, confirmed: true });
    expect(updateSftp(d, { port: "022" }).sftp).toMatchObject({ hostKey: PIN, confirmed: true });
    // Other fields leave the key alone.
    expect(updateSftp(d, { username: "you", folder: "x", auth: "key" }).sftp).toMatchObject({ hostKey: PIN, confirmed: true });
    expect(sftpAddress(" SFTP.Example.com ", " 022 ")).toBe("sftp.example.com:22");
  });

  it("withHostKey on an edit: the same fingerprint is 'matches-saved', another is 'differs-from-saved' and needs confirming", () => {
    const remote = stored();
    const d = draftFromRemote(remote);
    expect(savedHostKey(remote, d)).toBe(PIN);
    expect(hostKeyState(d, PIN)).toBe("confirmed");

    const same = withHostKey(d, { sha256: PIN, type: "ssh-ed25519" });
    expect(hostKeyState(same, PIN)).toBe("matches-saved");
    expect(editErrors(remote, same)).toEqual({});

    const other = withHostKey(d, { sha256: OTHER_PIN, type: "ssh-ed25519" });
    expect(hostKeyState(other, PIN)).toBe("differs-from-saved");
    // Its own error, not the plain "compare and tick" one of a new remote.
    expect(editErrors(remote, { ...other, secret: SECRET })).toEqual({ hostKey: HOST_KEY_DIFFERS });
    expect(HOST_KEY_DIFFERS).toMatch(/keep the saved key/);
    const ticked = updateSftp(other, { confirmed: true });
    expect(hostKeyState(ticked, PIN)).toBe("confirmed");
    expect(editErrors(remote, { ...ticked, secret: SECRET })).toEqual({});

    // Another server's key is never compared with this remote's pin.
    const moved = updateSftp(d, { host: "new.example.com" });
    expect(savedHostKey(remote, moved)).toBeNull();
    expect(hostKeyState(withHostKey(moved, { sha256: OTHER_PIN, type: "ecdsa-sha2-nistp256" }), savedHostKey(remote, moved))).toBe("fetched");
  });

  it("toInput: password method sends no key fields; key method sends privateKey with its passphrase (\"\" when the key has none)", () => {
    expect(toRequest(updateSftp(ready(), { port: " 2222 ", folder: " backups/ ", host: " sftp.example.com " }), { keepSecret: false })).toEqual({
      name: "box",
      type: "sftp",
      config: {
        host: "sftp.example.com",
        port: 2222,
        username: "me",
        auth: "password",
        password: SECRET,
        root: "backups/",
        hostKeySha256: "",
        wholeFiles: false,
      },
    });
    const pw = toRequest(ready(), { keepSecret: false }).config;
    expect(pw).toMatchObject({ password: SECRET, hostKeySha256: PIN, port: 22 });
    expect(pw).not.toHaveProperty("privateKey");
    expect(pw).not.toHaveProperty("passphrase");

    const key = updateSftp(ready(), { auth: "key", privateKey: KEY });
    const k = toRequest(key, { keepSecret: false }).config;
    // A key and its passphrase are one secret: the API refuses a key without `passphrase`.
    expect(k).toMatchObject({ auth: "key", privateKey: KEY, passphrase: "" });
    expect(k).not.toHaveProperty("password");
    expect(toRequest(updateSftp(key, { passphrase: " pass phrase " }), { keepSecret: false }).config).toMatchObject({
      privateKey: KEY,
      passphrase: " pass phrase ",
    });
  });

  it("toInput on an edit leaves an empty secret out, and sends it when the method changed", () => {
    const remote = stored();
    const d = draftFromRemote(remote);
    const kept = toRequest(d, { keepSecret: secretMode(remote, d, false).keep }).config;
    expect(kept).not.toHaveProperty("password");
    expect(kept).not.toHaveProperty("privateKey");
    expect(kept).not.toHaveProperty("passphrase");
    expect(kept).toMatchObject({ host: "sftp.example.com", port: 22, username: "me", auth: "password", root: "backups", hostKeySha256: PIN });

    const newPassword = { ...d, secret: SECRET };
    expect(toRequest(newPassword, { keepSecret: secretMode(remote, newPassword, true).keep }).config).toMatchObject({ password: SECRET });

    // password → key: the key is required and sent with its passphrase.
    const toKey = updateSftp(d, { auth: "key" });
    const mode = secretMode(remote, toKey, false);
    expect(mode).toMatchObject({ visible: true, required: true, keep: false });
    expect(validateDraft(toKey, { needSecret: mode.required, savedHostKey: PIN })["secret"]).toBe("Paste the private key");
    const withKey = updateSftp(toKey, { privateKey: KEY });
    expect(toRequest(withKey, { keepSecret: secretMode(remote, withKey, false).keep }).config).toMatchObject({
      auth: "key",
      privateKey: KEY,
      passphrase: "",
    });

    // key → password: the password is required and sent.
    const keyRemote = stored({ auth: "key" });
    const toPassword = updateSftp(draftFromRemote(keyRemote), { auth: "password" });
    expect(secretMode(keyRemote, toPassword, false)).toMatchObject({ required: true, keep: false });
    const body = toRequest({ ...toPassword, secret: SECRET }, { keepSecret: false }).config;
    expect(body).toMatchObject({ auth: "password", password: SECRET });
    expect(body).not.toHaveProperty("passphrase");

    // A key remote kept as it is: neither the key nor the passphrase is sent.
    const keyKept = draftFromRemote(keyRemote);
    const keptBody = toRequest(keyKept, { keepSecret: secretMode(keyRemote, keyKept, false).keep }).config;
    expect(keptBody).not.toHaveProperty("privateKey");
    expect(keptBody).not.toHaveProperty("passphrase");
  });

  it("never sends a passphrase without a new private key (the API refuses that with a 400)", () => {
    const keyRemote = stored({ auth: "key" });
    const base = draftFromRemote(keyRemote);
    const cases: Draft[] = [
      updateSftp(base, { passphrase: "only-the-passphrase" }),
      updateSftp(draftFromRemote(stored()), { passphrase: "left-over" }),
      { ...updateSftp(draftFromRemote(stored()), { passphrase: "left-over" }), secret: SECRET },
      updateSftp(ready(), { passphrase: "typed-before-switching" }),
      updateSftp(updateSftp(base, { auth: "password", passphrase: "x" }), {}),
    ];
    for (const d of cases) {
      for (const keepSecret of [true, false]) {
        const config = toRequest(d, { keepSecret }).config;
        expect(config, JSON.stringify(d.sftp)).not.toHaveProperty("passphrase");
        expect(config, JSON.stringify(d.sftp)).not.toHaveProperty("privateKey");
      }
    }
    // A passphrase typed with no key to go with it is pointed out instead of dropped silently.
    const lonely = updateSftp(base, { passphrase: "only-the-passphrase" });
    expect(validateDraft(lonely, { needSecret: false, savedHostKey: PIN })["passphrase"]).toBeDefined();
  });

  it("validate on an edit: a new host, port or confirmed host key makes the secret required again", () => {
    const remote = stored();
    const d = draftFromRemote(remote);
    expect(secretMode(remote, d, false)).toEqual({ saved: true, moved: false, visible: false, required: false, keep: true });
    expect(editErrors(remote, d)).toEqual({});

    const refetch = (x: Draft, sha: string) => updateSftp(withHostKey(x, { sha256: sha, type: "ssh-ed25519" }), { confirmed: true });
    const variants: Array<[string, Draft]> = [
      ["host", refetch(updateSftp(d, { host: "new.example.com" }), OTHER_PIN)],
      ["port", refetch(updateSftp(d, { port: "2222" }), PIN)],
      ["user", updateSftp(d, { username: "someone-else" })],
      ["host key", refetch(d, OTHER_PIN)],
    ];
    for (const [what, v] of variants) {
      expect(secretMode(remote, v, false), what).toEqual({ saved: true, moved: true, visible: true, required: true, keep: false });
      // A new user on the same server is the form's own rule, and says so (the API would keep the secret).
      expect(sftpSecretAgain(remote, v), what).toBe(what === "user" ? "user" : "server");
      expect(editErrors(remote, v), what).toEqual({ secret: what === "user" ? SECRET_AGAIN_USER : SECRET_AGAIN });
      expect(editErrors(remote, { ...v, secret: SECRET }), what).toEqual({});
    }
    expect(SECRET_AGAIN).toBe("Enter it again: the server or its key changed");
    expect(sftpSecretAgain(remote, d)).toBeNull();

    // The same for a key remote: the key must be pasted again.
    const keyRemote = stored({ auth: "key" });
    const kv = refetch(draftFromRemote(keyRemote), OTHER_PIN);
    expect(editErrors(keyRemote, kv)).toEqual({ secret: "Enter it again: the server or its key changed" });
    expect(editErrors(keyRemote, updateSftp(kv, { privateKey: KEY }))).toEqual({});

    // Fetching the same key again changes nothing.
    expect(secretMode(remote, withHostKey(d, { sha256: PIN, type: "ssh-ed25519" }), false).moved).toBe(false);
  });

  it("fromRemote fills the fields of a stored SFTP remote and marks its host key confirmed", () => {
    const d = draftFromRemote(stored({ port: 2222, auth: "key", root: "/srv/data" }));
    expect(d.type).toBe("sftp");
    expect(d.name).toBe("box");
    expect(d.secret).toBe("");
    expect(d.sftp).toEqual({
      host: "sftp.example.com",
      port: "2222",
      username: "me",
      auth: "key",
      privateKey: "",
      passphrase: "",
      folder: "/srv/data",
      hostKey: PIN,
      hostKeyType: "",
      hostKeyBits: 0,
      strongest: false,
      ordinaryKeys: [],
      ordinaryFetchStarted: false,
      hostKeyFor: "sftp.example.com:2222",
      confirmed: true,
      wholeFiles: false,
    });
    // Unreadable: starts over, with no pin.
    const broken = draftFromRemote({ id: "s2", name: "old", type: "sftp", config: null, hasSecret: false });
    expect(broken.sftp.hostKey).toBe("");
    expect(broken.name).toBe("old");
  });

  it("Keep the saved key: after a different key was fetched on an edit, the saved pin comes back confirmed", () => {
    const remote = stored();
    const other = withHostKey(draftFromRemote(remote), { sha256: OTHER_PIN, type: "ssh-ed25519" });
    expect(secretMode(remote, other, false).required).toBe(true);
    const kept = keepSavedHostKey(other, PIN, "");
    expect(kept.sftp).toMatchObject({ hostKey: PIN, hostKeyFor: "sftp.example.com:22", confirmed: true });
    expect(hostKeyState(kept, savedHostKey(remote, kept))).toBe("confirmed");
    // Back to the saved server: the saved password may be kept again.
    expect(secretMode(remote, kept, false)).toMatchObject({ moved: false, required: false, keep: true });
    expect(editErrors(remote, kept)).toEqual({});
    expect(toRequest(kept, { keepSecret: true }).config).toMatchObject({ hostKeySha256: PIN });
    // Also after the different key had been ticked.
    expect(keepSavedHostKey(updateSftp(other, { confirmed: true }), PIN, "").sftp).toMatchObject({ hostKey: PIN, confirmed: true });
  });

  it("a host-key answer for an address the user has since changed is dropped", () => {
    const d = updateSftp({ ...emptyDraft("sftp"), name: "b" }, { host: "a.example.com" });
    const asked = sftpAddress("a.example.com", "22");
    const key = { sha256: PIN, type: "ssh-ed25519" };
    expect(applyFetchedHostKey(d, key, asked).sftp).toMatchObject({ hostKey: PIN, hostKeyFor: asked, confirmed: false });
    const moved = updateSftp(d, { host: "b.example.com" });
    expect(applyFetchedHostKey(moved, key, asked)).toBe(moved);
    expect(applyFetchedHostKey(updateSftp(d, { port: "2222" }), key, asked).sftp.hostKey).toBe("");
  });

  it("hostKeyView: the checkbox, the comparison text and the API's notice only for a key that is not the saved pin", () => {
    const fresh = updateSftp({ ...emptyDraft("sftp"), name: "b" }, { host: "a.example.com" });
    expect(hostKeyView(fresh, null, null)).toMatchObject({ state: "none", shown: false, askConfirm: false, differs: false, notice: null, fetchLabel: "Fetch host key" });

    const fetched = withHostKey(fresh, { sha256: PIN, type: "ssh-ed25519" });
    const notice = { sha256: PIN, notice: "Compare this fingerprint with the server's real one…" };
    expect(hostKeyView(fetched, null, notice)).toMatchObject({
      state: "fetched",
      shown: true,
      isSaved: false,
      differs: false,
      askConfirm: true,
      notice: notice.notice,
      fetchLabel: "Fetch again",
    });
    // The notice belongs to the fingerprint it came with.
    expect(hostKeyView(fetched, null, { sha256: OTHER_PIN, notice: "x" }).notice).toBeNull();
    // Ticked: the checkbox stays, so it can be unticked.
    expect(hostKeyView(updateSftp(fetched, { confirmed: true }), null, notice)).toMatchObject({ state: "confirmed", askConfirm: true });

    const remote = stored();
    const loaded = draftFromRemote(remote);
    expect(hostKeyView(loaded, PIN, null)).toMatchObject({ state: "confirmed", isSaved: true, differs: false, askConfirm: false, notice: null });
    const same = withHostKey(loaded, { sha256: PIN, type: "ssh-ed25519" });
    expect(hostKeyView(same, PIN, { sha256: PIN, notice: "n" })).toMatchObject({ state: "matches-saved", isSaved: true, askConfirm: false, notice: null });
    const other = withHostKey(loaded, { sha256: OTHER_PIN, type: "ssh-ed25519" });
    expect(hostKeyView(other, PIN, { sha256: OTHER_PIN, notice: "n" })).toMatchObject({
      state: "differs-from-saved",
      differs: true,
      askConfirm: true,
      notice: "n",
    });
    // Still flagged after the box is ticked: it is still not the saved key.
    expect(hostKeyView(updateSftp(other, { confirmed: true }), PIN, null)).toMatchObject({ state: "confirmed", differs: true });
  });

  it("switching to Password drops a pasted key and passphrase; switching to Private key drops a typed password", () => {
    const withKey = updateSftp(selectAuth(ready(), "key"), { privateKey: KEY, passphrase: "p" });
    expect(withKey.secret).toBe("");
    const back = selectAuth(withKey, "password");
    expect(back.sftp).toMatchObject({ auth: "password", privateKey: "", passphrase: "" });
    expect(selectAuth(back, "password")).toBe(back);
    expect(selectAuth({ ...back, secret: SECRET }, "key").secret).toBe("");
  });

  it("withoutSecrets drops the password, the key and the passphrase", () => {
    const d = updateSftp(ready(), { privateKey: KEY, passphrase: "p" });
    expect(withoutSecrets(d)).toMatchObject({ secret: "", sftp: { privateKey: "", passphrase: "" } });
    expect(withoutSecrets(d).sftp.host).toBe("sftp.example.com");
  });

  it("maps the server's SFTP messages to the form's fields", () => {
    const f = (message: string) => fieldOfError(new ApiFailure(400, "invalid_config", message), "sftp");
    expect(f("Password, privateKey, passphrase must be entered again when the host, port or host key changes")).toBe("secret");
    expect(f("PrivateKey is not a private key")).toBe("secret");
    expect(f("Password is required")).toBe("secret");
    expect(f("The stored credentials cannot be read — enter privateKey again")).toBe("secret");
    expect(f("Passphrase is missing or wrong")).toBe("passphrase");
    expect(f("Host is not a host this app may connect to")).toBe("host");
    expect(f("Port must be a whole number from 1 to 65535")).toBe("port");
    expect(f("Username must not contain control characters")).toBe("username");
    expect(f("Root must not contain '.' or '..' segments")).toBe("folder");
    expect(f("HostKeySha256 is required — fetch the server's host key and confirm it")).toBe("hostKey");
    expect(f('Auth must be "password" or "key"')).toBe("auth");
  });

  it("the remote list line is user@host, with the port when it is not 22", () => {
    expect(sftpLocation(stored().config!)).toBe("SFTP · me@sftp.example.com");
    expect(sftpLocation(stored({ port: 2222 }).config!)).toBe("SFTP · me@sftp.example.com:2222");
    expect(sftpLocation(stored({ host: "2001:db8::1", port: 2222 }).config!)).toBe("SFTP · me@[2001:db8::1]:2222");
  });

  it("detailLine describes SFTP's writes", () => {
    expect(detailLine(emptyDraft("sftp"))).toBe("SFTP over SSH · files are written to a temporary name, then renamed into place");
  });
});

describe("SFTP presets", () => {
  const PIN2 = `SHA256:${"B".repeat(43)}`;
  it("the SFTP menu lists Generic first, then Hetzner Storage Box and rsync.net; a new draft is Generic on port 22", () => {
    expect(presetOptions("sftp")).toEqual([
      { key: CUSTOM, label: "Generic SFTP server" },
      { key: "hetzner_box", label: "Hetzner Storage Box" },
      { key: "rsync_net", label: "rsync.net" },
    ]);
    expect(emptyDraft("sftp")).toMatchObject({ preset: CUSTOM, vars: {}, sftp: { host: "", port: "22" } });
    expect(presetHelp("sftp", "hetzner_box")).toMatch(/External reachability/);
    expect(presetHelp("sftp", CUSTOM)).toBeUndefined();
  });
  it("Hetzner Storage Box fills port 23 and builds the host from the sub-account, which is also the user", () => {
    let d = selectPreset(emptyDraft("sftp"), "hetzner_box");
    expect(d).toMatchObject({ preset: "hetzner_box", vars: { user: "" }, sftp: { host: "", port: "23" } });
    expect(sftpHostPreview(d)).toBe("<user>.your-storagebox.de");
    d = setVar(d, "user", "u123456-sub1");
    expect(d.sftp).toMatchObject({ host: "u123456-sub1.your-storagebox.de", port: "23", username: "u123456-sub1" });
    d = updateSftp(d, { username: "other" });
    expect(setVar(d, "user", "u9").sftp).toMatchObject({ host: "u9.your-storagebox.de", username: "other" });
  });
  it("rsync.net fills port 22 and builds <server>.rsync.net; the user is not touched", () => {
    const d = setVar(selectPreset(emptyDraft("sftp"), "rsync_net"), "server", "xx-s000");
    expect(d.sftp).toMatchObject({ host: "xx-s000.rsync.net", port: "22", username: "" });
  });
  it("a half-typed or invalid placeholder leaves the host empty, and the error is on that field, never on a hidden Host", () => {
    for (const value of ["", "a b", "u1/x", "-"]) {
      const d = setVar(selectPreset({ ...emptyDraft("sftp"), name: "box" }, "hetzner_box"), "user", value);
      expect(d.sftp.host, value).toBe("");
      expect(sftpAddressReady(d), value).toBe(false);
      const errors = validateDraft(d, { needSecret: true });
      expect(errors["var:user"], value).toEqual(expect.any(String));
      expect(errors, value).not.toHaveProperty("host");
    }
  });
  it("selecting a preset clears a confirmed host key: a fingerprint never follows to another server", () => {
    let d = updateSftp({ ...emptyDraft("sftp"), name: "b" }, { host: "sftp.example.com" });
    d = updateSftp(withHostKey(d, { sha256: PIN2, type: "ssh-ed25519" }), { confirmed: true });
    const cleared = { hostKey: "", hostKeyType: "", hostKeyFor: "", confirmed: false };
    expect(selectPreset(d, "hetzner_box").sftp).toMatchObject(cleared);
    // …and changing the placeholder after a key was confirmed for the built host clears it too.
    let h = setVar(selectPreset(emptyDraft("sftp"), "hetzner_box"), "user", "u1");
    h = updateSftp(withHostKey(h, { sha256: PIN2, type: "ssh-ed25519" }), { confirmed: true });
    expect(h.sftp).toMatchObject({ hostKey: PIN2, hostKeyFor: "u1.your-storagebox.de:23", confirmed: true });
    expect(setVar(h, "user", "u2").sftp).toMatchObject(cleared);
    expect(selectPreset(h, "rsync_net").sftp).toMatchObject(cleared);
  });
  it("editing the port under a preset after the key was confirmed clears the key", () => {
    let h = setVar(selectPreset({ ...emptyDraft("sftp"), name: "box", secret: "pw" }, "hetzner_box"), "user", "u1");
    h = updateSftp(withHostKey(h, { sha256: PIN2, type: "ssh-ed25519" }), { confirmed: true });
    expect(validateDraft(h, { needSecret: true })).toEqual({});
    const moved = updateSftp(h, { port: "22" });
    expect(moved).toMatchObject({ preset: "hetzner_box", sftp: { host: "u1.your-storagebox.de", port: "22" } });
    expect(moved.sftp).toMatchObject({ hostKey: "", hostKeyType: "", hostKeyFor: "", confirmed: false });
    expect(hostKeyState(moved, null)).toBe("none");
    expect(validateDraft(moved, { needSecret: true })).toHaveProperty("hostKey");
  });
  it("editing the placeholder to an invalid value after the key was confirmed clears the key", () => {
    let h = setVar(selectPreset({ ...emptyDraft("sftp"), name: "box", secret: "pw" }, "hetzner_box"), "user", "u1");
    h = updateSftp(withHostKey(h, { sha256: PIN2, type: "ssh-ed25519" }), { confirmed: true });
    for (const value of ["u1/x", "u 1", ""]) {
      const bad = setVar(h, "user", value);
      expect(bad.sftp.host, value).toBe("");
      expect(bad.sftp, value).toMatchObject({ hostKey: "", hostKeyType: "", hostKeyFor: "", confirmed: false });
      expect(hostKeyState(bad, null), value).toBe("none");
      // Typing the old value back does not bring the key back: it must be fetched and confirmed again.
      expect(setVar(bad, "user", "u1").sftp, value).toMatchObject({ host: "u1.your-storagebox.de", hostKey: "", confirmed: false });
    }
  });
  it("switching to Generic keeps the built host and port, and the key fetched for them", () => {
    let h = setVar(selectPreset(emptyDraft("sftp"), "hetzner_box"), "user", "u1");
    h = updateSftp(withHostKey(h, { sha256: PIN2, type: "ssh-ed25519" }), { confirmed: true });
    expect(selectPreset(h, CUSTOM)).toMatchObject({ preset: CUSTOM, vars: {}, sftp: { host: "u1.your-storagebox.de", port: "23", hostKey: PIN2, confirmed: true } });
  });
  it("a saved remote re-opens on its preset by host, with its port and pinned key as stored; other hosts are Generic", () => {
    const remote = (host: string, port: number): PublicRemote => ({ id: "r", name: "n", type: "sftp", hasSecret: true, config: { host, port, username: "u1-sub1", auth: "password", root: "", hostKeySha256: PIN2 } });
    const box = draftFromRemote(remote("u1-sub1.your-storagebox.de", 22));
    expect(box).toMatchObject({ preset: "hetzner_box", vars: { user: "u1-sub1" }, sftp: { host: "u1-sub1.your-storagebox.de", port: "22", hostKey: PIN2, confirmed: true } });
    expect(draftFromRemote(remote("xx-s000.rsync.net", 22))).toMatchObject({ preset: "rsync_net", vars: { server: "xx-s000" } });
    expect(draftFromRemote(remote("sftp.example.com", 22))).toMatchObject({ preset: CUSTOM, vars: {} });
    expect(draftFromRemote(remote("your-storagebox.de", 23)).preset).toBe(CUSTOM);
  });
  it("the request of a preset draft is the same shape as a Generic one: host, port, no preset name, no placeholder", () => {
    let d = setVar(selectPreset({ ...emptyDraft("sftp"), name: "box", secret: "pw" }, "hetzner_box"), "user", "U1-Sub1");
    d = updateSftp(withHostKey(d, { sha256: PIN2, type: "ssh-ed25519" }), { confirmed: true });
    // The fetched key's type goes with the pin, as for a Generic draft with the same key (Ruling 4).
    expect(toRequest(d, { keepSecret: false })).toEqual({ name: "box", type: "sftp", config: { host: "U1-Sub1.your-storagebox.de", port: 23, username: "U1-Sub1", auth: "password", root: "", hostKeySha256: PIN2, hostKeyType: "ssh-ed25519", wholeFiles: false, password: "pw" } });
    expect(validateDraft(d, { needSecret: true })).toEqual({});
  });
  it("a server error about the host is shown on the first placeholder input while a preset hides the Host input", () => {
    expect(shownField(selectPreset(emptyDraft("sftp"), "rsync_net"), "host")).toBe("var:server");
    expect(shownField(selectPreset(emptyDraft("sftp"), "hetzner_box"), "port")).toBe("port");
    expect(shownField(emptyDraft("sftp"), "host")).toBe("host");
    expect(shownField(emptyDraft("s3"), "endpoint")).toBe("endpoint");
  });
});

describe("Google Drive and OneDrive remotes (connected, never edited in this form)", () => {
  const drive: PublicRemote = {
    id: "g1",
    name: "My Drive",
    type: "gdrive",
    config: { clientId: "id", account: "me@example.com", clientSecret: null, refreshToken: null },
    hasSecret: true,
    auth: "ok",
  };

  it("isFormType is true for the form's types only", () => {
    expect(["s3", "webdav", "sftp"].every(isFormType)).toBe(true);
    expect(isFormType("gdrive")).toBe(false);
    expect(isFormType("onedrive")).toBe(false);
  });

  it("draftFromRemote of one starts an empty S3 draft with its name and no secret", () => {
    const d = draftFromRemote(drive);
    expect(d).toEqual({ ...emptyDraft("s3"), name: "My Drive" });
    expect(d.secret).toBe("");
  });

  it("hostChanged treats one as moved, so no stored secret could be kept for a draft", () => {
    expect(hostChanged(drive, emptyDraft("s3"))).toBe(true);
  });
});

describe("This server takes whole files only (plan 2026-12-04, SFTP big files)", () => {
  const PIN = `SHA256:${"E".repeat(43)}`;
  const KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nform-test-key\n-----END OPENSSH PRIVATE KEY-----\n";

  /** A filled-in new SFTP draft whose host key was fetched and confirmed. */
  const ready = (patch: Partial<SftpFields> = {}): Draft => {
    let d = updateSftp({ ...emptyDraft("sftp"), name: "box", secret: SECRET }, { host: "sftp.example.com", username: "me", ...patch });
    d = withHostKey(d, { sha256: PIN, type: "ssh-ed25519" });
    return updateSftp(d, { confirmed: true });
  };

  /** A saved SFTP remote as the API shows it; `wholeFiles: true` only when stored. */
  const stored = (patch: Record<string, unknown> = {}): PublicRemote => ({
    id: "s1",
    name: "box",
    type: "sftp",
    hasSecret: true,
    config: {
      host: "sftp.example.com",
      port: 22,
      username: "me",
      auth: "password",
      password: null,
      privateKey: null,
      passphrase: null,
      root: "backups",
      hostKeySha256: PIN,
      ...patch,
    },
  });

  /** The body the page sends when the remote is saved as it is, as Remotes.tsx computes it. */
  const saveBody = (remote: PublicRemote, d: Draft) => toRequest(d, { keepSecret: secretMode(remote, d, false).keep, existing: remote });

  it("the label and the hint, the hint's size from SFTP_WHOLE_MAX_GIB; the item messages name the option by this label", () => {
    expect(WHOLE_FILES_LABEL).toBe("This server takes whole files only");
    expect(WHOLE_FILES_HINT).toBe(
      `Turn this on for a server that refuses a file uploaded in parts (some hosted servers that keep files in object storage). Each file is then sent in one write: at most ${SFTP_WHOLE_MAX_GIB} GiB, and an interrupted file starts again from its beginning. The run's progress counts a file when it is complete, so a large file shows no progress while it is sent.`,
    );
    expect(WHOLE_FILES_HINT).toContain("at most 2 GiB");
    expect(partsRefused("OP_UNSUPPORTED")).toContain(`turn on "${WHOLE_FILES_LABEL}"`);
    expect(overSingleUpload("2 GiB")).toContain(`"${WHOLE_FILES_LABEL.replace(/^This server takes /, "")}"`);
  });

  it("a new remote: the box is clear, and the body holds wholeFiles as a boolean, false when clear and true when ticked", () => {
    expect(emptyDraft("sftp").sftp.wholeFiles).toBe(false);
    expect(selectType(emptyDraft("s3"), "sftp").sftp.wholeFiles).toBe(false);
    const clear = toRequest(ready(), { keepSecret: false }).config;
    expect(clear).toHaveProperty("wholeFiles", false);
    expect(toRequest(ready({ wholeFiles: true }), { keepSecret: false }).config).toHaveProperty("wholeFiles", true);
    // The key method too: the field does not depend on the login.
    const key = updateSftp(ready({ wholeFiles: true }), { auth: "key", privateKey: KEY });
    expect(toRequest(key, { keepSecret: false }).config).toMatchObject({ auth: "key", privateKey: KEY, wholeFiles: true });
    expect(toRequest(updateSftp(key, { wholeFiles: false }), { keepSecret: false }).config).toHaveProperty("wholeFiles", false);
  });

  it("a saved remote loads the box as stored: wholeFiles true → ticked; absent, false or unreadable → clear", () => {
    expect(draftFromRemote(stored({ wholeFiles: true })).sftp.wholeFiles).toBe(true);
    expect(draftFromRemote(stored()).sftp.wholeFiles).toBe(false);
    expect(draftFromRemote(stored({ wholeFiles: false })).sftp.wholeFiles).toBe(false);
    // Only `true` counts: anything else in a config is off.
    expect(draftFromRemote(stored({ wholeFiles: "true" })).sftp.wholeFiles).toBe(false);
    expect(draftFromRemote({ id: "s2", name: "old", type: "sftp", config: null, hasSecret: false }).sftp.wholeFiles).toBe(false);
  });

  it("an edit of a remote with the option on, saved without touching the box, keeps it on (a PUT without the field would switch it off)", () => {
    const remote = stored({ wholeFiles: true });
    const d = draftFromRemote(remote);
    expect(saveBody(remote, d).config).toHaveProperty("wholeFiles", true);
    // A rename only, or another field changed: still sent, still on.
    expect(saveBody(remote, { ...d, name: "renamed" }).config).toHaveProperty("wholeFiles", true);
    expect(saveBody(remote, updateSftp(d, { folder: "elsewhere" })).config).toHaveProperty("wholeFiles", true);
    // An edit of a remote without the option sends false, which the API stores as nothing.
    const plain = stored();
    expect(saveBody(plain, draftFromRemote(plain)).config).toHaveProperty("wholeFiles", false);
  });

  it("switching the option on an edit sends the change and keeps the saved secret: it is not the server, user or key", () => {
    const remote = stored();
    const on = updateSftp(draftFromRemote(remote), { wholeFiles: true });
    expect(secretMode(remote, on, false)).toMatchObject({ moved: false, required: false, keep: true });
    expect(sftpSecretAgain(remote, on)).toBeNull();
    expect(validateDraft(on, { needSecret: false, moved: false, savedHostKey: savedHostKey(remote, on) })).toEqual({});
    const body = saveBody(remote, on).config;
    expect(body).toMatchObject({ wholeFiles: true, hostKeySha256: PIN });
    expect(body).not.toHaveProperty("password");

    const withOption = stored({ wholeFiles: true });
    const off = updateSftp(draftFromRemote(withOption), { wholeFiles: false });
    expect(secretMode(withOption, off, false).keep).toBe(true);
    expect(saveBody(withOption, off).config).toHaveProperty("wholeFiles", false);
    // The fetched and confirmed host key is left alone.
    expect(off.sftp).toMatchObject({ hostKey: PIN, confirmed: true });
  });

  it("a preset change, a placeholder, the host, the port and the login method keep the box", () => {
    let d = updateSftp({ ...emptyDraft("sftp"), name: "box" }, { wholeFiles: true });
    d = selectPreset(d, "hetzner_box");
    expect(d.sftp.wholeFiles).toBe(true);
    d = setVar(d, "user", "u1");
    expect(d.sftp.wholeFiles).toBe(true);
    expect(selectPreset(d, "rsync_net").sftp.wholeFiles).toBe(true);
    expect(selectPreset(d, CUSTOM).sftp.wholeFiles).toBe(true);
    expect(updateSftp(d, { host: "other.example.com", port: "2222" }).sftp.wholeFiles).toBe(true);
    expect(selectAuth(d, "key").sftp.wholeFiles).toBe(true);
    expect(withoutSecrets(d).sftp.wholeFiles).toBe(true);
  });

  it("a settings file's remote pre-fills the box: wholeFiles true → ticked, absent → clear", () => {
    const config = { host: "sftp.example.com", port: 22, username: "me", auth: "password", root: "", hostKeySha256: PIN };
    const on = draftFromImported("sftp", "box", { ...config, wholeFiles: true })!;
    expect(on.sftp.wholeFiles).toBe(true);
    expect(on.sftp).toMatchObject({ hostKey: "", confirmed: false });
    expect(toRequest({ ...on, secret: SECRET }, { keepSecret: false }).config).toHaveProperty("wholeFiles", true);
    expect(draftFromImported("sftp", "box", config)!.sftp.wholeFiles).toBe(false);
    expect(draftFromImported("sftp", "box", null)!.sftp.wholeFiles).toBe(false);
  });

  it("the API's 400 about the field is shown on the box", () => {
    expect(fieldOfError(new ApiFailure(400, "invalid_config", "wholeFiles must be true or false"), "sftp")).toBe("wholeFiles");
  });

  it("a save refused with 409 run_active says a job using the remote is running; other failures keep the server's message", () => {
    expect(SAVE_RUN_ACTIVE).toBe("A job that uses this remote is running. Wait for the run to end, or cancel it, then save again.");
    expect(saveFailureMessage("run_active", "a job using this remote has an active run")).toBe(SAVE_RUN_ACTIVE);
    expect(saveFailureMessage("name_taken", "a remote with this name already exists")).toBe("a remote with this name already exists");
    expect(saveFailureMessage("remote_credentials_unreadable", "the stored settings cannot be read")).toBe("the stored settings cannot be read");
  });
});

describe("a remote of a settings file (Plan 3D import)", () => {
  const PIN = `SHA256:${"C".repeat(43)}`;
  const OTHER_PIN = `SHA256:${"D".repeat(43)}`;

  it("draftFromImported fills every non-secret field and leaves every secret empty, for S3, WebDAV and SFTP, and answers null for the two OAuth types and an unknown type", () => {
    const s3Config = {
      endpoint: "https://objects.example.com",
      region: "us-east-1",
      bucket: "archive",
      prefix: "backups/2026",
      accessKeyId: "AKIDEXAMPLE",
      pathStyle: true,
      fixedPartSize: true,
    };
    const s3 = draftFromImported("s3", "archive", s3Config)!;
    expect(s3.type).toBe("s3");
    expect(s3.name).toBe("archive");
    expect(s3.preset).toBe(CUSTOM);
    // A file without encodeNames (exported before the option existed): off.
    expect(s3.s3).toEqual({ ...s3Config, encodeNames: false });
    expect(s3.secret).toBe("");
    expect(toRequest(s3, { keepSecret: false })).toEqual({
      name: "archive",
      type: "s3",
      config: { ...s3Config, secretAccessKey: "", encodeNames: false },
    });

    const davConfig = { baseUrl: "https://dav.example.com/remote.php/files/me/", username: "me" };
    const dav = draftFromImported("webdav", "dav", davConfig)!;
    expect(dav.type).toBe("webdav");
    expect(dav.webdav).toEqual({ ...davConfig, folder: "" });
    expect(dav.secret).toBe("");
    expect(toRequest(dav, { keepSecret: false })).toEqual({ name: "dav", type: "webdav", config: { ...davConfig, password: "" } });

    const sftp = draftFromImported("sftp", "box", {
      host: "sftp.example.com",
      port: 2222,
      username: "me",
      auth: "key",
      root: "backups",
      hostKeySha256: PIN,
    })!;
    expect(sftp.type).toBe("sftp");
    expect(sftp.name).toBe("box");
    expect(sftp.sftp).toEqual({
      host: "sftp.example.com",
      port: "2222",
      username: "me",
      auth: "key",
      privateKey: "",
      passphrase: "",
      folder: "backups",
      hostKey: "",
      hostKeyType: "",
      hostKeyBits: 0,
      strongest: false,
      ordinaryKeys: [],
      ordinaryFetchStarted: false,
      hostKeyFor: "",
      confirmed: false,
      wholeFiles: false,
    });
    expect(sftp.secret).toBe("");

    // A secret written into the file by hand is never taken.
    const handWritten = draftFromImported("s3", "x", { ...s3Config, secretAccessKey: SECRET })!;
    expect(JSON.stringify(handWritten)).not.toContain(SECRET);
    const sftpHand = draftFromImported("sftp", "x", { host: "h.example.com", username: "u", password: SECRET, privateKey: SECRET, passphrase: SECRET })!;
    expect(JSON.stringify(sftpHand)).not.toContain(SECRET);

    expect(draftFromImported("gdrive", "d", { clientId: "id", account: "me@example.com" })).toBeNull();
    expect(draftFromImported("onedrive", "o", { clientId: "id", tenant: "consumers" })).toBeNull();
    expect(draftFromImported("ftp", "f", { host: "h" })).toBeNull();
  });

  it("an imported SFTP draft has no confirmed host key; with the file's pin as the saved key, a fetched key that equals it reads 'matches', another one 'differs'", () => {
    const config = { host: "sftp.example.com", port: 22, username: "me", auth: "password", root: "", hostKeySha256: PIN };
    const d = { ...draftFromImported("sftp", "box", config)!, secret: SECRET };
    const pin = importedHostKey(config, d);
    expect(pin).toBe(PIN);
    expect(hostKeyState(d, pin)).toBe("none");
    expect(hostKeyView(d, pin, null, { fromFile: true }).shown).toBe(false);
    const opts = { needSecret: true, savedHostKey: pin, savedFromFile: true };
    expect(validateDraft(d, opts)["hostKey"]).toBe("Fetch the server's host key, compare it and confirm it");

    // The server shows the file's key: it matches, and is still compared and confirmed.
    const same = withHostKey(d, { sha256: PIN, type: "ssh-ed25519" });
    const sameView = hostKeyView(same, pin, { sha256: PIN, notice: "compare it" }, { fromFile: true });
    expect(sameView.state).toBe("matches-saved");
    expect(sameView.isSaved).toBe(true);
    expect(sameView.differs).toBe(false);
    expect(sameView.askConfirm).toBe(true);
    expect(sameView.notice).toBe("compare it");
    expect(validateDraft(same, opts)["hostKey"]).toBe(HOST_KEY_CONFIRM);
    const confirmed = updateSftp(same, { confirmed: true });
    expect(hostKeyState(confirmed, pin)).toBe("confirmed");
    expect(validateDraft(confirmed, opts)).toEqual({});
    // Without fromFile (a pin this deployment saved), the same key needs no confirmation: the option is what differs.
    expect(hostKeyView(same, pin, null).askConfirm).toBe(false);
    expect(validateDraft(same, { needSecret: true, savedHostKey: pin })["hostKey"]).toBeUndefined();

    // Another key: the warning, and the file-specific message until confirmed.
    const other = withHostKey(d, { sha256: OTHER_PIN, type: "ssh-ed25519" });
    const otherView = hostKeyView(other, pin, { sha256: OTHER_PIN, notice: "compare it" }, { fromFile: true });
    expect(otherView.state).toBe("differs-from-saved");
    expect(otherView.differs).toBe(true);
    expect(otherView.askConfirm).toBe(true);
    expect(validateDraft(other, opts)["hostKey"]).toBe(HOST_KEY_DIFFERS_FILE);

    // Another host or port than the file's: its pin is not compared with.
    expect(importedHostKey(config, updateSftp(d, { host: "other.example.com" }))).toBeNull();
    expect(importedHostKey(config, updateSftp(d, { port: "2222" }))).toBeNull();
    expect(importedHostKey(null, d)).toBeNull();
    expect(importedHostKey(config, emptyDraft("s3"))).toBeNull();
  });
});

describe("the notice after save and test", () => {
  it("savedTestNotice: connected is ok, with the note as a sentence", () => {
    expect(savedTestNotice("Backups", { state: "ok" }, "")).toEqual({ text: "Saved “Backups”. Connected.", tone: "ok" });
    expect(savedTestNotice("Backups", { state: "ok", note: "the folder is empty" }, "")).toEqual({
      text: "Saved “Backups”. Connected. The folder is empty.",
      tone: "ok",
    });
    expect(savedTestNotice("Backups", { state: "ok", note: "writes are slow!" }, IMPORT_CHOOSE_AGAIN)).toEqual({
      text: `Saved “Backups”. Connected. Writes are slow! ${IMPORT_CHOOSE_AGAIN}`,
      tone: "ok",
    });
    expect(savedTestNotice("Backups", { state: "ok" }, IMPORT_CHOOSE_AGAIN).text).toBe(`Saved “Backups”. Connected. ${IMPORT_CHOOSE_AGAIN}`);
    expect(fullSentence("  already a sentence. ")).toBe("Already a sentence.");
  });

  it("savedTestNotice: a failed test is warn and keeps today's text", () => {
    expect(savedTestNotice("Backups", { state: "failed", detail: "connection refused" }, "")).toEqual({
      text: "Saved “Backups”, but the connection test failed: connection refused",
      tone: "warn",
    });
    expect(savedTestNotice("Backups", { state: "failed", detail: "connection refused" }, IMPORT_CHOOSE_AGAIN)).toEqual({
      text: `Saved “Backups”, but the connection test failed: connection refused. ${IMPORT_CHOOSE_AGAIN}`,
      tone: "warn",
    });
    // Never the error tone: the remote was saved.
    expect(savedTestNotice("Backups", { state: "failed", detail: "x" }, "").tone).not.toBe("error");
  });
});

describe("Encode special names (name encoding)", () => {
  const saved = (encodeNames?: boolean): PublicRemote => ({
    id: "e1",
    name: "Bucket",
    type: "s3",
    hasSecret: true,
    config: {
      endpoint: "https://objects.example.com",
      region: "us-east-1",
      bucket: "b",
      prefix: "",
      accessKeyId: "AK",
      secretAccessKey: null,
      pathStyle: true,
      fixedPartSize: false,
      ...(encodeNames === undefined ? {} : { encodeNames }),
    },
  });
  /** A complete draft on the Custom preset (no placeholders to fill). */
  const ready = (d: Draft): Draft => {
    const c = selectPreset(d, CUSTOM);
    return { ...c, name: "n", secret: SECRET, s3: { ...c.s3, endpoint: "https://e.example", region: "r", bucket: "b", accessKeyId: "AK" } };
  };

  it("a new S3 remote has the option on", () => {
    expect(emptyDraft("s3").s3.encodeNames).toBe(true);
    for (const preset of presetOptions("s3").map((o) => o.key)) {
      expect(selectPreset(emptyDraft("s3"), preset).s3.encodeNames, preset).toBe(true);
    }
    expect(selectType(emptyDraft("webdav"), "s3").s3.encodeNames).toBe(true);
    expect(OPTION_LABEL).toBe("Encode special names");
  });

  it("a remote without the field loads with it off", () => {
    expect(draftFromRemote(saved()).s3.encodeNames).toBe(false);
    expect(draftFromRemote(saved(false)).s3.encodeNames).toBe(false);
    expect(draftFromRemote(saved(true)).s3.encodeNames).toBe(true);
    expect(draftFromRemote({ ...saved(true), config: null, hasSecret: false }).s3.encodeNames).toBe(false);
  });

  it("toRequest carries encodeNames", () => {
    const fresh = ready(emptyDraft("s3"));
    expect(toRequest(fresh, { keepSecret: false }).config).toMatchObject({ encodeNames: true });
    expect(toRequest({ ...fresh, s3: { ...fresh.s3, encodeNames: false } }, { keepSecret: false }).config).toMatchObject({ encodeNames: false });
    // Editing: only a change is sent; left out, the server keeps the stored value.
    const old = saved();
    const loaded = draftFromRemote(old);
    expect(toRequest(loaded, { keepSecret: true, existing: old }).config).not.toHaveProperty("encodeNames");
    expect(toRequest({ ...loaded, s3: { ...loaded.s3, encodeNames: true } }, { keepSecret: true, existing: old }).config).toMatchObject({
      encodeNames: true,
    });
    const on = saved(true);
    const loadedOn = draftFromRemote(on);
    expect(toRequest(loadedOn, { keepSecret: true, existing: on }).config).not.toHaveProperty("encodeNames");
    expect(toRequest({ ...loadedOn, s3: { ...loadedOn.s3, encodeNames: false } }, { keepSecret: true, existing: on }).config).toMatchObject({
      encodeNames: false,
    });
    // WebDAV and SFTP have no option.
    expect(toRequest(selectType(fresh, "webdav"), { keepSecret: false }).config).not.toHaveProperty("encodeNames");
  });

  it("encodingChange", () => {
    expect(encodingChange(undefined, true)).toBeNull();
    expect(encodingChange(undefined, false)).toBeNull();
    expect(encodingChange(saved(false), true)).toBe("on");
    expect(encodingChange(saved(true), false)).toBe("off");
    expect(encodingChange(saved(true), true)).toBeNull();
    expect(encodingChange(saved(false), false)).toBeNull();
    // A config without the field, or one that cannot be read, counts as off.
    expect(encodingChange(saved(), false)).toBeNull();
    expect(encodingChange(saved(), true)).toBe("on");
    expect(encodingChange({ ...saved(true), config: null }, true)).toBe("on");
    // A connected remote's config carries the field the same way.
    const drive: PublicRemote = { id: "g", name: "D", type: "gdrive", hasSecret: true, config: { clientId: "c", account: "a", encodeNames: true } };
    expect(encodingChange(drive, false)).toBe("off");
  });

  it("validateDraft asks for the confirmation only when the option changes on an existing remote", () => {
    // A new remote: never, on or off.
    const fresh = ready(emptyDraft("s3"));
    expect(validateDraft(fresh, { needSecret: true })).toEqual({});
    expect(validateDraft({ ...fresh, s3: { ...fresh.s3, encodeNames: false } }, { needSecret: true })).toEqual({});
    // Editing without a change: never.
    const old = saved();
    const loaded = draftFromRemote(old);
    expect(validateDraft(loaded, { needSecret: false, existing: old })).toEqual({});
    // Editing with a change: until the box is ticked.
    const changed = { ...loaded, s3: { ...loaded.s3, encodeNames: true } };
    expect(validateDraft(changed, { needSecret: false, existing: old })).toEqual({ encodeNames: ENCODING_CONFIRM_ERROR });
    expect(validateDraft(changed, { needSecret: false, existing: old, encodingConfirmed: false })).toEqual({ encodeNames: ENCODING_CONFIRM_ERROR });
    expect(validateDraft(changed, { needSecret: false, existing: old, encodingConfirmed: true })).toEqual({});
    const on = saved(true);
    const off = { ...draftFromRemote(on), s3: { ...draftFromRemote(on).s3, encodeNames: false } };
    expect(validateDraft(off, { needSecret: false, existing: on })).toHaveProperty("encodeNames");
    expect(ENCODING_CONFIRM_ERROR).toBe("Tick the box to confirm the change to “Encode special names”");
  });

  it("the confirmation says what a change does, per direction", () => {
    for (const change of ["on", "off"] as const) {
      for (const must of [
        "every job that uses this remote",
        "previous versions stay listed",
        "checked again",
        "not copied again",
        "‛",
        "old copies stay at the destination",
        "mirror",
        "refused while a job",
      ]) {
        expect(ENCODING_CONFIRM_TEXT[change], `${change}: ${must}`).toContain(must);
      }
    }
    // On: names the app could not reach are copied; off: they fail again, and nothing is deleted.
    expect(ENCODING_CONFIRM_TEXT.on).toContain("names the app could not reach before are copied");
    expect(ENCODING_CONFIRM_TEXT.off).toContain("fail again");
    expect(ENCODING_CONFIRM_TEXT.off).toContain("nothing is deleted");
    expect(ENCODING_CONFIRM_TEXT.off).not.toContain("could not reach before are copied");
    // Short labels: the long text is the box's hint.
    expect(ENCODING_CONFIRM_LABEL).toEqual({
      on: "I understand what turning “Encode special names” on does",
      off: "I understand what turning “Encode special names” off does",
    });
    expect(Object.keys(ENCODING_HINTS).sort()).toEqual(["gdrive", "onedrive", "s3"]);
    expect(ENCODING_HINTS.s3).toContain("‛");
    expect(ENCODING_HINTS.gdrive).toContain("／");
    expect(ENCODING_HINTS.onedrive).toContain('" * : < > ? \\ |');
  });

  it("draftFromImported takes the file's value, off when absent", () => {
    const config = { endpoint: "https://objects.example.com", region: "us-east-1", bucket: "b", prefix: "", accessKeyId: "AK", pathStyle: true, fixedPartSize: false };
    expect(draftFromImported("s3", "a", { ...config, encodeNames: true })!.s3.encodeNames).toBe(true);
    expect(draftFromImported("s3", "a", { ...config, encodeNames: false })!.s3.encodeNames).toBe(false);
    expect(draftFromImported("s3", "a", config)!.s3.encodeNames).toBe(false);
    expect(draftFromImported("s3", "a", null)!.s3.encodeNames).toBe(false);
    // A new remote: the file's value is sent as it is, with no confirmation.
    const d = { ...draftFromImported("s3", "a", { ...config, encodeNames: true })!, secret: SECRET };
    expect(validateDraft(d, { needSecret: true })).toEqual({});
    expect(toRequest(d, { keepSecret: false }).config).toMatchObject({ encodeNames: true });
  });
});

describe("SFTP host key type, size and the strongest key (plan 2026-12-15)", () => {
  const PIN = `SHA256:${"E".repeat(43)}`;
  const OTHER_PIN = `SHA256:${"F".repeat(43)}`;
  const NOTICE = { sha256: OTHER_PIN, notice: "Compare this fingerprint with the server's real one…" };

  const stored = (patch: Record<string, unknown> = {}): PublicRemote => ({
    id: "t1",
    name: "box",
    type: "sftp",
    hasSecret: true,
    config: {
      host: "sftp.example.com",
      port: 22,
      username: "me",
      auth: "password",
      password: null,
      privateKey: null,
      passphrase: null,
      root: "",
      hostKeySha256: PIN,
      ...patch,
    },
  });

  /** A new SFTP draft for sftp.example.com:22 with a password. */
  const fresh = (): Draft => updateSftp({ ...emptyDraft("sftp"), name: "box", secret: SECRET }, { host: "sftp.example.com", username: "me" });

  it("a fetched key's type is sent with the pin; a type outside the five is not (M3)", () => {
    const d = updateSftp(withHostKey(fresh(), { sha256: PIN, type: "ecdsa-sha2-nistp384" }), { confirmed: true });
    expect(toRequest(d, { keepSecret: false }).config).toMatchObject({ hostKeySha256: PIN, hostKeyType: "ecdsa-sha2-nistp384" });
    for (const type of ["unknown", "ssh-dss", "rsa-sha2-512", ""]) {
      const odd = updateSftp(withHostKey(fresh(), { sha256: PIN, type }), { confirmed: true });
      expect(toRequest(odd, { keepSecret: false }).config, type).not.toHaveProperty("hostKeyType");
    }
  });

  it("a draft loaded from a remote with a type sends it back unchanged with no fetch; one without a type sends none", () => {
    const typed = stored({ hostKeyType: "ssh-rsa" });
    const d = draftFromRemote(typed);
    expect(d.sftp).toMatchObject({ hostKey: PIN, hostKeyType: "ssh-rsa", hostKeyBits: 0, strongest: false, confirmed: true });
    expect(toRequest(d, { keepSecret: true }).config).toMatchObject({ hostKeySha256: PIN, hostKeyType: "ssh-rsa" });
    // Editing other fields keeps it.
    expect(toRequest(updateSftp(d, { folder: "x", username: "you" }), { keepSecret: false }).config).toMatchObject({ hostKeyType: "ssh-rsa" });

    const untyped = draftFromRemote(stored());
    expect(untyped.sftp.hostKeyType).toBe("");
    expect(toRequest(untyped, { keepSecret: true }).config).not.toHaveProperty("hostKeyType");
    // A stored value that is not a host-key type loads as none.
    expect(draftFromRemote(stored({ hostKeyType: "ssh-dss" })).sftp.hostKeyType).toBe("");
  });

  it("savedHostKeyType and importedHostKeyType follow savedHostKey / importedHostKey; \"\" for no type or any value that is not one of the five (R2)", () => {
    const d = draftFromRemote(stored({ hostKeyType: "ssh-ed25519" }));
    expect(savedHostKeyType(stored({ hostKeyType: "ssh-ed25519" }), d)).toBe("ssh-ed25519");
    expect(savedHostKeyType(stored(), d)).toBe("");
    expect(savedHostKeyType(undefined, d)).toBeNull();
    expect(savedHostKeyType(stored({ hostKeyType: "ssh-ed25519" }), updateSftp(d, { host: "other.example.com" }))).toBeNull();
    expect(savedHostKeyType(stored({ hostKeyType: "ssh-ed25519" }), updateSftp(d, { port: "2222" }))).toBeNull();
    expect(savedHostKeyType(stored({ hostKeyType: "ssh-ed25519", hostKeySha256: "" }), d)).toBeNull();

    const config = { host: "sftp.example.com", port: 22, username: "me", auth: "password", root: "", hostKeySha256: PIN };
    const imported = draftFromImported("sftp", "box", { ...config, hostKeyType: "ssh-rsa" })!;
    expect(importedHostKeyType({ ...config, hostKeyType: "ssh-rsa" }, imported)).toBe("ssh-rsa");
    expect(importedHostKeyType(config, imported)).toBe("");
    for (const odd of ["ssh-dss", 7, true, null, "constructor"]) {
      expect(importedHostKeyType({ ...config, hostKeyType: odd }, imported), String(odd)).toBe("");
      expect(savedHostKeyType(stored({ hostKeyType: odd }), d), String(odd)).toBe("");
    }
    expect(importedHostKeyType(null, imported)).toBeNull();
    expect(importedHostKeyType({ ...config, hostKeyType: "ssh-rsa" }, updateSftp(imported, { host: "other.example.com" }))).toBeNull();
    expect(importedHostKeyType({ ...config, hostKeyType: "ssh-rsa" }, emptyDraft("s3"))).toBeNull();
  });

  it("an import takes neither the pin nor the type (I2); after a fetch the draft holds the fetched type", () => {
    const config = { host: "sftp.example.com", port: 22, username: "me", auth: "password", root: "", hostKeySha256: PIN, hostKeyType: "ssh-rsa" };
    const d = draftFromImported("sftp", "box", config)!;
    expect(d.sftp).toMatchObject({ hostKey: "", hostKeyType: "", hostKeyBits: 0, strongest: false, hostKeyFor: "", confirmed: false });
    const fetched = withHostKey(d, { sha256: PIN, type: "ssh-rsa", bits: 4096 });
    expect(fetched.sftp).toMatchObject({ hostKey: PIN, hostKeyType: "ssh-rsa", hostKeyBits: 4096 });
  });

  it("keepSavedHostKey restores the saved type and clears the size and the strongest mark; a host change clears type, size and mark with the pin", () => {
    const remote = stored({ hostKeyType: "ssh-ed25519" });
    const d = draftFromRemote(remote);
    const strongest = withHostKey(d, { sha256: OTHER_PIN, type: "ssh-rsa", bits: 3072 }, { strongest: true });
    expect(strongest.sftp).toMatchObject({ hostKey: OTHER_PIN, hostKeyType: "ssh-rsa", hostKeyBits: 3072, strongest: true, confirmed: false });
    const kept = keepSavedHostKey(strongest, PIN, savedHostKeyType(remote, strongest) ?? "");
    expect(kept.sftp).toMatchObject({ hostKey: PIN, hostKeyType: "ssh-ed25519", hostKeyBits: 0, strongest: false, confirmed: true });
    expect(toRequest(kept, { keepSecret: true }).config).toMatchObject({ hostKeySha256: PIN, hostKeyType: "ssh-ed25519" });
    // A pin without a type comes back without one; a value outside the five is not taken.
    expect(keepSavedHostKey(strongest, PIN, "").sftp.hostKeyType).toBe("");
    expect(keepSavedHostKey(strongest, PIN, "ssh-dss").sftp.hostKeyType).toBe("");

    const moved = updateSftp(strongest, { host: "other.example.com" });
    expect(moved.sftp).toMatchObject({ hostKey: "", hostKeyType: "", hostKeyBits: 0, strongest: false, hostKeyFor: "", confirmed: false });
    // Any other fetch clears the mark; a confirmation tick keeps it.
    expect(withHostKey(strongest, { sha256: OTHER_PIN, type: "ssh-rsa" }).sftp.strongest).toBe(false);
    expect(updateSftp(strongest, { confirmed: true }).sftp.strongest).toBe(true);
    // applyFetchedHostKey passes the mark and the size through, and still drops a late answer.
    const address = sftpAddress("sftp.example.com", "22");
    expect(applyFetchedHostKey(d, { sha256: OTHER_PIN, type: "ssh-rsa", bits: 2048 }, address, { strongest: true }).sftp).toMatchObject({
      strongest: true,
      hostKeyBits: 2048,
    });
    const elsewhere = updateSftp(d, { host: "b.example.com" });
    expect(applyFetchedHostKey(elsewhere, { sha256: OTHER_PIN, type: "ssh-rsa" }, address, { strongest: true })).toBe(elsewhere);
  });

  it("hostKeyView: a different key is the danger warning unless it came from the strongest fetch with another type than the saved one (Ruling 6, R1, R3)", () => {
    const view = (savedType: string, fetchedType: string, strongest: boolean, fromFile = false) => {
      const d = withHostKey(draftFromRemote(stored({ hostKeyType: savedType })), { sha256: OTHER_PIN, type: fetchedType }, { strongest });
      return hostKeyView(d, PIN, NOTICE, { fromFile, savedType });
    };
    // An ordinary fetch: the warning.
    expect(view("ssh-ed25519", "ssh-rsa", false)).toMatchObject({ differs: true, otherKey: false, offerKeep: true, askConfirm: true, notice: NOTICE.notice });
    // The strongest fetch, another type than the saved one: neutral, with the API's notice.
    expect(view("ssh-ed25519", "ssh-rsa", true)).toMatchObject({
      state: "differs-from-saved",
      differs: false,
      otherKey: true,
      offerKeep: true,
      askConfirm: true,
      notice: NOTICE.notice,
    });
    // The strongest fetch, the saved type with another fingerprint: always the warning.
    expect(view("ssh-rsa", "ssh-rsa", true)).toMatchObject({ differs: true, otherKey: false });
    // A pin saved without a type: neutral after the strongest fetch.
    expect(view("", "ssh-rsa", true)).toMatchObject({ differs: false, otherKey: true });
    // A settings file's pin: neutral, still asks for confirmation, never offers "Keep the saved key".
    expect(view("ssh-ed25519", "ssh-rsa", true, true)).toMatchObject({ otherKey: true, differs: false, askConfirm: true, offerKeep: false });
    expect(view("ssh-ed25519", "ssh-rsa", false, true)).toMatchObject({ differs: true, otherKey: false, askConfirm: true, offerKeep: false });
    // Ticked: still flagged as what it is.
    const ticked = updateSftp(withHostKey(draftFromRemote(stored({ hostKeyType: "ssh-ed25519" })), { sha256: OTHER_PIN, type: "ssh-rsa" }, { strongest: true }), {
      confirmed: true,
    });
    expect(hostKeyView(ticked, PIN, null, { savedType: "ssh-ed25519" })).toMatchObject({ state: "confirmed", otherKey: true, differs: false });

    // A key equal to the saved pin matches, whichever fetch brought it.
    for (const strongest of [false, true]) {
      const same = withHostKey(draftFromRemote(stored({ hostKeyType: "ssh-ed25519" })), { sha256: PIN, type: "ssh-ed25519" }, { strongest });
      expect(hostKeyView(same, PIN, { sha256: PIN, notice: "n" }, { savedType: "ssh-ed25519" }), String(strongest)).toMatchObject({
        state: "matches-saved",
        isSaved: true,
        differs: false,
        otherKey: false,
        offerKeep: false,
      });
    }
  });

  it("validateDraft: an unconfirmed otherKey is HOST_KEY_CONFIRM; an unconfirmed difference is still HOST_KEY_DIFFERS / HOST_KEY_DIFFERS_FILE (R1)", () => {
    const remote = stored({ hostKeyType: "ssh-ed25519" });
    const base = { ...draftFromRemote(remote), secret: SECRET };
    const errorsOf = (d: Draft, fromFile = false) =>
      validateDraft(d, { needSecret: true, savedHostKey: PIN, savedHostKeyType: "ssh-ed25519", savedFromFile: fromFile })["hostKey"];
    const other = withHostKey(base, { sha256: OTHER_PIN, type: "ssh-rsa" }, { strongest: true });
    expect(errorsOf(other)).toBe(HOST_KEY_CONFIRM);
    expect(errorsOf(other, true)).toBe(HOST_KEY_CONFIRM);
    expect(errorsOf(updateSftp(other, { confirmed: true }))).toBeUndefined();
    const sameType = withHostKey(base, { sha256: OTHER_PIN, type: "ssh-ed25519" }, { strongest: true });
    expect(errorsOf(sameType)).toBe(HOST_KEY_DIFFERS);
    expect(errorsOf(sameType, true)).toBe(HOST_KEY_DIFFERS_FILE);
    const ordinary = withHostKey(base, { sha256: OTHER_PIN, type: "ssh-rsa" });
    expect(errorsOf(ordinary)).toBe(HOST_KEY_DIFFERS);
    expect(errorsOf(ordinary, true)).toBe(HOST_KEY_DIFFERS_FILE);
  });

  it("withHostKey keeps an RSA key's size; weakRsa is true from 1 to 2047 bits, false at 2048 and above and when the size is unknown (m1)", () => {
    const at = (type: string, bits?: number) =>
      hostKeyView(withHostKey(fresh(), { sha256: PIN, type, ...(bits === undefined ? {} : { bits }) }), null, null).weakRsa;
    expect(withHostKey(fresh(), { sha256: PIN, type: "ssh-rsa", bits: 1024 }).sftp.hostKeyBits).toBe(1024);
    expect(withHostKey(fresh(), { sha256: PIN, type: "ssh-rsa" }).sftp.hostKeyBits).toBe(0);
    expect(at("ssh-rsa", 1)).toBe(true);
    expect(at("ssh-rsa", 1024)).toBe(true);
    expect(at("ssh-rsa", 2047)).toBe(true);
    expect(at("ssh-rsa", 2048)).toBe(false);
    expect(at("ssh-rsa", 4096)).toBe(false);
    expect(at("ssh-rsa")).toBe(false);
    expect(at("ssh-rsa", 0)).toBe(false);
    expect(at("ecdsa-sha2-nistp384", 1024)).toBe(false);
    expect(weakRsaText(1024)).toBe(
      "This RSA host key has only 1024 bits; keys under 2048 bits are weak. Ask the server's administrator for a larger key, or use it at your own risk.",
    );
  });

  it("the panel's texts: the type line, the key file to compare with, the neutral text, the strongest-key hint, the private-key hint", () => {
    expect(hostKeyTypeLine({ hostKeyType: "ssh-rsa", hostKeyBits: 3072 })).toBe("ssh-rsa (3072 bits)");
    expect(hostKeyTypeLine({ hostKeyType: "ssh-rsa", hostKeyBits: 0 })).toBe("ssh-rsa");
    expect(hostKeyTypeLine({ hostKeyType: "ecdsa-sha2-nistp384", hostKeyBits: 0 })).toBe("ecdsa-sha2-nistp384");
    expect(hostKeyTypeLine({ hostKeyType: "", hostKeyBits: 0 })).toBe("Saved host key");
    expect(hostKeyFileOf("ssh-ed25519")).toBe("/etc/ssh/ssh_host_ed25519_key.pub");
    expect(hostKeyFileOf("ssh-rsa")).toBe("/etc/ssh/ssh_host_rsa_key.pub");
    for (const ecdsa of ["ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521"]) {
      expect(hostKeyFileOf(ecdsa), ecdsa).toBe("/etc/ssh/ssh_host_ecdsa_key.pub");
    }
    expect(hostKeyFileOf("")).toBeNull();
    expect(hostKeyFileOf("unknown")).toBeNull();
    expect(otherKeyText("ssh-rsa", false)).toBe(
      "The answer shows an ssh-rsa key, which is not the key saved with this remote. Confirming replaces the saved key, and the password or key you type is sent to whoever holds this one. Confirm only after you compared it with the server's own key.",
    );
    expect(otherKeyText("ssh-rsa", true)).toBe(
      "The answer shows an ssh-rsa key, which is not the key named in the settings file. Confirming replaces the saved key, and the password or key you type is sent to whoever holds this one. Confirm only after you compared it with the server's own key.",
    );
    // Never claims the key is the server's.
    for (const fromFile of [false, true]) expect(otherKeyText("ssh-rsa", fromFile)).not.toMatch(/server's (key|strongest)/);
    expect(STRONGEST_KEY_HINT).toBe(
      "A server can hold one key of each type. This asks for an ECDSA P-521 or P-384 key first, then RSA, and shows the answer for you to compare.",
    );
    expect(SFTP_KEY_HINT).toBe(
      "Paste the whole key file, BEGIN and END lines included. ECDSA P-384 or P-521 and RSA 4096 are the ones to prefer; ed25519, ECDSA P-256 and RSA 2048+ work too.",
    );
  });

  it("the API's hostKeyType error is shown on the host key", () => {
    const err = new ApiFailure(400, "invalid_config", "HostKeyType is not a host key type — fetch the server's host key again");
    expect(fieldOfError(err, "sftp")).toBe("hostKey");
  });

  // Ruling 9 (Revision 4): a key an ordinary fetch returned is never neutral.
  const R_PIN = `SHA256:${"G".repeat(43)}`;
  const ordinary = (d: Draft, sha256: string, type: string) => withHostKey(d, { sha256, type });
  const strongestFetch = (d: Draft, sha256: string, type: string) => withHostKey(d, { sha256, type }, { strongest: true });
  const viewOf = (d: Draft, savedType: string, fromFile = false) => hostKeyView(d, PIN, null, { savedType, fromFile });
  const hostKeyError = (d: Draft, savedType: string, fromFile = false) =>
    validateDraft({ ...d, secret: SECRET }, { needSecret: true, savedHostKey: PIN, savedHostKeyType: savedType, savedFromFile: fromFile })["hostKey"];

  it("a key an ordinary fetch warned about stays a warning when the strongest fetch shows it again", () => {
    for (const savedType of ["ssh-ed25519", ""]) {
      const loaded = draftFromRemote(stored(savedType === "" ? {} : { hostKeyType: savedType }));
      const warned = ordinary(loaded, OTHER_PIN, "ssh-rsa");
      expect(viewOf(warned, savedType), savedType).toMatchObject({ differs: true, otherKey: false, offerKeep: true });
      const again = strongestFetch(warned, OTHER_PIN, "ssh-rsa");
      expect(again.sftp.strongest).toBe(true);
      expect(viewOf(again, savedType), savedType).toMatchObject({ differs: true, otherKey: false, offerKeep: true });
      expect(hostKeyError(again, savedType), savedType).toBe(HOST_KEY_DIFFERS);
      // A settings file's pin: the file's message, and never "Keep the saved key".
      expect(viewOf(again, savedType, true), savedType).toMatchObject({ differs: true, otherKey: false, offerKeep: false });
      expect(hostKeyError(again, savedType, true), savedType).toBe(HOST_KEY_DIFFERS_FILE);
    }
  });

  it("a strongest key of another type is neutral only when no ordinary fetch ran for this address (Ruling 10)", () => {
    const loaded = draftFromRemote(stored({ hostKeyType: "ssh-ed25519" }));
    const d = strongestFetch(loaded, R_PIN, "ecdsa-sha2-nistp384");
    expect(viewOf(d, "ssh-ed25519")).toMatchObject({ otherKey: true, differs: false, strongestChanged: false });
    expect(hostKeyError(d, "ssh-ed25519")).toBe(HOST_KEY_CONFIRM);
  });

  // Ruling 10 (audit B L1): the two fetches differ on the wire, so the strongest one is compared with the ordinary one.
  it("an ordinary fetch returned K1, the strongest fetch returns K2 of another type: the danger warning with its extra sentence", () => {
    for (const savedType of ["ssh-ed25519", ""]) {
      const loaded = draftFromRemote(stored(savedType === "" ? {} : { hostKeyType: savedType }));
      // K1 is the pin ("Matches the saved key"), or another key (already the warning).
      for (const k1 of [PIN, OTHER_PIN]) {
        const first = ordinary(loaded, k1, "ssh-ed25519");
        expect(viewOf(first, savedType).strongestChanged, `${savedType} ${k1}`).toBe(false);
        const k2 = strongestFetch(first, R_PIN, "ecdsa-sha2-nistp384");
        const what = `${savedType} ${k1}`;
        expect(viewOf(k2, savedType), what).toMatchObject({
          state: "differs-from-saved",
          differs: true,
          otherKey: false,
          strongestChanged: true,
          offerKeep: true,
          askConfirm: true,
        });
        expect(hostKeyError(k2, savedType), what).toBe(HOST_KEY_DIFFERS);
        // A settings file's pin: the file's message, and never "Keep the saved key".
        expect(viewOf(k2, savedType, true), what).toMatchObject({ differs: true, otherKey: false, strongestChanged: true, offerKeep: false });
        expect(hostKeyError(k2, savedType, true), what).toBe(HOST_KEY_DIFFERS_FILE);
        // The confirmation tick and the secret typed again are still required to save it.
        const ticked = updateSftp(k2, { confirmed: true });
        expect(viewOf(ticked, savedType), what).toMatchObject({ state: "confirmed", differs: true, strongestChanged: true });
        expect(hostKeyError(ticked, savedType), what).toBeUndefined();
        expect(
          validateDraft(ticked, { needSecret: true, moved: "server", savedHostKey: PIN, savedHostKeyType: savedType })["secret"],
          what,
        ).toBe(SECRET_AGAIN);
      }
    }
  });

  it("an ordinary fetch returned K1, the strongest fetch returns the same K1: what it showed without the strongest fetch", () => {
    const loaded = draftFromRemote(stored({ hostKeyType: "ssh-ed25519" }));
    // K1 is the pin: "Matches the saved key".
    const same = strongestFetch(ordinary(loaded, PIN, "ssh-ed25519"), PIN, "ssh-ed25519");
    expect(viewOf(same, "ssh-ed25519")).toMatchObject({
      state: "matches-saved",
      differs: false,
      otherKey: false,
      strongestChanged: false,
      offerKeep: false,
    });
    expect(hostKeyError(same, "ssh-ed25519")).toBeUndefined();
    // K1 is another key: the warning of Ruling 9, without the extra sentence.
    const warned = strongestFetch(ordinary(loaded, OTHER_PIN, "ssh-rsa"), OTHER_PIN, "ssh-rsa");
    expect(viewOf(warned, "ssh-ed25519")).toMatchObject({ differs: true, otherKey: false, strongestChanged: false, offerKeep: true });
    expect(hostKeyError(warned, "ssh-ed25519")).toBe(HOST_KEY_DIFFERS);
  });

  it("a key once shown with the warning keeps it, whatever comes after on this address", () => {
    const loaded = draftFromRemote(stored({ hostKeyType: "ssh-ed25519" }));
    // Q flagged by an ordinary fetch, then by the strongest fetch after an ordinary one (Ruling 10).
    const flaggedQ = ordinary(loaded, OTHER_PIN, "ssh-rsa");
    const flaggedR = strongestFetch(ordinary(loaded, PIN, "ssh-ed25519"), R_PIN, "ecdsa-sha2-nistp384");
    for (const [key, type, start] of [
      [OTHER_PIN, "ssh-rsa", flaggedQ],
      [R_PIN, "ecdsa-sha2-nistp384", flaggedR],
    ] as const) {
      expect(viewOf(start, "ssh-ed25519"), key).toMatchObject({ differs: true, otherKey: false });
      const after: Array<[string, Draft]> = [
        ["the strongest fetch again", strongestFetch(start, key, type)],
        ["keep the saved key", keepSavedHostKey(start, PIN, "ssh-ed25519")],
        ["an ordinary fetch of the pin", ordinary(start, PIN, "ssh-ed25519")],
        ["a strongest fetch of the pin", strongestFetch(start, PIN, "ssh-ed25519")],
        ["a strongest fetch of a third key", strongestFetch(start, `SHA256:${"H".repeat(43)}`, "ecdsa-sha2-nistp521")],
        ["ticked", updateSftp(start, { confirmed: true })],
        ["unticked", updateSftp(updateSftp(start, { confirmed: true }), { confirmed: false })],
      ];
      for (const [what, d] of after) {
        const again = strongestFetch(d, key, type);
        expect(viewOf(again, "ssh-ed25519"), `${key} ${what}`).toMatchObject({ differs: true, otherKey: false });
        expect(hostKeyError(again, "ssh-ed25519"), `${key} ${what}`).toBe(HOST_KEY_DIFFERS);
      }
    }
  });

  it("only an ordinary fetch's keys are remembered; after one, every strongest key that is not the pin is the warning", () => {
    const loaded = draftFromRemote(stored({ hostKeyType: "ssh-ed25519" }));
    const q = ordinary(loaded, OTHER_PIN, "ssh-rsa");
    expect(viewOf(q, "ssh-ed25519")).toMatchObject({ differs: true, otherKey: false, strongestChanged: false });
    const r = strongestFetch(q, R_PIN, "ecdsa-sha2-nistp384");
    expect(r.sftp.ordinaryKeys).toEqual([OTHER_PIN]);
    expect(viewOf(r, "ssh-ed25519")).toMatchObject({ differs: true, otherKey: false, strongestChanged: true });
    const qAgain = strongestFetch(r, OTHER_PIN, "ssh-rsa");
    expect(viewOf(qAgain, "ssh-ed25519")).toMatchObject({ differs: true, otherKey: false, strongestChanged: false });
  });

  it("STRONGEST_CHANGED_TEXT, verbatim", () => {
    expect(STRONGEST_CHANGED_TEXT).toBe(
      "The server answered with a different key than it did a moment ago. Compare this fingerprint with the server's own before you save.",
    );
  });

  it("the memory survives everything but a new address", () => {
    const loaded = draftFromRemote(stored({ hostKeyType: "ssh-ed25519" }));
    const warned = ordinary(loaded, OTHER_PIN, "ssh-rsa");
    expect(warned.sftp.ordinaryKeys).toEqual([OTHER_PIN]);
    const after: Array<[string, Draft]> = [
      ["keep the saved key", keepSavedHostKey(warned, PIN, "ssh-ed25519")],
      ["an ordinary fetch of the pin", ordinary(warned, PIN, "ssh-ed25519")],
      ["a strongest fetch of another key", strongestFetch(warned, R_PIN, "ecdsa-sha2-nistp384")],
      ["ticked", updateSftp(warned, { confirmed: true })],
      ["unticked", updateSftp(updateSftp(warned, { confirmed: true }), { confirmed: false })],
    ];
    for (const [what, d] of after) {
      expect(d.sftp.ordinaryKeys, what).toContain(OTHER_PIN);
      expect(viewOf(strongestFetch(d, OTHER_PIN, "ssh-rsa"), "ssh-ed25519"), what).toMatchObject({ differs: true, otherKey: false });
    }
    // The pin itself may sit in the list: it still reads "matches".
    const pinListed = ordinary(warned, PIN, "ssh-ed25519");
    expect(pinListed.sftp.ordinaryKeys).toEqual([OTHER_PIN, PIN]);
    expect(viewOf(pinListed, "ssh-ed25519")).toMatchObject({ state: "matches-saved", differs: false, otherKey: false });
    // The same key fetched twice is listed once.
    expect(ordinary(warned, OTHER_PIN, "ssh-rsa").sftp.ordinaryKeys).toEqual([OTHER_PIN]);
  });

  it("it is per address", () => {
    const loaded = draftFromRemote(stored({ hostKeyType: "ssh-ed25519" }));
    const warned = ordinary(loaded, OTHER_PIN, "ssh-rsa");
    for (const change of [{ host: "other.example.com" }, { port: "2222" }]) {
      const moved = updateSftp(warned, change);
      expect(moved.sftp.ordinaryKeys, JSON.stringify(change)).toEqual([]);
      // Back on the first address: nothing warned about there any more.
      const back = updateSftp(moved, { host: "sftp.example.com", port: "22" });
      expect(viewOf(strongestFetch(back, OTHER_PIN, "ssh-rsa"), "ssh-ed25519"), JSON.stringify(change)).toMatchObject({
        otherKey: true,
        differs: false,
        strongestChanged: false,
      });
    }
    // A late answer for another address records nothing.
    const elsewhere = updateSftp(loaded, { host: "b.example.com" });
    const late = applyFetchedHostKey(elsewhere, { sha256: OTHER_PIN, type: "ssh-rsa" }, sftpAddress("sftp.example.com", "22"));
    expect(late).toBe(elsewhere);
    expect(late.sftp.ordinaryKeys).toEqual([]);
  });

  it("a new draft starts empty, and toRequest never sends the list", () => {
    expect(emptyDraft("sftp").sftp.ordinaryKeys).toEqual([]);
    expect(draftFromRemote(stored({ hostKeyType: "ssh-ed25519" })).sftp.ordinaryKeys).toEqual([]);
    const config = { host: "sftp.example.com", port: 22, username: "me", auth: "password", root: "", hostKeySha256: PIN };
    expect(draftFromImported("sftp", "box", config)!.sftp.ordinaryKeys).toEqual([]);
    const warned = updateSftp(ordinary(fresh(), PIN, "ssh-ed25519"), { confirmed: true });
    expect(warned.sftp.ordinaryKeys).toEqual([PIN]);
    expect(toRequest(warned, { keepSecret: false }).config).not.toHaveProperty("ordinaryKeys");
  });

  // Ruling 10, a failed ordinary fetch (owner 2026-12-16): the start is recorded, so a dropped ordinary fetch still counts.
  const ADDRESS = sftpAddress("sftp.example.com", "22");
  /** An ordinary fetch started for this address that failed: only the start is recorded. */
  const failedOrdinary = (d: Draft) => withOrdinaryFetchStarted(d, ADDRESS);

  it("an ordinary fetch that failed, then a strongest key K2 that is not the pin: the danger warning with the no-answer sentence", () => {
    for (const savedType of ["ssh-ed25519", ""]) {
      const loaded = draftFromRemote(stored(savedType === "" ? {} : { hostKeyType: savedType }));
      const failed = failedOrdinary(loaded);
      expect(failed.sftp, savedType).toMatchObject({ ordinaryFetchStarted: true, ordinaryKeys: [], hostKey: PIN, confirmed: true });
      // Nothing else changes on screen: the saved pin stays as it was.
      expect(viewOf(failed, savedType), savedType).toMatchObject({
        state: "confirmed",
        isSaved: true,
        differs: false,
        strongestChanged: false,
        strongestNoAnswer: false,
      });
      for (const [k2, type] of [
        [R_PIN, "ecdsa-sha2-nistp384"],
        [OTHER_PIN, "ssh-ed25519"],
      ] as const) {
        const d = strongestFetch(failed, k2, type);
        const what = `${savedType} ${type}`;
        expect(viewOf(d, savedType), what).toMatchObject({
          state: "differs-from-saved",
          differs: true,
          otherKey: false,
          strongestChanged: false,
          strongestNoAnswer: true,
          offerKeep: true,
          askConfirm: true,
        });
        expect(hostKeyError(d, savedType), what).toBe(HOST_KEY_DIFFERS);
        expect(viewOf(d, savedType, true), what).toMatchObject({
          differs: true,
          otherKey: false,
          strongestChanged: false,
          strongestNoAnswer: true,
          offerKeep: false,
        });
        expect(hostKeyError(d, savedType, true), what).toBe(HOST_KEY_DIFFERS_FILE);
        // The confirmation tick and the secret typed again are still required to save it.
        const ticked = updateSftp(d, { confirmed: true });
        expect(hostKeyError(ticked, savedType), what).toBeUndefined();
        expect(validateDraft(ticked, { needSecret: true, moved: "server", savedHostKey: PIN, savedHostKeyType: savedType })["secret"], what).toBe(
          SECRET_AGAIN,
        );
      }
    }
    // Without the failed fetch the same answer is neutral (known limit, path 1).
    const loaded = draftFromRemote(stored({ hostKeyType: "ssh-ed25519" }));
    expect(viewOf(strongestFetch(loaded, R_PIN, "ecdsa-sha2-nistp384"), "ssh-ed25519")).toMatchObject({ otherKey: true, differs: false });
  });

  it("STRONGEST_NO_ANSWER_TEXT and its settings-file variant, verbatim", () => {
    expect(STRONGEST_NO_ANSWER_TEXT).toBe(
      "The ordinary check a moment ago got no answer from the server, and this key is not the saved one. Compare this fingerprint with the server's own before you save.",
    );
    expect(STRONGEST_NO_ANSWER_FILE_TEXT).toBe(
      "The ordinary check a moment ago got no answer from the server, and this key is not the one named in the settings file. Compare this fingerprint with the server's own before you save.",
    );
    expect(strongestNoAnswerText(false)).toBe(STRONGEST_NO_ANSWER_TEXT);
    expect(strongestNoAnswerText(true)).toBe(STRONGEST_NO_ANSWER_FILE_TEXT);
  });

  // Reverse order (Minor 5): a strongest K2 under the neutral text, then "Fetch again" starts an ordinary fetch.
  it("a strongest K2 on screen, then an ordinary fetch starts: no no-answer sentence while it runs, the sentence once it failed", () => {
    for (const fromFile of [false, true]) {
      const loaded = draftFromRemote(stored({ hostKeyType: "ssh-ed25519" }));
      const k2 = strongestFetch(loaded, R_PIN, "ecdsa-sha2-nistp384");
      expect(viewOf(k2, "ssh-ed25519", fromFile), String(fromFile)).toMatchObject({ otherKey: true, differs: false });
      const started = failedOrdinary(k2);
      const during = hostKeyView(started, PIN, null, { savedType: "ssh-ed25519", fromFile, fetching: true });
      expect(during, String(fromFile)).toMatchObject({ differs: true, otherKey: false, strongestChanged: false, strongestNoAnswer: false });
      const after = hostKeyView(started, PIN, null, { savedType: "ssh-ed25519", fromFile, fetching: false });
      expect(after, String(fromFile)).toMatchObject({ differs: true, otherKey: false, strongestChanged: false, strongestNoAnswer: true });
      expect(viewOf(started, "ssh-ed25519", fromFile), String(fromFile)).toMatchObject({ strongestNoAnswer: true });
      expect(hostKeyError(started, "ssh-ed25519", fromFile), String(fromFile)).toBe(fromFile ? HOST_KEY_DIFFERS_FILE : HOST_KEY_DIFFERS);
    }
  });

  it("a tick given under the neutral text does not carry over when an ordinary fetch starts (owner 2026-12-16)", () => {
    for (const fromFile of [false, true]) {
      const loaded = draftFromRemote(stored({ hostKeyType: "ssh-ed25519" }));
      const k2 = strongestFetch(loaded, R_PIN, "ecdsa-sha2-nistp384");
      // Ticked and unticked, before the flag: the flag leaves it unticked, so the warning's error is back.
      for (const [what, before] of [
        ["ticked", updateSftp(k2, { confirmed: true })],
        ["unticked", k2],
      ] as const) {
        const label = `${what} ${fromFile}`;
        if (what === "ticked") expect(hostKeyError(before, "ssh-ed25519", fromFile), label).toBeUndefined();
        const started = failedOrdinary(before);
        expect(started.sftp, label).toMatchObject({ ordinaryFetchStarted: true, confirmed: false });
        expect(viewOf(started, "ssh-ed25519", fromFile), label).toMatchObject({ state: "differs-from-saved", differs: true, strongestNoAnswer: true });
        expect(hostKeyError(started, "ssh-ed25519", fromFile), label).toBe(fromFile ? HOST_KEY_DIFFERS_FILE : HOST_KEY_DIFFERS);
      }
      // Forward order: the flag first, then K2; a tick given under the warning stays.
      const warned = updateSftp(strongestFetch(failedOrdinary(loaded), R_PIN, "ecdsa-sha2-nistp384"), { confirmed: true });
      expect(viewOf(warned, "ssh-ed25519", fromFile), String(fromFile)).toMatchObject({ state: "confirmed", differs: true, strongestNoAnswer: true });
      expect(hostKeyError(warned, "ssh-ed25519", fromFile), String(fromFile)).toBeUndefined();
    }
    // No strongest key on screen: the saved pin keeps its confirmation.
    const loaded = draftFromRemote(stored({ hostKeyType: "ssh-ed25519" }));
    expect(failedOrdinary(loaded).sftp.confirmed).toBe(true);
  });

  it("an ordinary fetch that returned K1, then a strongest K2: STRONGEST_CHANGED_TEXT, with or without a failed fetch before; never both texts", () => {
    for (const savedType of ["ssh-ed25519", ""]) {
      const loaded = draftFromRemote(stored(savedType === "" ? {} : { hostKeyType: savedType }));
      for (const [start, before] of [
        ["no failed fetch", loaded],
        ["a failed fetch first", failedOrdinary(loaded)],
      ] as const) {
        for (const k1 of [PIN, OTHER_PIN]) {
          const d = strongestFetch(ordinary(before, k1, "ssh-ed25519"), R_PIN, "ecdsa-sha2-nistp384");
          const what = `${savedType} ${start} ${k1}`;
          expect(viewOf(d, savedType), what).toMatchObject({ differs: true, otherKey: false, strongestChanged: true, strongestNoAnswer: false });
          expect(viewOf(d, savedType, true), what).toMatchObject({ differs: true, strongestChanged: true, strongestNoAnswer: false });
        }
      }
    }
    // Never both, whatever the sequence.
    const loaded = draftFromRemote(stored({ hostKeyType: "ssh-ed25519" }));
    const drafts: Draft[] = [];
    for (const before of [loaded, failedOrdinary(loaded), ordinary(loaded, OTHER_PIN, "ssh-rsa"), ordinary(failedOrdinary(loaded), PIN, "ssh-ed25519")]) {
      for (const [k, type] of [
        [PIN, "ssh-ed25519"],
        [OTHER_PIN, "ssh-rsa"],
        [R_PIN, "ecdsa-sha2-nistp384"],
      ] as const) {
        drafts.push(strongestFetch(before, k, type), ordinary(before, k, type), updateSftp(strongestFetch(before, k, type), { confirmed: true }));
      }
    }
    for (const d of drafts) {
      for (const fromFile of [false, true]) {
        const v = viewOf(d, "ssh-ed25519", fromFile);
        expect(v.strongestChanged && v.strongestNoAnswer, `${d.sftp.hostKey} ${fromFile}`).toBe(false);
      }
    }
  });

  it("an ordinary fetch that failed, then the strongest fetch returns the pin: \"matches\" as today", () => {
    const loaded = draftFromRemote(stored({ hostKeyType: "ssh-ed25519" }));
    const same = strongestFetch(failedOrdinary(loaded), PIN, "ssh-ed25519");
    const today = strongestFetch(loaded, PIN, "ssh-ed25519");
    for (const d of [same, today]) {
      expect(viewOf(d, "ssh-ed25519")).toMatchObject({
        state: "matches-saved",
        isSaved: true,
        differs: false,
        otherKey: false,
        strongestChanged: false,
        offerKeep: false,
      });
      expect(hostKeyError(d, "ssh-ed25519")).toBeUndefined();
    }
  });

  it("the started flag is per address: set only for the draft's address, cleared by a host or port change", () => {
    const loaded = draftFromRemote(stored({ hostKeyType: "ssh-ed25519" }));
    // Started for another address (the user moved on before the click was recorded): nothing recorded.
    const elsewhere = withOrdinaryFetchStarted(loaded, sftpAddress("b.example.com", "22"));
    expect(elsewhere).toBe(loaded);
    expect(elsewhere.sftp.ordinaryFetchStarted).toBe(false);
    const failed = failedOrdinary(loaded);
    expect(failedOrdinary(failed)).toBe(failed);
    for (const change of [{ host: "other.example.com" }, { port: "2222" }]) {
      const moved = updateSftp(failed, change);
      expect(moved.sftp.ordinaryFetchStarted, JSON.stringify(change)).toBe(false);
      // Back on the first address: nothing recorded there any more (known limit, path 3).
      const back = updateSftp(moved, { host: "sftp.example.com", port: "22" });
      expect(back.sftp.ordinaryFetchStarted, JSON.stringify(change)).toBe(false);
      expect(viewOf(strongestFetch(back, R_PIN, "ecdsa-sha2-nistp384"), "ssh-ed25519"), JSON.stringify(change)).toMatchObject({
        otherKey: true,
        differs: false,
        strongestChanged: false,
      });
    }
    // Cleared on a host change even with no key on screen (the pin fields already cleared).
    const noKey = updateSftp(loaded, { host: "b.example.com" });
    expect(noKey.sftp.hostKeyFor).toBe("");
    const startedThere = withOrdinaryFetchStarted(noKey, sftpAddress("b.example.com", "22"));
    expect(startedThere.sftp.ordinaryFetchStarted).toBe(true);
    expect(updateSftp(startedThere, { host: "c.example.com" }).sftp.ordinaryFetchStarted).toBe(false);
    // Other edits, the tick, "Keep the saved key" and later fetches keep it.
    const after: Array<[string, Draft]> = [
      ["a folder edit", updateSftp(failed, { folder: "x", username: "you" })],
      ["the same address typed differently", updateSftp(failed, { host: " SFTP.example.com " })],
      ["unticked", updateSftp(failed, { confirmed: false })],
      ["keep the saved key", keepSavedHostKey(strongestFetch(failed, R_PIN, "ecdsa-sha2-nistp384"), PIN, "ssh-ed25519")],
      ["an ordinary fetch that answered", ordinary(failed, PIN, "ssh-ed25519")],
      ["a strongest fetch", strongestFetch(failed, R_PIN, "ecdsa-sha2-nistp384")],
    ];
    for (const [what, d] of after) {
      expect(d.sftp.ordinaryFetchStarted, what).toBe(true);
      expect(viewOf(strongestFetch(d, R_PIN, "ecdsa-sha2-nistp384"), "ssh-ed25519"), what).toMatchObject({ differs: true, otherKey: false });
    }
  });

  it("the started flag is false in a new, loaded or imported draft, and toRequest never sends it", () => {
    expect(emptyDraft("sftp").sftp.ordinaryFetchStarted).toBe(false);
    expect(draftFromRemote(stored({ hostKeyType: "ssh-ed25519" })).sftp.ordinaryFetchStarted).toBe(false);
    const config = { host: "sftp.example.com", port: 22, username: "me", auth: "password", root: "", hostKeySha256: PIN };
    expect(draftFromImported("sftp", "box", config)!.sftp.ordinaryFetchStarted).toBe(false);
    const started = updateSftp(ordinary(failedOrdinary(fresh()), PIN, "ssh-ed25519"), { confirmed: true });
    expect(started.sftp.ordinaryFetchStarted).toBe(true);
    const body = toRequest(started, { keepSecret: false });
    expect(body.config).not.toHaveProperty("ordinaryFetchStarted");
    expect(JSON.stringify(body)).not.toContain("ordinaryFetchStarted");
  });

  it("otherKeyText names the type only when it is one of the five (Minor 2)", () => {
    const rest = "Confirming replaces the saved key, and the password or key you type is sent to whoever holds this one. Confirm only after you compared it with the server's own key.";
    expect(otherKeyText("ecdsa-sha2-nistp384", false)).toBe(
      `The answer shows an ecdsa-sha2-nistp384 key, which is not the key saved with this remote. ${rest}`,
    );
    expect(otherKeyText("ecdsa-sha2-nistp384", true)).toBe(
      `The answer shows an ecdsa-sha2-nistp384 key, which is not the key named in the settings file. ${rest}`,
    );
    for (const type of ["unknown", "", "ssh-dss"]) {
      expect(otherKeyText(type, false), type).toBe(`This key is not the key saved with this remote. ${rest}`);
      expect(otherKeyText(type, true), type).toBe(`This key is not the key named in the settings file. ${rest}`);
    }
  });
});
