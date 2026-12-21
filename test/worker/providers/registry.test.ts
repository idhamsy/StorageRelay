// The provider registry: turning an untrusted remote form into a typed config (400s naming the
// offending field, never echoing values), and building the matching adapter.
import { env } from "cloudflare:workers";
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { plainNameMirrorAllowed } from "../../../src/api/jobs.js";
import { insertRemote, providerFor } from "../../../src/db/remotes.js";
import { ApiError } from "../../../src/http/errors.js";
import { DROPBOX_CASE_SENSITIVE_NAMES, type DropboxConfig } from "../../../src/providers/dropbox.js";
import { ENDPOINT_HOST_REFUSED } from "../../../src/providers/http.js";
import { GDRIVE_CASE_SENSITIVE_NAMES, type GdriveConfig } from "../../../src/providers/gdrive.js";
import { NAME_CODECS } from "../../../src/providers/name-codec.js";
import { ONEDRIVE_CASE_SENSITIVE_NAMES, type OnedriveConfig } from "../../../src/providers/onedrive.js";
import { PCLOUD_CASE_SENSITIVE_NAMES, PCLOUD_MAX_NAME_BYTES, type PcloudConfig } from "../../../src/providers/pcloud.js";
import { SFTP_MAX_UPLOAD } from "../../../src/providers/sftp.js";
import { SFTP_WHOLE_MAX_BYTES } from "../../../shared/whole-file-limits.js";
import {
  createProvider,
  isOAuthType,
  nameCodecOf,
  OAUTH_TYPES,
  SECRET_FIELDS,
  staticCapabilitiesOf,
  TRUE_ONLY_FIELDS,
  validateOAuthClient,
  validateRemoteConfig,
  type RemoteConfig,
  type RemoteType,
} from "../../../src/providers/registry.js";
import { closeProviders, track, withProviderScope } from "../../../src/providers/scope.js";
import { sided } from "../../../src/providers/side.js";
import { getAppKeys } from "../../../src/secrets.js";
import { createFakeGraph } from "../../fakes/fake-graph.js";
import { createFakeWebdav } from "../../fakes/fake-webdav.js";
import { d1TokenStore } from "../../../src/oauth/store.js";

const S3 = {
  endpoint: "https://s3.eu-west-1.amazonaws.com",
  region: "eu-west-1",
  bucket: "my-bucket",
  accessKeyId: "AKIAEXAMPLE",
  secretAccessKey: "s3-secret-NeverLeak",
  pathStyle: false,
  prefix: "/backups/laptop/",
  fixedPartSize: false,
};

const DAV = { baseUrl: "https://dav.example.com/remote.php/dav/files/me", username: "me", password: "dav-secret-NeverLeak" };

/** A well-formed pin (the `ssh-keygen -lf` form: "SHA256:" + 43 base64 characters). */
const PIN = `SHA256:${"Ab0+/".repeat(8)}abc`;
const SFTP = {
  host: " SFTP.Example.COM ",
  username: " me ",
  auth: "password",
  password: " sftp-pw-NeverLeak ",
  root: "backups/laptop/",
  hostKeySha256: PIN,
};
const GDRIVE: GdriveConfig = {
  clientId: "1234-abc.apps.googleusercontent.com",
  clientSecret: "gdrive-client-NeverLeak",
  refreshToken: "gdrive-refresh-NeverLeak",
  account: "someone@example.com",
  accountId: "00000000000000000001",
};
const ONEDRIVE: OnedriveConfig = {
  clientId: "11111111-2222-3333-4444-555555555555",
  clientSecret: "onedrive-client-NeverLeak",
  refreshToken: "onedrive-refresh-NeverLeak",
  tenant: "common",
  driveId: "f00dfacade123456",
  driveType: "personal",
  account: "Someone",
};
const DROPBOX: DropboxConfig = {
  clientId: "dbxappkey0000001",
  clientSecret: "dropbox-client-NeverLeak",
  refreshToken: "dropbox-refresh-NeverLeak",
  accountId: "dbid:AAFakeRegistryAccount0000000000000000",
  account: "someone@example.com",
};
const PCLOUD: PcloudConfig = {
  clientId: "pcclientid0001",
  clientSecret: "pcloud-client-NeverLeak",
  accessToken: "pcloud-token-NeverLeak",
  region: "eu",
  userId: "10000000000000067891",
  account: "someone@example.com",
};
const PIN_REQUIRED = "hostKeySha256 is required — fetch the server's host key and confirm it";
const KEY_TYPE = "privateKey is of a type this app cannot use (prefer ECDSA P-384 or P-521, or RSA of 4096 bits; Ed25519, ECDSA P-256 and RSA from 2048 bits are accepted)";

/** The ApiError(400, "invalid_config") that `fn` throws (sync or async); its message never carries a value. */
async function apiError(fn: () => unknown): Promise<ApiError> {
  try {
    await fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ApiError);
    const err = e as ApiError;
    expect(err.status).toBe(400);
    expect(err.code).toBe("invalid_config");
    expect(err.message).not.toContain("NeverLeak");
    return err;
  }
  throw new Error("expected an ApiError");
}

const messageOf = async (type: string, raw: unknown): Promise<string> =>
  (await apiError(() => validateRemoteConfig(type, raw))).message;

describe("validateRemoteConfig", () => {
  it("accepts an S3 config, trims the prefix's slashes and drops unknown fields", async () => {
    expect(await validateRemoteConfig("s3", { ...S3, extra: "x" })).toEqual({
      type: "s3",
      config: { ...S3, prefix: "backups/laptop", encodeNames: false },
    });
    const minimal = await validateRemoteConfig("s3", { ...S3, prefix: undefined, pathStyle: undefined, fixedPartSize: undefined });
    expect(minimal).toEqual({ type: "s3", config: { ...S3, prefix: "", pathStyle: false, fixedPartSize: false, encodeNames: false } });
  });

  it("s3 encodeNames: true, false, absent, not a boolean", async () => {
    const on = await validateRemoteConfig("s3", { ...S3, encodeNames: true });
    expect(on.config).toMatchObject({ encodeNames: true });
    const off = await validateRemoteConfig("s3", { ...S3, encodeNames: false });
    expect(off.config).toMatchObject({ encodeNames: false });
    const absent = await validateRemoteConfig("s3", { ...S3 });
    expect((absent.config as { encodeNames?: boolean }).encodeNames).toBe(false);
    for (const encodeNames of ["yes", 1, null, "true"]) {
      expect(await messageOf("s3", { ...S3, encodeNames }), String(encodeNames)).toBe("encodeNames must be true or false");
    }
  });

  it("webdav and sftp drop encodeNames", async () => {
    const dav = await validateRemoteConfig("webdav", { ...DAV, encodeNames: true });
    expect("encodeNames" in dav.config).toBe(false);
    const sftp = await validateRemoteConfig("sftp", { ...SFTP, encodeNames: true });
    expect("encodeNames" in sftp.config).toBe(false);
  });

  it("nameCodecOf", async () => {
    const s3On = await validateRemoteConfig("s3", { ...S3, encodeNames: true });
    expect(nameCodecOf(s3On)).toBe(NAME_CODECS.s3);
    expect(nameCodecOf(await validateRemoteConfig("s3", { ...S3, encodeNames: false }))).toBeNull();
    // A config stored before the option existed has no field: off.
    expect(nameCodecOf({ type: "s3", config: { ...S3 } })).toBeNull();
    expect(nameCodecOf({ type: "onedrive", config: { ...ONEDRIVE, encodeNames: true } })).toBe(NAME_CODECS.onedrive);
    expect(nameCodecOf({ type: "onedrive", config: ONEDRIVE })).toBeNull();
    expect(nameCodecOf({ type: "gdrive", config: { ...GDRIVE, encodeNames: true } })).toBe(NAME_CODECS.gdrive);
    // Dropbox has no set either (encodeNames is not offered for it), whatever a stray field says.
    expect(nameCodecOf({ type: "dropbox", config: { ...DROPBOX, encodeNames: true } } as unknown as RemoteConfig)).toBeNull();
    // WebDAV has no set, whatever a stray field says.
    const davStray = { type: "webdav", config: { ...DAV, encodeNames: true } } as unknown as RemoteConfig;
    expect(nameCodecOf(davStray)).toBeNull();
  });

  it("rejects a non-https S3 endpoint, naming the field", async () => {
    expect(await messageOf("s3", { ...S3, endpoint: "http://x.com" })).toContain("endpoint");
    for (const endpoint of ["ftp://x.com", "not a url", "https://u:p@x.com", "http://localhost.evil.com"]) {
      expect(await messageOf("s3", { ...S3, endpoint }), endpoint).toContain("endpoint");
    }
    for (const endpoint of ["http://localhost:9000", "http://127.0.0.1:9000", "http://s3.fake.test"]) {
      expect((await validateRemoteConfig("s3", { ...S3, endpoint })).type).toBe("s3");
    }
  });

  it("names each missing or empty S3 field", async () => {
    for (const field of ["endpoint", "region", "bucket", "accessKeyId", "secretAccessKey"]) {
      expect(await messageOf("s3", { ...S3, [field]: "" }), field).toContain(field);
      expect(await messageOf("s3", { ...S3, [field]: undefined }), field).toContain(field);
      expect(await messageOf("s3", { ...S3, [field]: 7 }), field).toContain(field);
    }
    expect(await messageOf("s3", { ...S3, pathStyle: "yes" })).toContain("pathStyle");
    expect(await messageOf("s3", { ...S3, fixedPartSize: 1 })).toContain("fixedPartSize");
    expect(await messageOf("s3", { ...S3, prefix: 3 })).toContain("prefix");
  });

  it("accepts a WebDAV config and normalizes baseUrl to end with /", async () => {
    expect(await validateRemoteConfig("webdav", DAV)).toEqual({
      type: "webdav",
      config: { ...DAV, baseUrl: "https://dav.example.com/remote.php/dav/files/me/" },
    });
    expect(await validateRemoteConfig("webdav", { ...DAV, baseUrl: "https://dav.example.com" })).toMatchObject({
      config: { baseUrl: "https://dav.example.com/" },
    });
    // Passwords are kept exactly as typed (spaces may be part of them).
    expect(await validateRemoteConfig("webdav", { ...DAV, password: " p w " })).toMatchObject({ config: { password: " p w " } });
  });

  it("rejects a non-https WebDAV URL and empty credentials, naming the field", async () => {
    for (const baseUrl of ["http://dav.example.com/", "ftp://x/", "", "https://u:p@x.com/", "https://x.com/?q=1"]) {
      expect(await messageOf("webdav", { ...DAV, baseUrl }), baseUrl).toContain("baseUrl");
    }
    for (const baseUrl of ["http://localhost:8080/dav/", "http://127.0.0.1/", "http://dav.fake.test/dav/"]) {
      expect((await validateRemoteConfig("webdav", { ...DAV, baseUrl })).type).toBe("webdav");
    }
    expect(await messageOf("webdav", { ...DAV, username: "" })).toContain("username");
    expect(await messageOf("webdav", { ...DAV, username: "a:b" })).toContain("username");
    expect(await messageOf("webdav", { ...DAV, password: "" })).toContain("password");
    expect(await messageOf("webdav", { ...DAV, password: undefined })).toContain("password");
  });

  it("an S3 or WebDAV remote with a private, local or IP-literal endpoint is refused at save: 400, the field named, the value not echoed", async () => {
    const cases: { type: "s3" | "webdav"; field: "endpoint" | "baseUrl"; value: string; host: string }[] = [
      { type: "s3", field: "endpoint", value: "https://169.254.169.254", host: "169.254.169.254" },
      { type: "webdav", field: "baseUrl", value: "https://[::1]/dav/", host: "::1" },
      { type: "s3", field: "endpoint", value: "https://nas.lan", host: "nas.lan" },
      // The test run sets ALLOW_LOCAL_HTTP: exactly localhost and 127.0.0.1 pass, no other loopback spelling.
      { type: "s3", field: "endpoint", value: "https://[::ffff:127.0.0.1]:9000", host: "::ffff:7f00:1" },
      { type: "webdav", field: "baseUrl", value: "https://10.0.0.5/remote.php/dav/", host: "10.0.0.5" },
    ];
    for (const { type, field, value, host } of cases) {
      const raw = type === "s3" ? { ...S3, endpoint: value } : { ...DAV, baseUrl: value };
      const message = await messageOf(type, raw); // apiError: 400 invalid_config
      expect(message, value).toBe(`${field} ${ENDPOINT_HOST_REFUSED}`);
      expect(message, value).not.toContain(host);
      expect(message, value).not.toContain(value);
    }
  });

  it("rejects unknown types and non-object configs", async () => {
    expect(await messageOf("ftp", {})).toBe('type must be "s3", "webdav" or "sftp"');
    expect(await messageOf("__proto__", {})).toContain("type");
    for (const raw of [null, undefined, "x", 3, []]) {
      await apiError(() => validateRemoteConfig("s3", raw));
      await apiError(() => validateRemoteConfig("webdav", raw));
      await apiError(() => validateRemoteConfig("sftp", raw));
    }
  });

  it("lists exactly the secret fields of each type", () => {
    expect(SECRET_FIELDS).toEqual({
      s3: ["secretAccessKey"],
      webdav: ["password"],
      sftp: ["password", "privateKey", "passphrase"],
      gdrive: ["clientSecret", "refreshToken"],
      onedrive: ["clientSecret", "refreshToken"],
      dropbox: ["clientSecret", "refreshToken"],
      pcloud: ["clientSecret", "accessToken"],
    });
  });

  it("(3C) an OAuth type is never saved from a form: it is connected with POST /api/oauth/start", async () => {
    for (const type of OAUTH_TYPES) {
      expect(await messageOf(type, { ...GDRIVE })).toBe("type is connected with POST /api/oauth/start");
    }
    expect(OAUTH_TYPES).toEqual(["gdrive", "onedrive", "dropbox", "pcloud"]);
    expect(isOAuthType("gdrive")).toBe(true);
    expect(isOAuthType("onedrive")).toBe(true);
    expect(isOAuthType("dropbox")).toBe(true);
    expect(isOAuthType("pcloud")).toBe(true);
    for (const t of ["s3", "webdav", "sftp", "GDRIVE", "Dropbox", "pCloud", "", "__proto__"]) expect(isOAuthType(t), t).toBe(false);
  });
});

describe("validateOAuthClient (3C)", () => {
  it("accepts a Google client (no tenant) and a Microsoft client (tenant, default common)", () => {
    expect(validateOAuthClient("gdrive", { clientId: " id-1.apps.googleusercontent.com ", clientSecret: " s3cret-NeverLeak ", tenant: "x" })).toEqual({
      provider: "gdrive",
      clientId: "id-1.apps.googleusercontent.com",
      clientSecret: " s3cret-NeverLeak ",
    });
    expect(validateOAuthClient("onedrive", { clientId: "app", clientSecret: "pw-NeverLeak" })).toEqual({
      provider: "onedrive",
      clientId: "app",
      clientSecret: "pw-NeverLeak",
      tenant: "common",
    });
    for (const tenant of ["consumers", "organizations", "contoso.onmicrosoft.com", "11111111-2222-3333-4444-555555555555"]) {
      expect(validateOAuthClient("onedrive", { clientId: "app", clientSecret: "pw", tenant }).tenant).toBe(tenant);
    }
  });

  it("(Dropbox Task 4) accepts a Dropbox app: its own provider, no tenant", () => {
    expect(validateOAuthClient("dropbox", { clientId: " dbxappkey0000001 ", clientSecret: " app-secret-NeverLeak " })).toEqual({
      provider: "dropbox",
      clientId: "dbxappkey0000001",
      clientSecret: " app-secret-NeverLeak ",
    });
    // Never a Microsoft client: a stray tenant is not taken.
    const withTenant = validateOAuthClient("dropbox", { clientId: "k", clientSecret: "s", tenant: "common" });
    expect(withTenant).toEqual({ provider: "dropbox", clientId: "k", clientSecret: "s" });
  });

  it("(pCloud Task 4) accepts a pCloud app: its own provider, no tenant", () => {
    expect(validateOAuthClient("pcloud", { clientId: " pcclientid0001 ", clientSecret: " pc-secret-NeverLeak " })).toEqual({
      provider: "pcloud",
      clientId: "pcclientid0001",
      clientSecret: " pc-secret-NeverLeak ",
    });
    // Never a Microsoft client: a stray tenant is not taken.
    expect(validateOAuthClient("pcloud", { clientId: "k", clientSecret: "s", tenant: "common" })).toEqual({ provider: "pcloud", clientId: "k", clientSecret: "s" });
  });

  it("names the field and never echoes a value", async () => {
    const msg = async (type: "gdrive" | "onedrive", raw: unknown) => (await apiError(() => validateOAuthClient(type, raw))).message;
    expect(await msg("gdrive", { clientSecret: "x-NeverLeak" })).toBe("clientId is required");
    expect(await msg("gdrive", { clientId: "a b", clientSecret: "x-NeverLeak" })).toContain("clientId");
    expect(await msg("gdrive", { clientId: "a", clientSecret: "" })).toBe("clientSecret is required");
    expect(await msg("gdrive", { clientId: "a", clientSecret: "bad\u0000NeverLeak" })).toContain("clientSecret");
    for (const tenant of ["..", ".", "a/b", "a b", "%2e", "-x"]) {
      expect(await msg("onedrive", { clientId: "a", clientSecret: "s-NeverLeak", tenant }), tenant).toContain("tenant");
    }
    await apiError(() => validateOAuthClient("gdrive", null));
  });
});

describe("validateRemoteConfig: sftp", () => {
  it("sftp: a password remote validates and is normalised (host lower-cased, port 22, root without a trailing slash)", async () => {
    // The other method's secrets are stored as "" whatever was sent; unknown fields are dropped.
    expect(
      await validateRemoteConfig("sftp", { ...SFTP, privateKey: "a-key-NeverLeak", passphrase: "pp-NeverLeak", extra: "x" }),
    ).toEqual({
      type: "sftp",
      config: {
        host: "sftp.example.com",
        port: 22,
        username: "me",
        auth: "password",
        password: " sftp-pw-NeverLeak ", // kept exactly as typed
        privateKey: "",
        passphrase: "",
        hostKeySha256: PIN,
        root: "backups/laptop",
      },
    });
    const at = async (extra: Record<string, unknown>) => (await validateRemoteConfig("sftp", { ...SFTP, ...extra })).config;
    expect(await at({ port: 2222 })).toMatchObject({ port: 2222 });
    expect(await at({ hostKeySha256: ` ${PIN} ` })).toMatchObject({ hostKeySha256: PIN });
    // root: absent is the login folder; absolute and relative folders lose their trailing "/";
    // "/" (the server's top folder, e.g. a chroot) stays "/".
    expect(await at({ root: undefined })).toMatchObject({ root: "" });
    expect(await at({ root: "  " })).toMatchObject({ root: "" });
    expect(await at({ root: "/data/backups//" })).toMatchObject({ root: "/data/backups" });
    expect(await at({ root: " /srv " })).toMatchObject({ root: "/srv" });
    expect(await at({ root: "/" })).toMatchObject({ root: "/" });
    // Local hosts pass only with ALLOW_LOCAL_HTTP="true" (the workerd tests set it).
    expect(await at({ host: "127.0.0.1" })).toMatchObject({ host: "127.0.0.1" });
    expect(await at({ host: "LOCALHOST" })).toMatchObject({ host: "localhost" });
  });

  it("sftp: a key remote validates; the unused secret fields are stored as empty strings", async () => {
    const { keys } = env.TEST_SFTP;
    for (const [name, privateKey] of [
      ["ed25519", keys.ed25519],
      ["ECDSA", keys.ecdsa],
      ["RSA 2048", keys.rsa],
    ] as const) {
      const remote = await validateRemoteConfig("sftp", { ...SFTP, auth: "key", privateKey, password: "old-pw-NeverLeak" });
      expect(remote.config, name).toMatchObject({ auth: "key", privateKey, passphrase: "", password: "" });
    }
    // An encrypted key with its passphrase; both kept exactly.
    const encrypted = await validateRemoteConfig("sftp", {
      ...SFTP,
      auth: "key",
      password: undefined,
      privateKey: keys.ed25519Encrypted.key,
      passphrase: keys.ed25519Encrypted.passphrase,
    });
    expect(encrypted.config).toMatchObject({
      auth: "key",
      password: "",
      privateKey: keys.ed25519Encrypted.key,
      passphrase: keys.ed25519Encrypted.passphrase,
    });
  });

  it("sftp: refuses a private or local host, port 25, a missing or malformed hostKeySha256, a root with '..', an unknown auth", async () => {
    const msg = (extra: Record<string, unknown>) => messageOf("sftp", { ...SFTP, ...extra });
    const notPublic = "host must be a public address — a Worker cannot reach private, local or loopback hosts";
    for (const host of ["10.0.0.1", "192.168.1.10", "169.254.169.254", "::1", "printer.local", "nas", "db.internal"]) {
      expect(await msg({ host }), host).toBe(notPublic);
    }
    for (const host of ["sftp://x.com", "x.com:22", "user@x.com", "[2001:db8::1]", "x.com.", "2130706433"]) {
      expect(await msg({ host }), host).toMatch(/^host /);
    }
    expect(await msg({ host: undefined })).toBe("host is required");
    expect(await msg({ port: 25 })).toBe("port must not be 25 — a Worker cannot connect to port 25");
    for (const port of [0, 65_536, 22.5, Number.NaN]) {
      expect(await msg({ port }), String(port)).toBe("port must be a whole number from 1 to 65535");
    }
    expect(await msg({ port: "22" })).toBe("port must be a number");

    expect(await msg({ hostKeySha256: undefined })).toBe(PIN_REQUIRED);
    expect(await msg({ hostKeySha256: "" })).toBe(PIN_REQUIRED);
    expect(await msg({ hostKeySha256: 7 })).toBe(PIN_REQUIRED);
    for (const hostKeySha256 of ["SHA256:abc", `MD5:${"a".repeat(43)}`, `${PIN}=`, `sha256:${"a".repeat(43)}`, `SHA256:${"a".repeat(42)}-`]) {
      expect(await msg({ hostKeySha256 }), hostKeySha256).toBe(
        "hostKeySha256 is not a SHA256 fingerprint — fetch the server's host key and confirm it",
      );
    }

    for (const root of ["a/../b", "..", "/data/./x", "./a"]) {
      expect(await msg({ root }), root).toBe("root must not contain '.' or '..' segments");
    }
    for (const root of ["a//b", "//data"]) {
      expect(await msg({ root }), root).toBe("root must not contain empty segments");
    }
    expect(await msg({ root: "a\u0007b" })).toBe("root must not contain control characters");
    expect(await msg({ root: `/${"r".repeat(1024)}` })).toBe("root is too long");
    expect(await msg({ root: 3 })).toBe("root must be a string");

    for (const auth of ["keyboard-interactive", "Password", "", undefined, true]) {
      expect(await msg({ auth }), String(auth)).toBe('auth must be "password" or "key"');
    }
    expect(await msg({ username: "  " })).toBe("username is required");
    expect(await msg({ username: "me\nyou" })).toBe("username must not contain control characters");
    expect(await msg({ username: "é".repeat(128) })).toBe("username is too long"); // 256 bytes
    expect(await msg({ password: "" })).toBe("password is required");
    expect(await msg({ password: undefined })).toBe("password is required");
    expect(await msg({ auth: "key", privateKey: undefined })).toBe("privateKey is required");
    expect(await msg({ auth: "key", privateKey: " \n" })).toBe("privateKey is required");
    expect(await msg({ auth: "key", privateKey: "k".repeat(16_385) })).toBe("privateKey is too long");
    expect(await msg({ auth: "key", privateKey: env.TEST_SFTP.keys.ed25519, passphrase: 5 })).toBe("passphrase must be a string");
  });

  it("sftp: a bad private key and a wrong passphrase are refused without echoing the key", async () => {
    const { keys } = env.TEST_SFTP;
    const withKey = (privateKey: string, passphrase?: string) =>
      apiError(() =>
        validateRemoteConfig("sftp", { ...SFTP, auth: "key", privateKey, ...(passphrase === undefined ? {} : { passphrase }) }),
      );
    // RSA under 2048 bits, as PKCS#1 PEM (a format ssh2 reads).
    const rsa1024 = generateKeyPairSync("rsa", {
      modulusLength: 1024,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    }).privateKey;

    const cases: Array<[string, string, string | undefined, string]> = [
      ["garbage", "not a key at all NeverLeak", undefined, "privateKey is not a private key"],
      ["a truncated key", keys.ed25519.slice(0, 120), undefined, "privateKey is not a private key"],
      ["an encrypted key without its passphrase", keys.ed25519Encrypted.key, undefined, "passphrase is missing or wrong"],
      ["an encrypted key with a wrong passphrase", keys.ed25519Encrypted.key, "wrong-NeverLeak", "passphrase is missing or wrong"],
      ["RSA 1024", rsa1024, undefined, KEY_TYPE],
    ];
    for (const [name, key, passphrase, expected] of cases) {
      const err = await withKey(key, passphrase);
      expect(err.message, name).toBe(expected);
      // No part of the key or the passphrase is echoed.
      for (const line of key.split("\n").filter((l) => l.length >= 16 && !l.startsWith("-----"))) {
        expect(err.message, name).not.toContain(line.slice(0, 16));
      }
      if (passphrase !== undefined) expect(err.message, name).not.toContain(passphrase);
      expect(JSON.stringify(err), name).not.toContain("NeverLeak");
    }
  });

  it("sftp wholeFiles: true is stored; false and absent store no field; anything else is 400 naming the field; S3 and WebDAV drop it", async () => {
    const off = (await validateRemoteConfig("sftp", SFTP)).config;
    expect(Object.hasOwn(off, "wholeFiles")).toBe(false);
    expect((await validateRemoteConfig("sftp", { ...SFTP, wholeFiles: true })).config).toEqual({ ...off, wholeFiles: true });
    const asFalse = (await validateRemoteConfig("sftp", { ...SFTP, wholeFiles: false })).config;
    expect(asFalse).toEqual(off);
    expect(Object.hasOwn(asFalse, "wholeFiles")).toBe(false);
    // A config saved with the option re-validates to itself (a PUT replaces the config).
    const on = (await validateRemoteConfig("sftp", { ...SFTP, wholeFiles: true })).config;
    expect((await validateRemoteConfig("sftp", { ...on })).config).toEqual(on);
    for (const wholeFiles of ["yes", 1, null, "true", 0]) {
      expect(await messageOf("sftp", { ...SFTP, wholeFiles }), String(wholeFiles)).toBe("wholeFiles must be true or false");
    }
    expect(Object.hasOwn((await validateRemoteConfig("s3", { ...S3, wholeFiles: true })).config, "wholeFiles")).toBe(false);
    expect(Object.hasOwn((await validateRemoteConfig("webdav", { ...DAV, wholeFiles: true })).config, "wholeFiles")).toBe(false);
    // Not a secret; the settings file compares it as a flag stored only when true.
    expect(SECRET_FIELDS.sftp).not.toContain("wholeFiles");
    expect(TRUE_ONLY_FIELDS).toEqual({ sftp: ["wholeFiles"] });
  });

  it("staticCapabilitiesOf('sftp').caseSensitiveNames is false; SECRET_FIELDS.sftp lists the three secrets", () => {
    expect(staticCapabilitiesOf("sftp")).toEqual({ caseSensitiveNames: false });
    expect(SECRET_FIELDS.sftp).toEqual(["password", "privateKey", "passphrase"]);
    // So mirror with plaintext names onto SFTP is refused, as on WebDAV (owner decision 4).
    expect(plainNameMirrorAllowed("sftp")).toBe(false);
    expect(plainNameMirrorAllowed("webdav")).toBe(false);
    expect(plainNameMirrorAllowed("s3")).toBe(true);
  });

  it("sftp hostKeyType (plan 2026-12-15): each of the five host-key types is stored; absent stores no field; anything else is 400 naming the field", async () => {
    const plain = (await validateRemoteConfig("sftp", SFTP)).config;
    expect(Object.hasOwn(plain, "hostKeyType")).toBe(false);
    for (const hostKeyType of ["ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "ssh-rsa"]) {
      const typed = (await validateRemoteConfig("sftp", { ...SFTP, hostKeyType })).config;
      expect(typed, hostKeyType).toEqual({ ...plain, hostKeyType });
      // A config saved with the type re-validates to itself (a PUT replaces the config).
      expect((await validateRemoteConfig("sftp", { ...typed })).config, hostKeyType).toEqual(typed);
    }
    for (const hostKeyType of ["", "unknown", "ssh-dss", "rsa-sha2-512", "SSH-RSA", "constructor", 7, true, null, ["ssh-rsa"]]) {
      expect(await messageOf("sftp", { ...SFTP, hostKeyType }), JSON.stringify(hostKeyType)).toBe(
        "hostKeyType is not a host key type — fetch the server's host key again",
      );
    }
    // Not a secret, and not a flag: the settings file leaves it out of its comparison by name.
    expect(SECRET_FIELDS.sftp).not.toContain("hostKeyType");
    // S3 and WebDAV drop it like any unknown field.
    expect(Object.hasOwn((await validateRemoteConfig("s3", { ...S3, hostKeyType: "ssh-rsa" })).config, "hostKeyType")).toBe(false);
    expect(Object.hasOwn((await validateRemoteConfig("webdav", { ...DAV, hostKeyType: "ssh-rsa" })).config, "hostKeyType")).toBe(false);
  });
});

describe("createProvider", () => {
  it("builds the adapter for each type", async () => {
    const fake = createFakeWebdav();
    const f = ((i: RequestInfo | URL, init?: RequestInit) => fake.handle(new Request(i, init))) as typeof fetch;
    const dav = createProvider(
      await validateRemoteConfig("webdav", { baseUrl: "https://dav.fake.test/dav", username: "user", password: "pass" }),
      { fetch: f },
    );
    expect(dav.capabilities.multipartUpload).toBe(false);
    expect(await dav.testConnection()).toEqual({ ok: true });

    const s3 = createProvider(await validateRemoteConfig("s3", S3), {
      fetch: (() => {
        throw new Error("no request expected");
      }) as typeof fetch,
    });
    expect(s3.capabilities.multipartUpload).toBe(true);
  });

  it("createProvider builds an SFTP provider whose capabilities equal the static row", async () => {
    // Building it connects to nothing (the first operation dials).
    const sftp = createProvider(await validateRemoteConfig("sftp", SFTP));
    expect({ caseSensitiveNames: sftp.capabilities.caseSensitiveNames }).toEqual(staticCapabilitiesOf("sftp"));
    expect(sftp.capabilities).toMatchObject({
      caseSensitiveNames: false,
      atomicMove: true,
      multipartUpload: true,
      backslashInNames: false,
    });
    expect(typeof sftp.close).toBe("function");
    await sftp.close?.();
  });

  it("createProvider passes deps.sftp to an SFTP provider: with wholeFiles its maxSingleUpload is the seam's (else SFTP_WHOLE_MAX_BYTES); without the option the seam changes nothing", async () => {
    const MiB = 1024 * 1024;
    const on = await validateRemoteConfig("sftp", { ...SFTP, wholeFiles: true });
    const off = await validateRemoteConfig("sftp", SFTP);
    const plainOn = createProvider(on);
    const seamOn = createProvider(on, { sftp: { maxWholeBytes: 3 * MiB } });
    const seamOff = createProvider(off, { sftp: { maxWholeBytes: 3 * MiB } });
    const plainOff = createProvider(off);
    expect(plainOn.capabilities).toMatchObject({ multipartUpload: false, maxSingleUpload: SFTP_WHOLE_MAX_BYTES });
    expect(seamOn.capabilities).toMatchObject({ multipartUpload: false, maxSingleUpload: 3 * MiB });
    expect(seamOff.capabilities).toEqual(plainOff.capabilities);
    expect(seamOff.capabilities).toMatchObject({ multipartUpload: true, maxSingleUpload: SFTP_MAX_UPLOAD });
    // The static row carries the case rule only, with the option on or off.
    expect(staticCapabilitiesOf("sftp")).toEqual({ caseSensitiveNames: plainOn.capabilities.caseSensitiveNames });
    await closeProviders(plainOn, seamOn, seamOff, plainOff);
  });

  it("plainNameMirrorAllowed is true for exactly the remote types whose provider is case-sensitive", async () => {
    // A Record over RemoteType: a new remote type does not compile here until it has a config.
    const keys = await getAppKeys(env);
    const minimal: Record<RemoteType, () => Promise<RemoteConfig>> = {
      s3: () => validateRemoteConfig("s3", S3),
      webdav: () => validateRemoteConfig("webdav", DAV),
      sftp: () => validateRemoteConfig("sftp", SFTP),
      gdrive: async () => ({ type: "gdrive", config: GDRIVE }),
      onedrive: async () => ({ type: "onedrive", config: ONEDRIVE }),
      dropbox: async () => ({ type: "dropbox", config: DROPBOX }),
      pcloud: async () => ({ type: "pcloud", config: PCLOUD }),
    };
    const types = Object.keys(SECRET_FIELDS) as RemoteType[];
    expect([...types].sort()).toEqual(Object.keys(minimal).sort());
    const noFetch = (() => {
      throw new Error("no request expected");
    }) as typeof fetch;
    for (const type of types) {
      const provider = createProvider(await minimal[type](), { fetch: noFetch, oauth: { db: env.DB, keys, remoteId: "t9-none" } });
      expect(provider.capabilities.caseSensitiveNames, type).toBe(plainNameMirrorAllowed(type));
      expect({ caseSensitiveNames: provider.capabilities.caseSensitiveNames }, type).toEqual(staticCapabilitiesOf(type));
      await provider.close?.();
    }
  });

  it("(final wave, Task 11) the Workflow's sided Proxy works on every createProvider output, with the option on and off", async () => {
    // A Proxy `get` may not answer a non-writable, non-configurable own property with another
    // value: a frozen provider (or one with such a method) would make every call through `sided`
    // throw a TypeError (the Task 11 defect). Checked for every type and both option values.
    const keys = await getAppKeys(env);
    const noFetch = (() => {
      throw new Error("no request expected");
    }) as typeof fetch;
    const configs: [string, RemoteConfig][] = [];
    for (const encodeNames of [false, true]) {
      configs.push([`s3 ${encodeNames}`, await validateRemoteConfig("s3", { ...S3, encodeNames })]);
      configs.push([`gdrive ${encodeNames}`, { type: "gdrive", config: { ...GDRIVE, encodeNames } } as RemoteConfig]);
      configs.push([`onedrive ${encodeNames}`, { type: "onedrive", config: { ...ONEDRIVE, encodeNames } } as RemoteConfig]);
    }
    configs.push(["webdav", await validateRemoteConfig("webdav", DAV)], ["sftp", await validateRemoteConfig("sftp", SFTP)]);
    configs.push(["dropbox", { type: "dropbox", config: DROPBOX }]);
    configs.push(["pcloud", { type: "pcloud", config: PCLOUD }]);
    for (const [label, remote] of configs) {
      const p = createProvider(remote, { fetch: noFetch, oauth: { db: env.DB, keys, remoteId: "t9-none" } });
      try {
        const s = sided(p, "source");
        // Every member, own or inherited, reads through the Proxy without a TypeError; methods
        // come back as callable functions, values as they are.
        const names = new Set<PropertyKey>();
        for (let o: object | null = p; o !== null && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
          for (const k of Reflect.ownKeys(o)) if (k !== "constructor") names.add(k);
        }
        for (const k of names) {
          const direct = Reflect.get(p, k, p) as unknown;
          const through = (() => Reflect.get(s, k)) as () => unknown;
          expect(through, `${label}: ${String(k)}`).not.toThrow();
          if (typeof direct === "function") expect(typeof through(), `${label}: ${String(k)}`).toBe("function");
          else expect(through(), `${label}: ${String(k)}`).toBe(direct);
        }
        for (const m of ["list", "stat", "read", "write", "delete", "move", "mkdirs", "testConnection"] as const) {
          expect(typeof (s as unknown as Record<string, unknown>)[m], `${label}: ${m}`).toBe("function");
        }
        expect(s.capabilities, label).toBe(p.capabilities);
        expect(s.names, label).toBe(p.names);
      } finally {
        await p.close?.();
      }
    }
  });

  it("(3C) staticCapabilitiesOf: gdrive is case-sensitive, onedrive is not", () => {
    expect(staticCapabilitiesOf("gdrive")).toEqual({ caseSensitiveNames: true });
    expect(staticCapabilitiesOf("onedrive")).toEqual({ caseSensitiveNames: false });
    expect(GDRIVE_CASE_SENSITIVE_NAMES).toBe(true);
    expect(ONEDRIVE_CASE_SENSITIVE_NAMES).toBe(false);
    expect(plainNameMirrorAllowed("gdrive")).toBe(true);
    expect(plainNameMirrorAllowed("onedrive")).toBe(false);
  });

  it("(Dropbox Task 4) staticCapabilitiesOf: dropbox is not case-sensitive, so plaintext mirror onto it is refused", () => {
    expect(staticCapabilitiesOf("dropbox")).toEqual({ caseSensitiveNames: false });
    expect(DROPBOX_CASE_SENSITIVE_NAMES).toBe(false);
    expect(plainNameMirrorAllowed("dropbox")).toBe(false);
  });

  it("(pCloud Task 4) staticCapabilitiesOf: pcloud is case-sensitive, so plaintext mirror onto it is allowed; it has no name set", () => {
    expect(staticCapabilitiesOf("pcloud")).toEqual({ caseSensitiveNames: true });
    expect(PCLOUD_CASE_SENSITIVE_NAMES).toBe(true);
    expect(plainNameMirrorAllowed("pcloud")).toBe(true);
    // pCloud has no set, whatever a stray field says.
    expect(nameCodecOf({ type: "pcloud", config: { ...PCLOUD, encodeNames: true } } as unknown as RemoteConfig)).toBeNull();
  });

  it("(3C) createProvider of an OAuth type without oauth deps fails; with them it builds the adapter", async () => {
    const oauthRemotes = [
      { type: "gdrive", config: GDRIVE },
      { type: "onedrive", config: ONEDRIVE },
      { type: "dropbox", config: DROPBOX },
      { type: "pcloud", config: PCLOUD },
    ] as RemoteConfig[];
    for (const remote of oauthRemotes) {
      let err: unknown;
      try {
        createProvider(remote);
      } catch (e) {
        err = e;
      }
      expect(err, remote.type).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(500);
      expect((err as ApiError).code).toBe("internal");
      expect(String((err as Error).message)).not.toContain("NeverLeak");
    }
    const keys = await getAppKeys(env);
    let requests = 0;
    const counting = (() => {
      requests++;
      throw new Error("no request expected");
    }) as typeof fetch;
    const oauth = { db: env.DB, keys, remoteId: "t9-none" };
    const drive = createProvider({ type: "gdrive", config: GDRIVE }, { fetch: counting, oauth });
    expect(drive.capabilities).toMatchObject({ caseSensitiveNames: true, atomicMove: false, multipartUpload: true, restrictedNames: false });
    expect(drive.close).toBeUndefined();
    const one = createProvider({ type: "onedrive", config: ONEDRIVE }, { fetch: counting, oauth });
    expect(one.capabilities).toMatchObject({ caseSensitiveNames: false, atomicMove: false, multipartUpload: true, restrictedNames: true });
    expect(one.close).toBeUndefined();
    const dbx = createProvider({ type: "dropbox", config: DROPBOX }, { fetch: counting, oauth });
    expect(dbx.capabilities).toMatchObject({
      caseSensitiveNames: false,
      atomicMove: false,
      multipartUpload: true,
      restrictedNames: false,
      maxNameBytes: 255,
      maxPathBytes: 3936,
      uploadCarryBytes: 0,
      secretSession: false,
    });
    expect(dbx.names).toBeUndefined();
    expect(dbx.close).toBeUndefined();
    const pc = createProvider({ type: "pcloud", config: PCLOUD }, { fetch: counting, oauth });
    expect(pc.capabilities).toMatchObject({
      caseSensitiveNames: true,
      atomicMove: true,
      multipartUpload: true,
      restrictedNames: false,
      backslashInNames: false,
      maxNameBytes: PCLOUD_MAX_NAME_BYTES,
      maxPathBytes: 4000,
      maxSingleUpload: Number.MAX_SAFE_INTEGER,
      uploadCarryBytes: 0,
      secretSession: false,
    });
    expect(pc.capabilities.atomicConditionalRead).toBeUndefined();
    expect(pc.names).toBeUndefined();
    expect(pc.close).toBeUndefined();
    expect(requests).toBe(0); // building contacts nothing
  });

  it("(Dropbox Task 4) a Dropbox remote's token is refreshed with a Dropbox client: its app secret goes to api.dropboxapi.com only", async () => {
    const keys = await getAppKeys(env);
    const seen: { url: string; body: string }[] = [];
    const recording = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      seen.push({ url: req.url, body: await req.text() });
      // The token endpoint refuses the refresh token: nothing else may be asked for.
      return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    // No stored token for this id: the first request needs a refresh.
    const p = createProvider({ type: "dropbox", config: DROPBOX }, { fetch: recording, oauth: { db: env.DB, keys, remoteId: `t4-dbx-${crypto.randomUUID()}` } });
    await expect(p.stat("a.txt")).rejects.toThrow();
    expect(seen.length).toBeGreaterThan(0);
    for (const s of seen) expect(new URL(s.url).origin + new URL(s.url).pathname).toBe("https://api.dropboxapi.com/oauth2/token");
    for (const s of seen) {
      const form = new URLSearchParams(s.body);
      expect(form.get("client_id")).toBe(DROPBOX.clientId);
      expect(form.get("client_secret")).toBe(DROPBOX.clientSecret);
      expect(form.get("grant_type")).toBe("refresh_token");
      expect(form.has("scope")).toBe(false); // Microsoft's form would carry one
    }
  });

  it("(pCloud Task 4) a pCloud remote uses its fixed token: no token endpoint is ever asked, the token goes to its region's API origin only, in the header", async () => {
    const keys = await getAppKeys(env);
    const seen: { url: string; auth: string | null; body: string }[] = [];
    const recording = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      seen.push({ url: req.url, auth: req.headers.get("authorization"), body: await req.text() });
      // pCloud's "not there": the stat answers null.
      return new Response(JSON.stringify({ result: 2055, error: "File or folder not found." }), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8", "x-error": "2055" },
      });
    }) as typeof fetch;
    // No stored token for this id: a refresh-token type would go to its token endpoint first.
    const p = createProvider({ type: "pcloud", config: PCLOUD }, { fetch: recording, oauth: { db: env.DB, keys, remoteId: `t4-pc-${crypto.randomUUID()}` } });
    expect(await p.stat("a.txt")).toBeNull();
    expect(seen).toHaveLength(1);
    const url = new URL(seen[0]!.url);
    expect(url.origin + url.pathname).toBe("https://eapi.pcloud.com/stat");
    expect(url.search).toBe("");
    expect(seen[0]!.auth).toBe(`Bearer ${PCLOUD.accessToken}`);
    expect(seen[0]!.body).not.toContain(PCLOUD.accessToken);
    expect(seen[0]!.body).not.toContain(PCLOUD.clientSecret);
  });

  it("(name encoding) a OneDrive remote with encodeNames on is wrapped: names set, Windows-style checks off; off or absent: the adapter as before", async () => {
    const keys = await getAppKeys(env);
    const noFetch = (() => {
      throw new Error("no request expected");
    }) as typeof fetch;
    const deps = { fetch: noFetch, oauth: { db: env.DB, keys, remoteId: "t9-none" } };
    const on = createProvider({ type: "onedrive", config: { ...ONEDRIVE, encodeNames: true } }, deps);
    expect(on.capabilities).toMatchObject({ caseSensitiveNames: false, restrictedNames: false, backslashInNames: true, maxNameBytes: 255 });
    expect(on.names?.native("con.txt")).toBe(NAME_CODECS.onedrive.toNative("con.txt"));
    expect(on.names?.native("a:b")).toBe("a：b");
    expect(on.close).toBeUndefined();
    for (const config of [ONEDRIVE, { ...ONEDRIVE, encodeNames: false }]) {
      const off = createProvider({ type: "onedrive", config }, deps);
      expect(off.capabilities).toMatchObject({ restrictedNames: true, backslashInNames: false });
      expect(off.names).toBeUndefined();
    }
  });

  it("(name encoding, Task 11) a OneDrive remote built by createProvider with encodeNames on translates paths: written under the substitute, listed and read back as the original", async () => {
    const keys = await getAppKeys(env);
    const id = crypto.randomUUID();
    const now = Date.now();
    const remote: RemoteConfig = { type: "onedrive", config: { ...ONEDRIVE, encodeNames: true } };
    await insertRemote(env.DB, keys, { id, name: `t11 registry onedrive ${id}`, type: "onedrive", createdAt: now, updatedAt: now, createdBy: "t11" }, remote);
    // A live access token in the remote's store: the provider needs no token request.
    await d1TokenStore(env.DB, keys, id).save({ accessToken: "t11-access-token", refreshToken: null, expiresAt: now + 3_600_000, origin: "t11" });
    const graph = createFakeGraph(); // refuses every name OneDrive refuses (":" among them)
    const hosts: string[] = [];
    const viaFake = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      hosts.push(new URL(req.url).hostname);
      return graph.handle(req);
    }) as typeof fetch;
    const p = createProvider(remote, { fetch: viaFake, oauth: { db: env.DB, keys, remoteId: id } });
    const bytes = new TextEncoder().encode("half past noon");
    await p.write("12:30 notes.txt", new Blob([bytes]).stream(), bytes.length);

    const dumped = await graph.handle(new Request("https://graph.microsoft.com/__dump"));
    const items = ((await dumped.json()) as { items: { path: string; kind: string }[] }).items;
    expect(items.filter((i) => i.kind === "file").map((i) => i.path)).toEqual(["/12：30 notes.txt"]);
    expect((await p.list("")).entries.map((e) => e.path)).toEqual(["12:30 notes.txt"]);
    expect(new Uint8Array(await new Response(await p.read("12:30 notes.txt")).arrayBuffer())).toEqual(bytes);
    expect(hosts.length).toBeGreaterThan(0);
    expect(hosts.every((h) => h === "graph.microsoft.com" || h.endsWith(".fake.test"))).toBe(true);
  });

  // That the Workflow's own steps close what contextFor builds through providerFor is proven by
  // cloud-providers.test.ts "every provider a step's context builds is closed when that step ends"
  // (it fails if contextFor stops tracking). This test covers what providerFor itself promises:
  // its provider closes with a scope that tracks it, and building one outside any scope (the API
  // routes) does not throw.
  it("(3C) an SFTP provider from providerFor is closed by the step scope that tracks it; outside a scope building does not throw", async () => {
    const keys = await getAppKeys(env);
    const id = crypto.randomUUID();
    const now = Date.now();
    const config = await validateRemoteConfig("sftp", SFTP);
    await insertRemote(env.DB, keys, { id, name: `t9 registry sftp ${id}`, type: "sftp", createdAt: now, updatedAt: now, createdBy: "t9" }, config);
    let closes = 0;
    await withProviderScope(async () => {
      // What a Workflow step's context does (contextFor): build with providerFor, then track.
      const p = await providerFor(env.DB, keys, id);
      expect(typeof p.close).toBe("function");
      const original = p.close!.bind(p);
      p.close = async () => {
        closes++;
        await original();
      };
      track(p);
      expect(closes).toBe(0);
    });
    expect(closes).toBe(1);
    // Outside a step (the API's test and list routes): providerFor does not track (that throws in
    // the test build for a provider with close), and the caller closes it in a finally.
    const outside = await providerFor(env.DB, keys, id);
    await closeProviders(outside);
  });
});
