import { describe, expect, it } from "vitest";
import {
  accountTypeOf,
  appChoiceLabel,
  appChoices,
  boldSegments,
  CALLBACK_ERROR_UNKNOWN,
  CALLBACK_KEYS,
  callbackNotice,
  CONSOLE_LINKS,
  connectSignInWarning,
  EDIT_LABEL,
  emptyOAuthDraft,
  RETRY_GONE_TEXT,
  retryButtons,
  retryFailureText,
  retryKeepsToken,
  richSegments,
  TRY_AGAIN_HINT,
  TRY_AGAIN_LABEL,
  GOOGLE_ACCESS_NOTE,
  GOOGLE_SCOPE,
  isAuthorizeUrl,
  ACCOUNT_TYPES,
  oauthDraftFromImported,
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
  validateOAuthDraft,
  DROPBOX_DOC,
  DROPBOX_NOTE,
  DROPBOX_PERMISSIONS,
  DROPBOX_TEAM_NOTE,
  deleteAccessNote,
  PCLOUD_ACCOUNT_LINE,
  PCLOUD_DELETE_NOTE,
  PCLOUD_DOC,
  PCLOUD_NOTE,
  PCLOUD_ACCOUNT_MISMATCH,
  PCLOUD_PROVIDER_ERROR,
  PCLOUD_RECONNECTED_NOTE,
  PCLOUD_REFUSED_TEXT,
  pcloudReconnectWarning,
  pcloudSameAppWarning,
  PROVIDER_NAMES,
  reconnectedNote,
  reconnectSameAppText,
  reconnectSecretField,
  needsSecretText,
  oauthFormKind,
  oauthRowNote,
  retryGoneText,
  secretWords,
  tryAgainHint,
  TYPE_NAMES,
  type AppChoice,
  type OAuthDraft,
} from "../../web/src/oauth-form.js";
import type { PublicRemote } from "../../web/src/api.js";
import { remoteAccessWarning } from "../../web/src/access-warnings.js";
import { deletionNote, PCLOUD_DELETED_NOTE } from "../../web/src/job-form.js";
import { PCLOUD_WEBDAV_NOTE } from "../../web/src/remote-form.js";

const ORIGIN = "https://sync.example.com";

/** Every code of src/api/oauth.ts OAuthErrorCode. */
const ERROR_CODES = [
  "denied",
  "state",
  "exchange",
  "scope_missing",
  "no_refresh_token",
  "account_mismatch",
  "remote_gone",
  "name_taken",
  "conflict",
  "provider",
  "internal",
] as const;

const drive = (patch: Partial<OAuthDraft> = {}): OAuthDraft => ({
  ...emptyOAuthDraft("gdrive"),
  name: "My Drive",
  clientId: "123-abc.apps.googleusercontent.com",
  clientSecret: "GOCSPX-secret",
  ...patch,
});

const onedrive = (patch: Partial<OAuthDraft> = {}): OAuthDraft => ({
  ...emptyOAuthDraft("onedrive"),
  name: "OneDrive",
  clientId: "00000000-1111-2222-3333-444444444444",
  clientSecret: "abc~secret",
  ...patch,
});

describe("redirectUriOf", () => {
  it("is the same string the server computes (test/worker/oauth/providers.test.ts writes the same values)", () => {
    expect(redirectUriOf("https://sync.example.com", "gdrive")).toBe("https://sync.example.com/api/oauth/callback/gdrive");
    expect(redirectUriOf("https://sync.example.com:8443/some/path?q=1", "onedrive")).toBe(
      "https://sync.example.com:8443/api/oauth/callback/onedrive",
    );
  });
});

describe("registrationSteps", () => {
  it("Google: the exact redirect URI, the Drive scope, Web application, and the publishing status in bold", () => {
    const steps = registrationSteps("gdrive", ORIGIN);
    const text = steps.map((s) => `${s.title}\n${s.body}\n${s.copy ?? ""}`).join("\n");
    expect(steps.some((s) => s.copy === "https://sync.example.com/api/oauth/callback/gdrive" && s.copyLabel === "Redirect URI")).toBe(true);
    expect(steps.some((s) => s.copy === "https://www.googleapis.com/auth/drive")).toBe(true);
    expect(GOOGLE_SCOPE).toBe("https://www.googleapis.com/auth/drive");
    expect(text).toContain("**In production**");
    expect(text).toContain("**Internal**");
    expect(text).toMatch(/Testing.*7 days/);
    // The three choices of docs/providers/gdrive.md step 4: Testing with test users and a
    // reconnect every 7 days, In production after the Branding page, Internal on Workspace.
    expect(text).toContain("Choose the publishing status");
    expect(text).toContain("**Testing**");
    expect(text).toContain("Test users");
    expect(text).toMatch(/7 days after each Connect or Reconnect/);
    expect(text).toContain("**Branding**");
    expect(text).toMatch(/homepage and a privacy policy on a domain you own/);
    expect(text).toContain("**Web application**");
    expect(text).toContain("Google hasn't verified this app");
    expect(text).toMatch(/client secret \*\*only once\*\*: copy it now \(or download the JSON\)/);
  });

  it("Microsoft: platform Web, the exact redirect URI, a client secret and its expiry, Files.ReadWrite and offline_access, account types", () => {
    const steps = registrationSteps("onedrive", ORIGIN);
    const text = steps.map((s) => `${s.title}\n${s.body}`).join("\n");
    expect(steps.some((s) => s.copy === "https://sync.example.com/api/oauth/callback/onedrive" && s.copyLabel === "Redirect URI")).toBe(true);
    expect(text).toContain("**Web**");
    expect(text).toContain("**Files.ReadWrite**");
    expect(text).toContain("**offline_access**");
    expect(text).toMatch(/client secret/i);
    expect(text).toMatch(/expiry date/);
    expect(text).toContain("Supported account types");
    expect(text).toMatch(/needs a Microsoft Entra tenant, also for a personal account/);
    expect(text).not.toContain("Files.ReadWrite.All**");
  });

  it("follows the page's origin", () => {
    const steps = registrationSteps("onedrive", "http://localhost:8787");
    expect(steps.some((s) => s.copy === "http://localhost:8787/api/oauth/callback/onedrive")).toBe(true);
  });
});

describe("the Google form's note", () => {
  it("names full Drive access, the trash and the storage it still uses", () => {
    expect(GOOGLE_ACCESS_NOTE).toMatch(/full Drive access/);
    expect(GOOGLE_ACCESS_NOTE).toMatch(/trash/);
    expect(GOOGLE_ACCESS_NOTE).toMatch(/still count against your storage until the trash is emptied/);
  });
});

describe("boldSegments", () => {
  it("splits at ** pairs and keeps an unpaired marker as typed", () => {
    expect(boldSegments("a **b** c")).toEqual([
      { text: "a ", bold: false },
      { text: "b", bold: true },
      { text: " c", bold: false },
    ]);
    expect(boldSegments("**x**")).toEqual([{ text: "x", bold: true }]);
    expect(boldSegments("a ** b")).toEqual([{ text: "a ** b", bold: false }]);
  });
});

describe("richSegments: the console addresses of the setup steps are links (plan 2026-11-29-pcloud-api, 10.12)", () => {
  const TABLE: Record<string, string> = {
    "console.cloud.google.com": "https://console.cloud.google.com/",
    "entra.microsoft.com": "https://entra.microsoft.com/",
    "portal.azure.com": "https://portal.azure.com/",
    "dropbox.com/developers/apps": "https://www.dropbox.com/developers/apps",
    "www.dropbox.com/developers/apps": "https://www.dropbox.com/developers/apps",
    "docs.pcloud.com/my_apps": "https://docs.pcloud.com/my_apps",
  };
  const links = (text: string) => richSegments(text).filter((p) => p.href !== undefined);
  /** The text of every segment, joined: the text as boldSegments shows it, nothing lost or added. */
  const joined = (text: string) => richSegments(text).map((p) => p.text).join("");
  const plain = (text: string) => boldSegments(text).map((p) => p.text).join("");

  it("the table is exactly this", () => {
    expect({ ...CONSOLE_LINKS }).toEqual(TABLE);
    expect(Object.isFrozen(CONSOLE_LINKS)).toBe(true);
  });

  it("each address, as it stands in the real steps of its type, is one link segment with exactly its href; every other character is unchanged text", () => {
    const expected: Record<"gdrive" | "onedrive" | "dropbox" | "pcloud", string[]> = {
      gdrive: ["console.cloud.google.com"],
      onedrive: ["entra.microsoft.com", "portal.azure.com"],
      dropbox: ["dropbox.com/developers/apps"],
      pcloud: ["docs.pcloud.com/my_apps"],
    };
    for (const type of ["gdrive", "onedrive", "dropbox", "pcloud"] as const) {
      const found: string[] = [];
      for (const step of registrationSteps(type, ORIGIN)) {
        expect(joined(step.body), `${type}: ${step.title}`).toBe(plain(step.body));
        for (const l of links(step.body)) {
          expect(l.href, l.text).toBe(TABLE[l.text]);
          found.push(l.text);
        }
        // The bold of every character is the bold boldSegments gives it.
        const bold = richSegments(step.body).flatMap((p) => [...p.text].map(() => p.bold));
        expect(bold).toEqual(boldSegments(step.body).flatMap((p) => [...p.text].map(() => p.bold)));
      }
      expect(found, type).toEqual(expected[type]);
    }
  });

  it("an address inside a sentence, before a comma, inside brackets, before a full stop and inside bold", () => {
    expect(richSegments("In console.cloud.google.com, create a project")).toEqual([
      { text: "In ", bold: false },
      { text: "console.cloud.google.com", bold: false, href: "https://console.cloud.google.com/" },
      { text: ", create a project", bold: false },
    ]);
    expect(richSegments("In entra.microsoft.com (or portal.azure.com), open")).toEqual([
      { text: "In ", bold: false },
      { text: "entra.microsoft.com", bold: false, href: "https://entra.microsoft.com/" },
      { text: " (or ", bold: false },
      { text: "portal.azure.com", bold: false, href: "https://portal.azure.com/" },
      { text: "), open", bold: false },
    ]);
    expect(richSegments("Open the console (dropbox.com/developers/apps).")).toEqual([
      { text: "Open the console (", bold: false },
      { text: "dropbox.com/developers/apps", bold: false, href: "https://www.dropbox.com/developers/apps" },
      { text: ").", bold: false },
    ]);
    expect(richSegments("Go to **www.dropbox.com/developers/apps** now.")).toEqual([
      { text: "Go to ", bold: false },
      { text: "www.dropbox.com/developers/apps", bold: true, href: "https://www.dropbox.com/developers/apps" },
      { text: " now.", bold: false },
    ]);
    expect(richSegments("**Open console.cloud.google.com first**")).toEqual([
      { text: "Open ", bold: true },
      { text: "console.cloud.google.com", bold: true, href: "https://console.cloud.google.com/" },
      { text: " first", bold: true },
    ]);
    expect(richSegments("portal.azure.com")).toEqual([{ text: "portal.azure.com", bold: false, href: "https://portal.azure.com/" }]);
    // pCloud's step: inside brackets, after bold words.
    expect(richSegments("open **My Apps** (docs.pcloud.com/my_apps). Choose")).toEqual([
      { text: "open ", bold: false },
      { text: "My Apps", bold: true },
      { text: " (", bold: false },
      { text: "docs.pcloud.com/my_apps", bold: false, href: "https://docs.pcloud.com/my_apps" },
      { text: "). Choose", bold: false },
    ]);
  });

  it("these stay text: an address that goes on, one with something before it, one written with http://, other hosts of the same firms, any other address", () => {
    for (const text of [
      "console.cloud.google.com.example.org",
      "dropbox.com/developers/apps/x",
      "dropbox.com/developers/apps-x",
      "dropbox.com/developers/apps_x",
      "entra.microsoft.com2",
      "evil-console.cloud.google.com",
      "notdropbox.com/developers/apps",
      "x.entra.microsoft.com",
      "x_portal.azure.com",
      "x/portal.azure.com",
      "docs.pcloud.com/my_apps2",
      "docs.pcloud.com/my_apps/x",
      "docs.pcloud.com/my_apps.json",
      "xdocs.pcloud.com/my_apps",
      "http://console.cloud.google.com",
      "https://console.cloud.google.com",
      "accounts.google.com",
      "my.pcloud.com",
      "docs.pcloud.com",
      "docs.pcloud.com/methods",
      "cloud.google.com",
      "login.microsoftonline.com",
      "dropbox.com",
      "www.dropbox.com/developers",
      "example.com",
      "storagerelay.com",
      "see https://example.org/ and evil.example",
    ]) {
      expect(richSegments(text), text).toEqual([{ text, bold: false }]);
      expect(richSegments(`In ${text}, then`), text).toEqual([{ text: `In ${text}, then`, bold: false }]);
    }
  });

  it("every href is https:// and a value of the table, never built from the text that matched", () => {
    const values = new Set(Object.values(TABLE));
    const texts = [
      ...(["gdrive", "onedrive", "dropbox", "pcloud"] as const).flatMap((t) => registrationSteps(t, ORIGIN).map((s) => s.body)),
      "CONSOLE.CLOUD.GOOGLE.COM",
      "Console.Cloud.Google.Com",
      "console.cloud.google.com/evil",
      "console.cloud.google.com?x=1",
      "console.cloud.google.com#x",
    ];
    for (const text of texts) {
      for (const l of links(text)) {
        expect(l.href!.startsWith("https://"), l.text).toBe(true);
        expect(values.has(l.href!), l.text).toBe(true);
      }
    }
    // Another case, or more after it, is not an entry of the table: the target is never the text's.
    expect(links("CONSOLE.CLOUD.GOOGLE.COM")).toEqual([]);
    expect(links("console.cloud.google.com/evil")).toEqual([]);
    // A query or a fragment after the address is text; the link is the table's own.
    expect(richSegments("console.cloud.google.com?x=1")).toEqual([
      { text: "console.cloud.google.com", bold: false, href: "https://console.cloud.google.com/" },
      { text: "?x=1", bold: false },
    ]);
  });

  it("(M9) with @ around it, the address is still a link to the table's target and the rest is plain text", () => {
    expect(richSegments("x@console.cloud.google.com")).toEqual([
      { text: "x@", bold: false },
      { text: "console.cloud.google.com", bold: false, href: "https://console.cloud.google.com/" },
    ]);
    expect(richSegments("console.cloud.google.com@evil.example")).toEqual([
      { text: "console.cloud.google.com", bold: false, href: "https://console.cloud.google.com/" },
      { text: "@evil.example", bold: false },
    ]);
  });

  it("an unpaired ** is shown as typed, its addresses still links", () => {
    expect(richSegments("a ** portal.azure.com")).toEqual([
      { text: "a ** ", bold: false },
      { text: "portal.azure.com", bold: false, href: "https://portal.azure.com/" },
    ]);
  });

  it("the Remotes page renders a segment with href as a link that opens in a new tab, bold or not as the segment says", () => {
    const pages = import.meta.glob("../../web/src/pages/Remotes.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    const source = Object.values(pages)[0] ?? "";
    expect(source).toMatch(/\{richSegments\(props\.text\)\.map\(\(p, i\) => \(\s*<RichPiece key=\{i\} piece=\{p\} \/>\s*\)\)\}/);
    expect(source).toMatch(/<a href=\{piece\.href\} target="_blank" rel="noopener noreferrer">\s*\{piece\.text\}\s*<\/a>/);
    expect(source).toContain("return piece.bold ? <strong>{inner}</strong> : <span>{inner}</span>;");
    expect(source).not.toContain("boldSegments(");
  });
});

describe("validateOAuthDraft", () => {
  it("accepts complete drafts", () => {
    expect(validateOAuthDraft(drive(), { reconnect: false })).toEqual({});
    expect(validateOAuthDraft(onedrive(), { reconnect: false })).toEqual({});
    expect(validateOAuthDraft(onedrive({ tenant: "contoso.onmicrosoft.com" }), { reconnect: false })).toEqual({});
    expect(validateOAuthDraft(onedrive({ tenant: "11111111-2222-3333-4444-555555555555" }), { reconnect: false })).toEqual({});
  });

  it("requires name, client id and client secret", () => {
    const errors = validateOAuthDraft(emptyOAuthDraft("gdrive"), { reconnect: false });
    expect(Object.keys(errors)).toEqual(["name", "clientId", "clientSecret"]);
    expect(validateOAuthDraft(drive({ name: "   " }), { reconnect: false })).toHaveProperty("name");
    expect(validateOAuthDraft(drive({ clientSecret: " " }), { reconnect: false })).toHaveProperty("clientSecret");
  });

  it("lists the errors in the form's field order, so the first key is the topmost invalid field", () => {
    const blank: OAuthDraft = { ...emptyOAuthDraft("onedrive"), tenant: "" };
    expect(Object.keys(validateOAuthDraft(blank, { reconnect: false }))).toEqual(["name", "clientId", "clientSecret", "tenant"]);
    expect(Object.keys(validateOAuthDraft(drive({ name: "", clientSecret: "a\u0000" }), { reconnect: false }))).toEqual(["name", "clientSecret"]);
    expect(Object.keys(validateOAuthDraft(onedrive({ clientSecret: "", tenant: "a/b" }), { reconnect: false }))).toEqual(["clientSecret", "tenant"]);
  });

  it("refuses spaces in the client id, control characters, and over-long values", () => {
    expect(validateOAuthDraft(drive({ clientId: "a b" }), { reconnect: false })).toHaveProperty("clientId");
    expect(validateOAuthDraft(drive({ clientId: "x".repeat(513) }), { reconnect: false })).toHaveProperty("clientId");
    expect(validateOAuthDraft(drive({ clientSecret: "a\u0000b" }), { reconnect: false })).toHaveProperty("clientSecret");
    expect(validateOAuthDraft(drive({ name: "x".repeat(101) }), { reconnect: false })).toHaveProperty("name");
    expect(validateOAuthDraft(drive({ name: "a\nb" }), { reconnect: false })).toHaveProperty("name");
  });

  it("checks the OneDrive tenant like the server (letters, digits, '.' and '-', alphanumeric at both ends)", () => {
    for (const tenant of ["", "a/b", "..", ".", "-x", "x-", "a b", "a%2Fb"]) {
      expect(validateOAuthDraft(onedrive({ tenant }), { reconnect: false }), tenant).toHaveProperty("tenant");
    }
    for (const tenant of ["consumers", "organizations", "common", "contoso.com"]) {
      expect(validateOAuthDraft(onedrive({ tenant }), { reconnect: false }), tenant).toEqual({});
    }
    // Google has no tenant.
    expect(validateOAuthDraft(drive({ tenant: "" }), { reconnect: false })).toEqual({});
  });

  it("a reconnect checks only the client secret, which may be empty", () => {
    const blank: OAuthDraft = { ...emptyOAuthDraft("onedrive"), tenant: "" };
    expect(validateOAuthDraft(blank, { reconnect: true })).toEqual({});
    expect(validateOAuthDraft({ ...blank, clientSecret: "new" }, { reconnect: true })).toEqual({});
    expect(validateOAuthDraft({ ...blank, clientSecret: "a\u0007" }, { reconnect: true })).toHaveProperty("clientSecret");
  });
});

describe("startBody", () => {
  it("connect: type, trimmed name and client; the tenant only for OneDrive", () => {
    expect(startBody(drive({ name: "  My Drive ", clientId: " id ", clientSecret: " s \n" }))).toEqual({
      type: "gdrive",
      name: "My Drive",
      config: { clientId: "id", clientSecret: "s", encodeNames: true },
    });
    expect(startBody(onedrive({ tenant: "organizations" }))).toEqual({
      type: "onedrive",
      name: "OneDrive",
      config: { clientId: "00000000-1111-2222-3333-444444444444", clientSecret: "abc~secret", tenant: "organizations", encodeNames: true },
    });
  });

  it("a new connect draft has the option on and startBody sends config.encodeNames", () => {
    for (const type of ["gdrive", "onedrive"] as const) expect(emptyOAuthDraft(type).encodeNames, type).toBe(true);
    expect(startBody(drive())).toMatchObject({ config: { encodeNames: true } });
    expect(startBody(drive({ encodeNames: false }))).toMatchObject({ config: { encodeNames: false } });
    expect(startBody(onedrive({ encodeNames: false }))).toMatchObject({ type: "onedrive", config: { tenant: "consumers", encodeNames: false } });
  });

  it("a reconnect body never sends it", () => {
    for (const encodeNames of [true, false]) {
      expect(startBody(drive({ encodeNames, clientSecret: "" }), "r1")).toEqual({ remoteId: "r1" });
      expect(startBody(onedrive({ encodeNames, clientSecret: "new" }), "r1")).toEqual({ remoteId: "r1", config: { clientSecret: "new" } });
    }
  });

  it("reconnect: the remote id, and the client secret only when one was typed", () => {
    expect(startBody(emptyOAuthDraft("gdrive"), "r1")).toEqual({ remoteId: "r1" });
    expect(startBody({ ...emptyOAuthDraft("gdrive"), clientSecret: "  " }, "r1")).toEqual({ remoteId: "r1" });
    expect(startBody({ ...emptyOAuthDraft("onedrive"), clientSecret: "new" }, "r1")).toEqual({ remoteId: "r1", config: { clientSecret: "new" } });
  });
});

describe("emptyOAuthDraft and account types", () => {
  it("starts OneDrive with personal accounts", () => {
    expect(emptyOAuthDraft("onedrive")).toEqual({ type: "onedrive", name: "", clientId: "", clientSecret: "", tenant: "consumers", encodeNames: true, appFrom: null });
    expect(accountTypeOf("consumers")).toBe("consumers");
    expect(accountTypeOf("organizations")).toBe("organizations");
    expect(accountTypeOf("common")).toBe("common");
    expect(accountTypeOf("contoso.com")).toBe("tenant");
    expect(accountTypeOf("")).toBe("tenant");
  });
});

describe("isAuthorizeUrl", () => {
  it("allows https on accounts.google.com and login.microsoftonline.com only", () => {
    expect(isAuthorizeUrl("https://accounts.google.com/o/oauth2/v2/auth?client_id=x")).toBe(true);
    expect(isAuthorizeUrl("https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize?x=1")).toBe(true);
  });

  it("refuses other hosts, http, javascript:, credentials, ports and junk", () => {
    for (const url of [
      "http://accounts.google.com/o/oauth2/v2/auth",
      "javascript:alert(1)",
      "https://accounts.google.com.evil.example/o/oauth2",
      "https://evil.example/https://accounts.google.com/",
      "https://user:pw@accounts.google.com/",
      "https://accounts.google.com:8443/",
      "https://login.microsoftonline.com.evil.example/",
      "https://login.live.com/",
      "//accounts.google.com/",
      "data:text/html,hi",
      "",
      "not a url",
    ]) {
      expect(isAuthorizeUrl(url), url).toBe(false);
    }
  });
});

describe("callbackNotice", () => {
  it("success: the remote id", () => {
    expect(callbackNotice("?connected=0b6f0d3a-1c2d-4e5f-8a9b-0c1d2e3f4a5b")).toEqual({
      kind: "ok",
      remoteId: "0b6f0d3a-1c2d-4e5f-8a9b-0c1d2e3f4a5b",
    });
  });

  it("every error code has its own fixed, actionable text", () => {
    const texts = new Set<string>();
    for (const code of ERROR_CODES) {
      const n = callbackNotice(`?oauth_error=${code}`);
      expect(n?.kind, code).toBe("error");
      const text = n?.kind === "error" ? n.text : "";
      expect(text, code).not.toBe(CALLBACK_ERROR_UNKNOWN);
      expect(text.length, code).toBeGreaterThan(20);
      texts.add(text);
    }
    expect(texts.size).toBe(ERROR_CODES.length);
  });

  it("the provider text covers a provider error as well as a failed first call", () => {
    const n = callbackNotice("?oauth_error=provider");
    expect(n?.kind === "error" ? n.text : "").toMatch(/provider reported an error/);
  });

  it("an unknown code gets the generic text, and nothing from the URL is echoed", () => {
    for (const code of ["", "nope", "<script>alert(1)</script>", "__proto__", "toString", "constructor"]) {
      const n = callbackNotice(`?oauth_error=${encodeURIComponent(code)}`);
      expect(n, code).toEqual({ kind: "error", text: CALLBACK_ERROR_UNKNOWN });
    }
  });

  it("an error wins over a connected id; nothing, or an id that is not one of ours, is null", () => {
    expect(callbackNotice("?connected=r1&oauth_error=denied")?.kind).toBe("error");
    expect(callbackNotice("")).toBeNull();
    expect(callbackNotice("?other=1")).toBeNull();
    expect(callbackNotice("?connected=")).toBeNull();
    expect(callbackNotice("?connected=%3Cb%3Ex%3C%2Fb%3E")).toBeNull();
    expect(callbackNotice(`?connected=${"a".repeat(65)}`)).toBeNull();
  });

  it("searchWithoutCallback drops only the callback keys", () => {
    expect(searchWithoutCallback("?connected=r1")).toBe("");
    expect(searchWithoutCallback("?oauth_error=denied&tab=2")).toBe("?tab=2");
    expect(searchWithoutCallback("")).toBe("");
  });
});

describe("callbackNotice: the retry token of a kept sign-in", () => {
  const TOKEN = "A".repeat(43);
  const denied = callbackNotice("?oauth_error=denied");
  const deniedText = denied?.kind === "error" ? denied.text : "";

  it("an error with a token-shaped retry keeps it beside the code's text", () => {
    expect(deniedText.length).toBeGreaterThan(20);
    expect(callbackNotice(`?oauth_error=denied&retry=${TOKEN}`)).toEqual({ kind: "error", text: deniedText, retry: TOKEN });
    // The real token's alphabet (base64url), and both length bounds.
    const b64url = "aZ09-_".repeat(6).slice(0, 32);
    expect(callbackNotice(`?oauth_error=denied&retry=${b64url}`)).toEqual({ kind: "error", text: deniedText, retry: b64url });
    expect(callbackNotice(`?oauth_error=denied&retry=${"b".repeat(128)}`)).toEqual({ kind: "error", text: deniedText, retry: "b".repeat(128) });
  });

  it("a retry value that is not a token's shape is dropped (no retry key at all)", () => {
    for (const bad of ["A".repeat(31), "A".repeat(129), `${"A".repeat(40)}%2Fx`, `${"A".repeat(40)}+x`, `${"A".repeat(40)}%20x`, ""]) {
      const n = callbackNotice(`?oauth_error=denied&retry=${bad}`);
      expect(n, bad).toEqual({ kind: "error", text: deniedText });
      expect(n !== null && "retry" in n, bad).toBe(false);
    }
  });

  it("a retry beside a success, or without an error, is ignored", () => {
    const id = "0b6f0d3a-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
    const ok = callbackNotice(`?connected=${id}&retry=${TOKEN}`);
    expect(ok).toEqual({ kind: "ok", remoteId: id });
    expect(ok !== null && "retry" in ok).toBe(false);
    expect(callbackNotice(`?retry=${TOKEN}`)).toBeNull();
  });

  it("an unknown code with a valid token keeps the token and the generic text", () => {
    expect(callbackNotice(`?oauth_error=nope&retry=${TOKEN}`)).toEqual({ kind: "error", text: CALLBACK_ERROR_UNKNOWN, retry: TOKEN });
  });

  it("no retry key when the query has none, for every code", () => {
    for (const code of ERROR_CODES) {
      const n = callbackNotice(`?oauth_error=${code}`);
      expect(n, code).toEqual({ kind: "error", text: n?.kind === "error" ? n.text : "" });
      expect(n !== null && "retry" in n, code).toBe(false);
    }
  });

  it("the token leaves the address with the code", () => {
    expect(CALLBACK_KEYS).toContain("retry");
    expect(searchWithoutCallback("?oauth_error=denied&retry=x&tab=1")).toBe("?tab=1");
    expect(searchWithoutCallback(`?retry=${TOKEN}`)).toBe("");
  });
});

describe("Try again and Edit texts", () => {
  it("retry_gone has its own fixed text, whatever the message", () => {
    expect(retryFailureText("retry_gone", "anything")).toBe(RETRY_GONE_TEXT);
    expect(RETRY_GONE_TEXT).toContain("15 minutes");
    expect(RETRY_GONE_TEXT).not.toContain("anything");
  });

  it("any other failure shows the API's message as a sentence, then points at Edit", () => {
    expect(retryFailureText("name_taken", "a remote with this name already exists")).toBe(
      "A remote with this name already exists. Use Edit to change the details.",
    );
    expect(retryFailureText(undefined, "Network error")).toBe("Network error. Use Edit to change the details.");
    expect(retryFailureText("remote_gone", "The remote was deleted.")).toBe("The remote was deleted. Use Edit to change the details.");
  });

  it("a failure that keeps the token (Try again still shown) offers Try again as well as Edit", () => {
    expect(retryFailureText("network", "Network error")).toBe("Network error. Try again, or use Edit to change the details.");
    expect(retryFailureText("access_denied", "Your sign-in has expired")).toBe(
      "Your sign-in has expired. Try again, or use Edit to change the details.",
    );
    // Every code whose text offers Try again keeps the token, and the other way round.
    for (const code of ["network", "access_denied", "retry_gone", "name_taken", "internal", undefined]) {
      const text = retryFailureText(code, "Failed");
      expect(text.includes("Try again"), String(code)).toBe(retryKeepsToken(code));
    }
  });

  it("a failure that may not have reached the Worker keeps the token (the kept request is still there); any other drops it", () => {
    expect(retryKeepsToken("network")).toBe(true);
    expect(retryKeepsToken("access_denied")).toBe(true);
    for (const code of ["retry_gone", "name_taken", "remote_gone", "internal", "bad_response", "invalid_config", undefined]) {
      expect(retryKeepsToken(code), String(code)).toBe(false);
    }
  });

  it("which buttons go under the return's notice", () => {
    const none = { tokenHeld: false, retrying: false, memoRestored: false, retryFailed: false };
    expect(retryButtons(none)).toEqual({ tryAgain: false, edit: false });
    expect(retryButtons({ ...none, tokenHeld: true })).toEqual({ tryAgain: true, edit: true });
    // While a Try again is in flight (the token is already taken from the page).
    expect(retryButtons({ ...none, retrying: true })).toEqual({ tryAgain: true, edit: true });
    expect(retryButtons({ ...none, memoRestored: true })).toEqual({ tryAgain: false, edit: true });
    // A failed Try again says "Use Edit…": Edit stays, also with no memo and no token left.
    expect(retryButtons({ ...none, retryFailed: true })).toEqual({ tryAgain: false, edit: true });
    expect(retryButtons({ ...none, retryFailed: true, tokenHeld: true })).toEqual({ tryAgain: true, edit: true });
  });

  it("labels and the hint", () => {
    expect(TRY_AGAIN_LABEL).toBe("Try again");
    expect(EDIT_LABEL).toBe("Edit");
    expect(TRY_AGAIN_HINT).toContain("nothing has to be typed");
    expect(TRY_AGAIN_HINT).toContain("never kept in this browser");
  });
});

describe("remote rows", () => {
  it("reconnectText by reason", () => {
    expect(reconnectText("revoked")).toMatch(/revoked or has expired/);
    expect(reconnectText("client_rejected")).toMatch(/client secret/);
    expect(reconnectText(undefined)).toMatch(/Reconnect/);
  });

  it("oauthLocation: provider, OneDrive drive type, account", () => {
    expect(oauthLocation("gdrive", { account: "me@example.com", clientId: "x" })).toBe("Google Drive · me@example.com");
    expect(oauthLocation("onedrive", { account: "me@outlook.com", driveType: "personal" })).toBe("OneDrive · personal · me@outlook.com");
    expect(oauthLocation("onedrive", { account: "me@contoso.com", driveType: "business" })).toBe("OneDrive · work or school · me@contoso.com");
    expect(oauthLocation("onedrive", null)).toBe("OneDrive");
  });

  it("oauthFieldOfError maps the server's start errors to fields", () => {
    expect(oauthFieldOfError("name_taken", "A remote with this name already exists")).toBe("name");
    expect(oauthFieldOfError("invalid_name", "Name is required")).toBe("name");
    expect(oauthFieldOfError("invalid_config", "ClientId must not contain spaces or control characters")).toBe("clientId");
    expect(oauthFieldOfError("invalid_config", "ClientSecret is required")).toBe("clientSecret");
    expect(oauthFieldOfError("invalid_config", 'Tenant must be a tenant id, a domain, or "consumers"')).toBe("tenant");
    expect(oauthFieldOfError("invalid_config", "Type must be ...")).toBeUndefined();
    // The appFrom select answers for a source whose stored settings cannot be read (connect with appFrom).
    expect(oauthFieldOfError("remote_credentials_unreadable", "x")).toBe("appFrom");
  });
});

describe("oauthDraftFromImported (settings import, OWNER QUESTION 1 option A)", () => {
  it("oauthDraftFromImported takes the file's value, off when absent", () => {
    for (const type of ["gdrive", "onedrive"] as const) {
      expect(oauthDraftFromImported(type, "n", { clientId: "c", encodeNames: true }).encodeNames, type).toBe(true);
      expect(oauthDraftFromImported(type, "n", { clientId: "c", encodeNames: false }).encodeNames, type).toBe(false);
      expect(oauthDraftFromImported(type, "n", { clientId: "c" }).encodeNames, type).toBe(false);
      expect(oauthDraftFromImported(type, "n", { clientId: "c", encodeNames: "true" }).encodeNames, type).toBe(false);
      expect(oauthDraftFromImported(type, "n", null).encodeNames, type).toBe(false);
    }
  });

  it("oauthDraftFromImported: name, client ID and tenant from the file, the secret empty; a OneDrive tenant id selects 'One organisation'; a missing tenant falls back to the form's default", () => {
    const drive = oauthDraftFromImported("gdrive", "My Drive", {
      clientId: "123-abc.apps.googleusercontent.com",
      account: "me@example.com",
    });
    expect(drive).toEqual({ ...emptyOAuthDraft("gdrive"), name: "My Drive", clientId: "123-abc.apps.googleusercontent.com", encodeNames: false });
    expect(drive.clientSecret).toBe("");
    // The account name is not part of the form: the sign-in decides the account.
    expect(JSON.stringify(drive)).not.toContain("me@example.com");

    const tenantId = "11111111-2222-3333-4444-555555555555";
    const work = oauthDraftFromImported("onedrive", "Work", {
      clientId: "00000000-0000-0000-0000-000000000001",
      tenant: tenantId,
      account: "me@contoso.com",
      driveType: "business",
    });
    expect(work).toEqual({
      type: "onedrive",
      name: "Work",
      clientId: "00000000-0000-0000-0000-000000000001",
      clientSecret: "",
      tenant: tenantId,
      encodeNames: false,
      appFrom: null,
    });
    expect(accountTypeOf(work.tenant)).toBe("tenant");
    expect(ACCOUNT_TYPES.find((a) => a.value === accountTypeOf(work.tenant))?.label).toBe("One organisation");
    expect(accountTypeOf(oauthDraftFromImported("onedrive", "w", { clientId: "c", tenant: "organizations" }).tenant)).toBe("organizations");

    const noTenant = oauthDraftFromImported("onedrive", "Personal", { clientId: "c" });
    expect(noTenant.tenant).toBe(emptyOAuthDraft("onedrive").tenant);
    expect(oauthDraftFromImported("onedrive", "p", { clientId: "c", tenant: 7 }).tenant).toBe(emptyOAuthDraft("onedrive").tenant);
    expect(oauthDraftFromImported("onedrive", "p", null)).toEqual({ ...emptyOAuthDraft("onedrive"), name: "p", encodeNames: false });

    // A secret written into the file by hand is never taken.
    const hand = oauthDraftFromImported("gdrive", "d", { clientId: "c", clientSecret: "hand-written-secret", refreshToken: "hand-written-token" });
    expect(hand.clientSecret).toBe("");
    expect(JSON.stringify(hand)).not.toContain("hand-written");

    // The pre-filled form is valid once the secret is pasted.
    expect(validateOAuthDraft({ ...work, clientSecret: "pasted" }, { reconnect: false })).toEqual({});
  });
});

/* ------------------------------------------------------------------ reusing the app of an existing remote */

const GCLIENT = "111-photos.apps.googleusercontent.com";
const GCLIENT2 = "222-other.apps.googleusercontent.com";
const MSCLIENT = "00000000-1111-2222-3333-444444444444";

const row = (id: string, name: string, type: PublicRemote["type"], config: Record<string, unknown> | null, patch: Partial<PublicRemote> = {}): PublicRemote => ({
  id,
  name,
  type,
  config,
  hasSecret: config !== null,
  ...patch,
});

const gd = (id: string, name: string, clientId = GCLIENT, patch: Partial<PublicRemote> = {}) =>
  row(id, name, "gdrive", { clientId, account: `${id}@example.com`, encodeNames: true, clientSecret: null, refreshToken: null }, { auth: "ok", ...patch });
const od = (id: string, name: string, tenant: unknown, clientId = MSCLIENT, patch: Partial<PublicRemote> = {}) =>
  row(id, name, "onedrive", { clientId, tenant, account: `${id}@outlook.com`, driveType: "personal", clientSecret: null, refreshToken: null }, { auth: "ok", ...patch });
const rejected: Partial<PublicRemote> = { auth: "reconnect", reconnectReason: "client_rejected" };

const choice = (patch: Partial<AppChoice>): AppChoice => ({ remoteId: "g1", clientId: GCLIENT, tenant: null, names: ["Photos"], needsSecret: false, ...patch });

describe("appChoices", () => {
  it("groups the remotes of one type and client ID into one choice with every name, in list order", () => {
    const remotes = [gd("g1", "Photos"), gd("g2", "Work")];
    expect(appChoices(remotes, "gdrive")).toEqual([{ remoteId: "g1", clientId: GCLIENT, tenant: null, names: ["Photos", "Work"], needsSecret: false }]);
  });

  it("two client IDs make two choices, in the order their first remote appears", () => {
    const remotes = [gd("g1", "Photos", GCLIENT2), gd("g2", "Work"), gd("g3", "Music", GCLIENT2)];
    const choices = appChoices(remotes, "gdrive");
    expect(choices.map((c) => [c.clientId, c.remoteId, c.names])).toEqual([
      [GCLIENT2, "g1", ["Photos", "Music"]],
      [GCLIENT, "g2", ["Work"]],
    ]);
  });

  it("skips other types, an unreadable config and a missing or empty client ID", () => {
    const remotes = [
      row("s1", "Archive", "s3", { bucket: "b", clientId: GCLIENT }),
      od("o1", "Personal", "consumers", GCLIENT),
      row("g0", "Broken", "gdrive", null),
      row("g9", "NoClient", "gdrive", { account: "x@example.com" }),
      row("g8", "EmptyClient", "gdrive", { clientId: "" }),
      row("g7", "NumberClient", "gdrive", { clientId: 7 }),
      gd("g1", "Photos"),
    ];
    expect(appChoices(remotes, "gdrive")).toEqual([{ remoteId: "g1", clientId: GCLIENT, tenant: null, names: ["Photos"], needsSecret: false }]);
    expect(appChoices([], "gdrive")).toEqual([]);
    expect(appChoices([gd("g1", "Photos")], "onedrive")).toEqual([]);
  });

  it("OneDrive splits one client ID by tenant; a tenant that is not a string counts as common", () => {
    const remotes = [od("o1", "Personal", "consumers"), od("o2", "Work", "organizations"), od("o3", "Home", "consumers"), od("o4", "Old", undefined)];
    expect(appChoices(remotes, "onedrive")).toEqual([
      { remoteId: "o1", clientId: MSCLIENT, tenant: "consumers", names: ["Personal", "Home"], needsSecret: false },
      { remoteId: "o2", clientId: MSCLIENT, tenant: "organizations", names: ["Work"], needsSecret: false },
      { remoteId: "o4", clientId: MSCLIENT, tenant: "common", names: ["Old"], needsSecret: false },
    ]);
  });

  it("remoteId skips a remote flagged client_rejected when another of the group is fine; needsSecret only when all are flagged", () => {
    const some = appChoices([gd("g1", "Photos", GCLIENT, rejected), gd("g2", "Work")], "gdrive");
    expect(some).toEqual([{ remoteId: "g2", clientId: GCLIENT, tenant: null, names: ["Photos", "Work"], needsSecret: false }]);

    const all = appChoices([gd("g1", "Photos", GCLIENT, rejected), gd("g2", "Work", GCLIENT, rejected)], "gdrive");
    expect(all).toEqual([{ remoteId: "g1", clientId: GCLIENT, tenant: null, names: ["Photos", "Work"], needsSecret: true }]);

    // A revoked refresh token is the account's, not the app's: the app is still usable.
    const revoked = appChoices([gd("g1", "Photos", GCLIENT, { auth: "reconnect", reconnectReason: "revoked" })], "gdrive");
    expect(revoked[0]?.needsSecret).toBe(false);
  });

  it("holds only the id, client ID, tenant and names: no account", () => {
    for (const type of ["gdrive", "onedrive"] as const) {
      const choices = appChoices([gd("g1", "Photos"), od("o1", "Personal", "consumers")], type);
      expect(choices, type).toHaveLength(1);
      expect(Object.keys(choices[0]!).sort(), type).toEqual(["clientId", "names", "needsSecret", "remoteId", "tenant"]);
      expect(JSON.stringify(choices), type).not.toMatch(/@example\.com|@outlook\.com/);
    }
  });
});

describe("appChoiceLabel", () => {
  it("one, two, three and four names", () => {
    expect(appChoiceLabel("gdrive", choice({ names: ["Photos"] }))).toBe("Photos");
    expect(appChoiceLabel("gdrive", choice({ names: ["Photos", "Work"] }))).toBe("Photos and Work");
    expect(appChoiceLabel("gdrive", choice({ names: ["Photos", "Work", "Music"] }))).toBe("Photos, Work and Music");
    expect(appChoiceLabel("gdrive", choice({ names: ["Photos", "Work", "Music", "Old"] }))).toBe("Photos, Work and 2 more");
  });

  it("OneDrive adds the account type's label, or the tenant itself", () => {
    expect(appChoiceLabel("onedrive", choice({ tenant: "consumers" }))).toBe("Photos · Personal");
    expect(appChoiceLabel("onedrive", choice({ tenant: "organizations", names: ["A", "B"] }))).toBe("A and B · Work or school");
    expect(appChoiceLabel("onedrive", choice({ tenant: "common" }))).toBe("Photos · Either");
    expect(appChoiceLabel("onedrive", choice({ tenant: "contoso.onmicrosoft.com" }))).toBe("Photos · contoso.onmicrosoft.com");
    // Google has no tenant.
    expect(appChoiceLabel("gdrive", choice({ tenant: null }))).toBe("Photos");
  });
});

describe("resolveApp", () => {
  const usable = choice({ remoteId: "g1", clientId: GCLIENT });
  const second = choice({ remoteId: "g2", clientId: GCLIENT2, names: ["Other"] });
  const stale = choice({ remoteId: "g3", clientId: "333-stale.apps.googleusercontent.com", names: ["Stale"], needsSecret: true });
  const blank = (patch: Partial<OAuthDraft> = {}): OAuthDraft => ({ ...emptyOAuthDraft("gdrive"), name: "New", ...patch });
  const odUsable = choice({ remoteId: "o1", clientId: MSCLIENT, tenant: "organizations" });
  const odBlank = (patch: Partial<OAuthDraft> = {}): OAuthDraft => ({ ...emptyOAuthDraft("onedrive"), name: "New", ...patch });

  const cases: [string, OAuthDraft, readonly AppChoice[], string][] = [
    ['"" means by hand, even when an app exists', blank({ appFrom: "" }), [usable], ""],
    ["a chosen usable app is kept", blank({ appFrom: "g2" }), [usable, second], "g2"],
    ["a chosen app that needs a new secret falls back to ''", blank({ appFrom: "g3" }), [usable, stale], ""],
    ["a stale id falls back to ''", blank({ appFrom: "gone" }), [usable], ""],
    ["not chosen, a client ID (settings file) that is a usable app's: that app", blank({ clientId: ` ${GCLIENT2} ` }), [usable, second], "g2"],
    ["not chosen, a client ID that is no app's: by hand", blank({ clientId: "999.apps.googleusercontent.com" }), [usable], ""],
    ["not chosen, a client ID whose app needs a new secret: by hand", blank({ clientId: stale.clientId }), [usable, stale], ""],
    ["not chosen, a typed secret: by hand", blank({ clientSecret: "typed" }), [usable], ""],
    ["not chosen, nothing typed: the first usable app", blank(), [usable, second], "g1"],
    ["a needsSecret choice is never the default", blank(), [stale, second], "g2"],
    ["not chosen, no usable app: by hand", blank(), [stale], ""],
    ["not chosen, no app at all: by hand", blank(), [], ""],
    ["OneDrive: the client ID and the tenant must both match", odBlank({ clientId: MSCLIENT, tenant: "organizations" }), [odUsable], "o1"],
    ["OneDrive: the same client ID with another tenant is not that app", odBlank({ clientId: MSCLIENT, tenant: "consumers" }), [odUsable], ""],
  ];

  for (const [title, d, choices, want] of cases) {
    it(title, () => {
      expect(resolveApp(d, choices)).toBe(want);
    });
  }
});

describe("validateOAuthDraft and startBody with an app reused", () => {
  it("only the name is checked when appFrom is set", () => {
    const reuse: OAuthDraft = { ...emptyOAuthDraft("onedrive"), name: "New", tenant: "", appFrom: "o1" };
    expect(validateOAuthDraft(reuse, { reconnect: false })).toEqual({});
    expect(Object.keys(validateOAuthDraft({ ...reuse, name: " " }, { reconnect: false }))).toEqual(["name"]);
    expect(Object.keys(validateOAuthDraft({ ...emptyOAuthDraft("gdrive"), appFrom: "g1" }, { reconnect: false }))).toEqual(["name"]);
  });

  it('with appFrom "" the old rules apply', () => {
    const byHand: OAuthDraft = { ...emptyOAuthDraft("onedrive"), tenant: "", appFrom: "" };
    expect(Object.keys(validateOAuthDraft(byHand, { reconnect: false }))).toEqual(["name", "clientId", "clientSecret", "tenant"]);
    expect(validateOAuthDraft(drive({ appFrom: "" }), { reconnect: false })).toEqual({});
  });

  it("a reconnect ignores appFrom", () => {
    expect(validateOAuthDraft({ ...emptyOAuthDraft("gdrive"), clientSecret: "a\u0007", appFrom: "g1" }, { reconnect: true })).toHaveProperty("clientSecret");
    expect(startBody({ ...emptyOAuthDraft("gdrive"), appFrom: "g1" }, "r1")).toEqual({ remoteId: "r1" });
  });

  it("reuse sends exactly type, name, appFrom and encodeNames: no client ID, secret or tenant", () => {
    const g = startBody(drive({ name: " Work ", appFrom: "g1", encodeNames: false }));
    expect(g).toEqual({ type: "gdrive", name: "Work", appFrom: "g1", config: { encodeNames: false } });
    expect(Object.keys(g)).toEqual(["type", "name", "appFrom", "config"]);
    expect(Object.keys((g as { config: object }).config)).toEqual(["encodeNames"]);
    expect(JSON.stringify(g)).not.toContain("GOCSPX-secret");
    expect(JSON.stringify(g)).not.toContain("123-abc");

    const o = startBody(onedrive({ tenant: "organizations", appFrom: "o1" }));
    expect(o).toEqual({ type: "onedrive", name: "OneDrive", appFrom: "o1", config: { encodeNames: true } });
    expect(Object.keys((o as { config: object }).config)).toEqual(["encodeNames"]);
    expect(JSON.stringify(o)).not.toContain("abc~secret");
    expect(JSON.stringify(o)).not.toContain("organizations");
  });

  it('by hand (appFrom "" or null) the bodies are as before', () => {
    for (const appFrom of ["", null]) {
      expect(startBody(drive({ appFrom }))).toEqual({
        type: "gdrive",
        name: "My Drive",
        config: { clientId: "123-abc.apps.googleusercontent.com", clientSecret: "GOCSPX-secret", encodeNames: true },
      });
    }
  });
});

describe("oauthFieldOfError and appFrom", () => {
  it("the server's appFrom refusals and an unreadable source go to the app select", () => {
    for (const message of [
      "appFrom must be a remote of the same type",
      "appFrom must be the id of a remote",
      "appFrom is not one of your remotes",
      "appFrom cannot be combined with clientId, clientSecret or tenant",
    ]) {
      expect(oauthFieldOfError("invalid_config", message), message).toBe("appFrom");
    }
    expect(
      oauthFieldOfError("remote_credentials_unreadable", "the stored settings of the chosen remote cannot be read — enter the client ID and secret instead"),
    ).toBe("appFrom");
  });
});

describe("sameAppRemotes and sameAppText", () => {
  const a = gd("g1", "Photos");
  const remotes = [a, gd("g2", "Work"), gd("g3", "Music"), gd("g4", "Old"), gd("g5", "Other", GCLIENT2), od("o1", "Personal", "consumers", GCLIENT)];

  it("the other remotes of the same type and client ID", () => {
    expect(sameAppRemotes(remotes, a).map((r) => r.id)).toEqual(["g2", "g3", "g4"]);
    expect(sameAppRemotes(remotes, remotes[4]!)).toEqual([]);
    expect(sameAppRemotes([a], a)).toEqual([]);
  });

  it("OneDrive: any tenant", () => {
    const list = [od("o1", "Personal", "consumers"), od("o2", "Work", "organizations")];
    expect(sameAppRemotes(list, list[0]!).map((r) => r.id)).toEqual(["o2"]);
  });

  it("an unreadable or non-OAuth remote shares nothing, and is never listed", () => {
    const broken = row("g0", "Broken", "gdrive", null);
    expect(sameAppRemotes([...remotes, broken], broken)).toEqual([]);
    expect(sameAppRemotes([...remotes, broken], a).map((r) => r.id)).not.toContain("g0");
    const s3 = row("s1", "Archive", "s3", { clientId: GCLIENT, bucket: "b" });
    expect(sameAppRemotes([...remotes, s3], s3)).toEqual([]);
    expect(sameAppRemotes([...remotes, s3], a).map((r) => r.id)).not.toContain("s1");
    const noClient = row("g6", "NoClient", "gdrive", { clientId: "" });
    expect(sameAppRemotes([noClient, row("g7", "Also", "gdrive", { clientId: "" })], noClient)).toEqual([]);
  });

  it("the sentence for none, one and three", () => {
    expect(sameAppText([])).toBeNull();
    expect(sameAppText(["Photos"])).toBe("This app is also used by Photos: when its client secret is renewed, Reconnect can save the new one for it too.");
    expect(sameAppText(["Photos", "Work"])).toBe("This app is also used by Photos and Work: when its client secret is renewed, Reconnect can save the new one for all of them.");
    expect(sameAppText(["Photos", "Work", "Music"])).toBe(
      "This app is also used by Photos, Work and Music: when its client secret is renewed, Reconnect can save the new one for all of them.",
    );
  });
});

describe("appFrom in new drafts", () => {
  it("is null (not chosen yet) in an empty draft and in one from a settings file", () => {
    for (const type of ["gdrive", "onedrive"] as const) {
      expect(emptyOAuthDraft(type).appFrom, type).toBeNull();
      expect(oauthDraftFromImported(type, "n", { clientId: "c" }).appFrom, type).toBeNull();
      expect(oauthDraftFromImported(type, "n", null).appFrom, type).toBeNull();
    }
  });

  it("a settings file's client ID that is an existing app opens in reuse mode (R5)", () => {
    const remotes = [gd("g1", "Photos"), od("o1", "Work", "organizations"), od("o2", "Home", "consumers")];
    const g = oauthDraftFromImported("gdrive", "Second", { clientId: GCLIENT });
    expect(resolveApp(g, appChoices(remotes, "gdrive"))).toBe("g1");
    const o = oauthDraftFromImported("onedrive", "Second", { clientId: MSCLIENT, tenant: "consumers" });
    expect(resolveApp(o, appChoices(remotes, "onedrive"))).toBe("o2");
    const other = oauthDraftFromImported("gdrive", "Elsewhere", { clientId: GCLIENT2 });
    expect(resolveApp(other, appChoices(remotes, "gdrive"))).toBe("");
  });
});

describe("a reconnect that saves its client secret for the other remotes of the app (sameApp)", () => {
  const ID = "0b6f0d3a-1c2d-4e5f-8a9b-0c1d2e3f4a5b";

  it("startBody adds sameApp: true only when asked, and only to a reconnect", () => {
    expect(startBody(drive({ clientSecret: " new " }), "r1", { sameApp: true })).toEqual({
      remoteId: "r1",
      config: { clientSecret: "new" },
      sameApp: true,
    });
    expect(startBody(onedrive({ clientSecret: "" }), "r1", { sameApp: true })).toEqual({ remoteId: "r1", sameApp: true });
    expect(startBody(drive({ clientSecret: "new" }), "r1", { sameApp: false })).toEqual({ remoteId: "r1", config: { clientSecret: "new" } });
    expect(startBody(drive({ clientSecret: "new" }), "r1")).toEqual({ remoteId: "r1", config: { clientSecret: "new" } });
    expect(startBody(drive(), undefined, { sameApp: true })).not.toHaveProperty("sameApp");
    expect(startBody(drive({ appFrom: "g1" }), undefined, { sameApp: true })).not.toHaveProperty("sameApp");
  });

  it("callbackNotice reads secret_updated and secret_failed", () => {
    expect(callbackNotice(`?connected=${ID}&secret_updated=2&secret_failed=1`)).toEqual({
      kind: "ok",
      remoteId: ID,
      secretUpdated: 2,
      secretFailed: 1,
    });
    expect(callbackNotice(`?connected=${ID}&secret_updated=0`)).toEqual({ kind: "ok", remoteId: ID, secretUpdated: 0 });
    const plain = callbackNotice(`?connected=${ID}`);
    expect(plain).toEqual({ kind: "ok", remoteId: ID });
    expect(plain).not.toHaveProperty("secretUpdated");
    expect(plain).not.toHaveProperty("secretFailed");
  });

  it("junk counts are dropped", () => {
    for (const junk of ["-1", "2x", "12345", "", "1.5", " 1", "%31"]) {
      const n = callbackNotice(`?connected=${ID}&secret_updated=${encodeURIComponent(junk)}&secret_failed=${encodeURIComponent(junk)}`);
      expect(n, junk).toEqual({ kind: "ok", remoteId: ID });
    }
    // An error still wins, and counts never come with it.
    expect(callbackNotice("?oauth_error=exchange&secret_updated=2")).toMatchObject({ kind: "error" });
  });

  it("searchWithoutCallback removes both keys", () => {
    expect(searchWithoutCallback(`?connected=${ID}&secret_updated=2&secret_failed=1`)).toBe("");
    expect(searchWithoutCallback("?secret_updated=2&tab=2&secret_failed=1")).toBe("?tab=2");
  });

  it("secretSharedText", () => {
    expect(secretSharedText(undefined, undefined)).toBeNull();
    expect(secretSharedText(0, undefined)).toBe("No other remote of this app was changed.");
    expect(secretSharedText(1, undefined)).toBe("The client secret was also saved for 1 other remote.");
    expect(secretSharedText(2, undefined)).toBe("The client secret was also saved for 2 other remotes.");
    expect(secretSharedText(3, 1)).toBe(
      "The client secret was also saved for 3 other remotes. 1 could not be changed: reconnect it with the same secret, or, if its saved settings cannot be read, delete it and connect it again.",
    );
    expect(secretSharedText(1, 2)).toBe(
      "The client secret was also saved for 1 other remote. 2 could not be changed: reconnect them with the same secret, or, if their saved settings cannot be read, delete them and connect them again.",
    );
    expect(secretSharedText(0, 1)).toBe(
      "The client secret could not be saved for 1 other remote: reconnect it with the same secret, or, if its saved settings cannot be read, delete it and connect it again.",
    );
    expect(secretSharedText(undefined, 2)).toBe(
      "The client secret could not be saved for 2 other remotes: reconnect them with the same secret, or, if their saved settings cannot be read, delete them and connect them again.",
    );
  });

  it("the checkbox's label names one remote, or counts several", () => {
    expect(shareSecretLabel(["Photos"])).toBe("Also save the client secret for Photos");
    expect(shareSecretLabel(["Photos", "Work"])).toBe("Also save the client secret for these 2 remotes");
    expect(shareSecretLabel(["Photos", "Work", "Music"])).toBe("Also save the client secret for these 3 remotes");
    expect(SHARE_SECRET_HINT).toBe("It is saved only after the sign-in succeeds, so a mistyped secret changes nothing.");
  });
});

/* ------------------------------------------------------------------ Dropbox (Dropbox plan Task 8) */

const DBX_KEY = "dbxappkey0123456";
const dropbox = (patch: Partial<OAuthDraft> = {}): OAuthDraft => ({
  ...emptyOAuthDraft("dropbox"),
  name: "Dropbox",
  clientId: DBX_KEY,
  clientSecret: "dbx-app-secret",
  ...patch,
});
const dbx = (id: string, name: string, clientId = DBX_KEY, config: Record<string, unknown> = {}) =>
  row(id, name, "dropbox", { clientId, account: `${id}@example.com`, clientSecret: null, refreshToken: null, ...config }, { auth: "ok" });

describe("Dropbox: the form's kind, names and notes", () => {
  it("the type's name; App key and App secret; no tenant and no name option; the guide links the Dropbox doc", () => {
    expect(TYPE_NAMES).toEqual({ gdrive: "Google Drive", onedrive: "OneDrive", dropbox: "Dropbox", pcloud: "pCloud" });
    expect(oauthFormKind("dropbox")).toMatchObject({
      account: "Dropbox account",
      clientIdName: "app key",
      clientSecretName: "app secret",
      clientIdLabel: "App key",
      clientSecretLabel: "App secret",
      clientIdPlaceholder: "the App key on the app's Settings tab",
      guideDoc: DROPBOX_DOC,
      tenant: false,
      nameOption: null,
      note: DROPBOX_NOTE,
      reuseLine: null,
    });
    expect(DROPBOX_DOC).toBe("https://github.com/idhamsy/StorageRelay/blob/main/docs/providers/dropbox.md");
    expect(oauthFormKind("dropbox").guideIntro).toBe(
      "The app signs in with an app you create in your own Dropbox App Console, so no one else's app stands between you and your files. It takes a few minutes, once.",
    );
  });

  it("Google and Microsoft keep their texts (moved here from the page)", () => {
    expect(oauthFormKind("gdrive")).toMatchObject({
      account: "Google account",
      clientIdName: "client ID",
      clientSecretName: "client secret",
      clientIdLabel: "Client ID",
      clientSecretLabel: "Client secret",
      clientIdPlaceholder: "…apps.googleusercontent.com",
      guideIntro:
        "The app signs in with an app you register in your own Google Cloud project, so no one else's app ever holds access to your files. It takes a few minutes, once.",
      guideDoc: null,
      tenant: false,
      nameOption: "gdrive",
      note: GOOGLE_ACCESS_NOTE,
      reuseLine: "Google shows its account chooser: pick the account this remote is for.",
    });
    expect(oauthFormKind("onedrive")).toMatchObject({
      account: "Microsoft account",
      clientIdName: "client ID",
      clientSecretName: "client secret",
      clientIdLabel: "Client ID",
      clientSecretLabel: "Client secret",
      clientIdPlaceholder: "00000000-0000-0000-0000-000000000000",
      guideDoc: null,
      guideIntro:
        "The app signs in with an app you register in your own Microsoft Entra tenant, so no one else's app ever holds access to your files. It takes a few minutes, once.",
      tenant: true,
      nameOption: "onedrive",
      note: null,
      reuseLine: null,
    });
  });

  it("the note: deleted files, the team account's own folder only (Q5), Paper documents skipped (Q4); nothing about an expiry", () => {
    expect(DROPBOX_NOTE).toBe(
      "Files the app deletes go to Dropbox's deleted files, where they can be restored for as long as your plan keeps them. With a team account the app uses your own folder only, not team folders. Dropbox Paper documents cannot be downloaded, so they are skipped.",
    );
    expect(DROPBOX_NOTE).not.toMatch(/expir/i);
    expect(DROPBOX_TEAM_NOTE).toBe("Team account: the app uses your own Dropbox folder only, not team folders.");
  });

  it("registration: App folder first for a backup destination, then Full Dropbox; the four permissions and Submit; the exact redirect URI; the app key and secret", () => {
    const steps = registrationSteps("dropbox", ORIGIN);
    expect(steps.map((s) => s.title)).toEqual([
      "Create the app",
      "Add the permissions",
      "Add the redirect URI",
      "Allow public clients",
      "Copy the app key and secret",
      "Another Dropbox account",
    ]);
    const create = steps[0]!.body;
    expect(create).toContain("**Scoped access**");
    expect(create.indexOf("**App folder** for a backup destination")).toBeGreaterThan(-1);
    expect(create.indexOf("**App folder**")).toBeLessThan(create.indexOf("**Full Dropbox**"));
    expect(create).toContain("**Full Dropbox** to copy from Dropbox");
    expect(DROPBOX_PERMISSIONS).toEqual(["account_info.read", "files.metadata.read", "files.content.read", "files.content.write"]);
    for (const p of DROPBOX_PERMISSIONS) expect(steps[1]!.body).toContain(`**${p}**`);
    // Steps 2 and 3 pinned whole (review M4): the tab names, the Submit and "before you connect" stay.
    expect(steps[1]!.body).toBe(
      "On the **Permissions** tab, tick **account_info.read**, **files.metadata.read**, **files.content.read**, **files.content.write**, then click **Submit**. Do this before you connect: a remote keeps the permissions the app had when it signed in.",
    );
    // Gate A step 2: the first sign-in failed with "Invalid redirect_uri" because the URI was not added yet.
    expect(steps[2]).toEqual({
      title: "Add the redirect URI",
      body: 'On the **Settings** tab, under OAuth 2 → Redirect URIs, add exactly this URI before you connect. Without it, Dropbox refuses the sign-in with "Invalid redirect_uri".',
      copy: "https://sync.example.com/api/oauth/callback/dropbox",
      copyLabel: "Redirect URI",
    });
    expect(steps.filter((s) => s.copy !== undefined)).toHaveLength(1);
    // Gate A steps a, c and 2d: with Disallow Dropbox refuses the sign-in (the app sends PKCE);
    // with Allow it connects; the later token refresh works in both positions.
    expect(steps[3]).toEqual({
      title: "Allow public clients",
      body: "On the same tab, under OAuth 2, set **Allow public clients (Implicit Grant & PKCE)** to **Allow**. The app signs in with PKCE, and Dropbox refuses the sign-in (Connect or Reconnect) while this is set to Disallow.",
    });
    expect(steps[4]!.body).toContain("**App key**");
    expect(steps[4]!.body).toContain("**App secret**");
    // Gate A step 2: an app with few users gets Dropbox's warning page before the approval page.
    expect(steps[4]!.body).toBe(
      'On the same tab, copy the **App key** and the **App secret** (choose Show). Paste them below, then choose Connect and sign in with the Dropbox account to use. Dropbox may first show a page that starts "Before you connect this app": choose **Continue**, then **Allow**.',
    );
    // Review M5: an app in development status links only its owner's account.
    expect(steps[5]).toEqual({
      title: "Another Dropbox account",
      body: "A new app is in development status: only your own Dropbox account can connect to it. To connect another account, first click **Enable additional users** on the app's **Settings** tab.",
    });
    expect(registrationSteps("dropbox", "https://other.example.com/x")[2]!.copy).toBe("https://other.example.com/api/oauth/callback/dropbox");
  });
});

describe("Dropbox: the draft, the checks and the start body", () => {
  it("a new Dropbox draft has no name option (off); Google and OneDrive still start with it on", () => {
    expect(emptyOAuthDraft("dropbox")).toEqual({ type: "dropbox", name: "", clientId: "", clientSecret: "", tenant: "consumers", encodeNames: false, appFrom: null });
    expect(emptyOAuthDraft("gdrive").encodeNames).toBe(true);
    expect(emptyOAuthDraft("onedrive").encodeNames).toBe(true);
  });

  it("checks name, app key and app secret in their own words; no tenant check", () => {
    expect(validateOAuthDraft(dropbox(), { reconnect: false })).toEqual({});
    expect(validateOAuthDraft(dropbox({ tenant: "" }), { reconnect: false })).toEqual({});
    expect(validateOAuthDraft(dropbox({ name: "", clientId: "", clientSecret: "" }), { reconnect: false })).toEqual({
      name: "Enter a name for this remote",
      clientId: "Enter the app key",
      clientSecret: "Enter the app secret",
    });
    expect(validateOAuthDraft(dropbox({ clientId: "a b" }), { reconnect: false })).toEqual({ clientId: "The app key must not contain spaces" });
    expect(validateOAuthDraft(dropbox({ clientSecret: "x".repeat(2049) }), { reconnect: false })).toEqual({ clientSecret: "The app secret is too long" });
    expect(validateOAuthDraft(dropbox({ clientSecret: "" }), { reconnect: true })).toEqual({});
    // Google keeps "client ID" and "client secret".
    expect(validateOAuthDraft(drive({ clientId: "", clientSecret: "" }), { reconnect: false })).toEqual({
      clientId: "Enter the client ID",
      clientSecret: "Enter the client secret",
    });
  });

  it("a connect sends the type, the name and the app key and secret only: no tenant, no encodeNames, whatever the draft holds", () => {
    expect(startBody(dropbox({ name: "  Dropbox ", clientId: ` ${DBX_KEY} `, clientSecret: " s \n", tenant: "organizations", encodeNames: true }))).toEqual({
      type: "dropbox",
      name: "Dropbox",
      config: { clientId: DBX_KEY, clientSecret: "s" },
    });
  });

  it("a reuse sends type, name and appFrom only (no config); a reconnect as for the others", () => {
    expect(startBody(dropbox({ appFrom: "r1", encodeNames: true }))).toEqual({ type: "dropbox", name: "Dropbox", appFrom: "r1" });
    expect(startBody(dropbox({ clientSecret: "" }), "r9")).toEqual({ remoteId: "r9" });
    expect(startBody(dropbox({ clientSecret: "new" }), "r9", { sameApp: true })).toEqual({ remoteId: "r9", config: { clientSecret: "new" }, sameApp: true });
  });

  it("a settings file's Dropbox remote: the name and app key, the secret empty, the name option off even when the file says true", () => {
    expect(oauthDraftFromImported("dropbox", "Backup", { clientId: DBX_KEY, account: "a@example.com", encodeNames: true, tenant: "organizations" })).toEqual({
      ...emptyOAuthDraft("dropbox"),
      name: "Backup",
      clientId: DBX_KEY,
    });
  });
});

describe("Dropbox: sign-in URL, rows and apps", () => {
  it("isAuthorizeUrl accepts https://www.dropbox.com/oauth2/authorize and refuses http, other hosts, credentials and ports", () => {
    expect(isAuthorizeUrl("https://www.dropbox.com/oauth2/authorize?client_id=x&response_type=code")).toBe(true);
    for (const url of [
      "http://www.dropbox.com/oauth2/authorize?client_id=x",
      "https://dropbox.com/oauth2/authorize",
      "https://www.dropbox.com.evil.example/oauth2/authorize",
      "https://evil.example/https://www.dropbox.com/",
      "https://user:pw@www.dropbox.com/oauth2/authorize",
      "https://www.dropbox.com:8443/oauth2/authorize",
      "https://api.dropboxapi.com/oauth2/authorize",
    ]) {
      expect(isAuthorizeUrl(url), url).toBe(false);
    }
  });

  it("the row line: the email, and 'team account' for a team member's account; never an expiry", () => {
    expect(oauthLocation("dropbox", { clientId: DBX_KEY, account: "me@example.com" })).toBe("Dropbox · me@example.com");
    expect(oauthLocation("dropbox", { clientId: DBX_KEY, account: "me@example.com", team: true })).toBe("Dropbox · team account · me@example.com");
    expect(oauthLocation("dropbox", null)).toBe("Dropbox");
    expect(oauthRowNote("dropbox", { account: "me@example.com", team: true })).toBe(DROPBOX_TEAM_NOTE);
    expect(oauthRowNote("dropbox", { account: "me@example.com" })).toBeNull();
    expect(oauthRowNote("dropbox", null)).toBeNull();
    expect(oauthRowNote("gdrive", { team: true })).toBeNull();
    expect(oauthRowNote("onedrive", { team: true })).toBeNull();
  });

  it("apps: one choice per app key, no tenant; resolveApp by the app key alone; sameAppRemotes within Dropbox", () => {
    const remotes = [dbx("d1", "Backup"), gd("g1", "Photos", DBX_KEY), dbx("d2", "Work"), dbx("d3", "Other", "otherkey")];
    expect(appChoices(remotes, "dropbox")).toEqual([
      { remoteId: "d1", clientId: DBX_KEY, tenant: null, names: ["Backup", "Work"], needsSecret: false },
      { remoteId: "d3", clientId: "otherkey", tenant: null, names: ["Other"], needsSecret: false },
    ]);
    const choices = appChoices(remotes, "dropbox");
    expect(appChoiceLabel("dropbox", choices[0]!)).toBe("Backup and Work");
    expect(resolveApp({ ...emptyOAuthDraft("dropbox"), clientId: "otherkey", tenant: "organizations" }, choices)).toBe("d3");
    expect(sameAppRemotes(remotes, remotes[0]!).map((r) => r.id)).toEqual(["d2"]);
  });
});

describe("(review M3) the shared texts name the type's own fields", () => {
  /** The texts as they read before Dropbox, byte for byte. */
  const BEFORE = {
    exchange:
      "The provider did not complete the sign-in. Check that the client ID, the client secret and the redirect URI match the app registration, then connect again.",
    tryAgain:
      "Try again signs in with the same app and settings; nothing has to be typed. Edit goes back to the form, where a client secret you typed must be typed again: it is never kept in this browser.",
    gone: "This sign-in can no longer be tried again: it is kept for 15 minutes, once. Use the form; a client secret must be typed again.",
    rejected:
      "The provider refused the app's client ID or secret (a Microsoft client secret may have expired). Reconnect with a new client secret.",
    needs: " (needs a new client secret: reconnect it first)",
    sharedBoth:
      "The client secret was also saved for 1 other remote. 1 could not be changed: reconnect it with the same secret, or, if its saved settings cannot be read, delete it and connect it again.",
    sharedFailed:
      "The client secret could not be saved for 2 other remotes: reconnect them with the same secret, or, if their saved settings cannot be read, delete them and connect them again.",
    label: "Also save the client secret for Photos",
    sameApp: "This app is also used by Photos: when its client secret is renewed, Reconnect can save the new one for it too.",
  };
  const errorText = (search: string, type?: "gdrive" | "onedrive" | "dropbox") => {
    const n = callbackNotice(search, type);
    return n?.kind === "error" ? n.text : "";
  };

  it("without a type, for Google Drive and for OneDrive: every text exactly as before", () => {
    for (const type of [undefined, "gdrive", "onedrive"] as const) {
      const label = String(type);
      expect(errorText("?oauth_error=exchange", type), label).toBe(BEFORE.exchange);
      expect(tryAgainHint(type), label).toBe(BEFORE.tryAgain);
      expect(retryGoneText(type), label).toBe(BEFORE.gone);
      expect(retryFailureText("retry_gone", "x", type), label).toBe(BEFORE.gone);
      expect(reconnectText("client_rejected", type), label).toBe(BEFORE.rejected);
      expect(needsSecretText(type), label).toBe(BEFORE.needs);
      expect(secretSharedText(1, 1, type), label).toBe(BEFORE.sharedBoth);
      expect(secretSharedText(0, 2, type), label).toBe(BEFORE.sharedFailed);
      expect(shareSecretLabel(["Photos"], type), label).toBe(BEFORE.label);
      expect(sameAppText(["Photos"], type), label).toBe(BEFORE.sameApp);
      expect(secretWords(type), label).toEqual({ id: "client ID", secret: "client secret", aSecret: "a client secret" });
    }
    expect(TRY_AGAIN_HINT).toBe(BEFORE.tryAgain);
    expect(RETRY_GONE_TEXT).toBe(BEFORE.gone);
  });

  it("Dropbox: app key and app secret in every one of them, never client ID or client secret", () => {
    const texts = [
      errorText("?oauth_error=exchange", "dropbox"),
      tryAgainHint("dropbox"),
      retryGoneText("dropbox"),
      reconnectText("client_rejected", "dropbox"),
      needsSecretText("dropbox"),
      secretSharedText(1, 1, "dropbox") ?? "",
      shareSecretLabel(["Photos"], "dropbox"),
      sameAppText(["Photos"], "dropbox") ?? "",
    ];
    expect(texts).toEqual([
      "The provider did not complete the sign-in. Check that the app key, the app secret and the redirect URI match the app registration, then connect again.",
      "Try again signs in with the same app and settings; nothing has to be typed. Edit goes back to the form, where an app secret you typed must be typed again: it is never kept in this browser.",
      "This sign-in can no longer be tried again: it is kept for 15 minutes, once. Use the form; an app secret must be typed again.",
      "Dropbox refused the app key or the app secret. Reconnect with a new app secret.",
      " (needs a new app secret: reconnect it first)",
      "The app secret was also saved for 1 other remote. 1 could not be changed: reconnect it with the same secret, or, if its saved settings cannot be read, delete it and connect it again.",
      "Also save the app secret for Photos",
      "This app is also used by Photos: when its app secret is renewed, Reconnect can save the new one for it too.",
    ]);
    for (const t of texts) expect(t).not.toMatch(/client (ID|secret)|Microsoft/);
    expect(retryFailureText("retry_gone", "x", "dropbox")).toBe(retryGoneText("dropbox"));
    expect(secretWords("dropbox")).toEqual({ id: "app key", secret: "app secret", aSecret: "an app secret" });
    // The other codes name no field: the same text with or without a type.
    for (const code of ERROR_CODES.filter((c) => c !== "exchange")) {
      expect(errorText(`?oauth_error=${code}`, "dropbox"), code).toBe(errorText(`?oauth_error=${code}`));
    }
    // The reason "revoked" names no field either.
    expect(reconnectText("revoked", "dropbox")).toBe(reconnectText("revoked"));
  });
});

/* ------------------------------------------------------------------ pCloud (its plan's Task 8) */

const PC_ID = "PcLoUdClIeNt01";
const pcloud = (patch: Partial<OAuthDraft> = {}): OAuthDraft => ({
  ...emptyOAuthDraft("pcloud"),
  name: "pCloud",
  clientId: PC_ID,
  clientSecret: "pcloud-client-secret",
  ...patch,
});
const pc = (id: string, name: string, clientId = PC_ID, config: Record<string, unknown> = {}) =>
  row(id, name, "pcloud", { clientId, account: `${id}@example.com`, region: "us", clientSecret: null, accessToken: null, ...config }, { auth: "ok" });

describe("pCloud: the form's kind, names and notes", () => {
  it("the type's name and who signs in; Client ID and Client secret; no tenant and no name option; the guide links the pCloud doc; the account line under the button", () => {
    expect(TYPE_NAMES.pcloud).toBe("pCloud");
    expect(PROVIDER_NAMES).toEqual({ gdrive: "Google", onedrive: "Microsoft", dropbox: "Dropbox", pcloud: "pCloud" });
    expect(oauthFormKind("pcloud")).toEqual({
      account: "pCloud account",
      clientIdName: "client ID",
      clientSecretName: "client secret",
      clientIdLabel: "Client ID",
      clientSecretLabel: "Client secret",
      clientIdPlaceholder: "the Client ID under the app's Details",
      guideIntro:
        "The app signs in with an app you request in your own pCloud account, so no one else's app stands between you and your files. pCloud reviews each request by hand before the app can be used.",
      guideDoc: PCLOUD_DOC,
      tenant: false,
      nameOption: null,
      note: PCLOUD_NOTE,
      reuseLine: null,
      accountLine: PCLOUD_ACCOUNT_LINE,
    });
    expect(PCLOUD_DOC).toBe("https://github.com/idhamsy/StorageRelay/blob/main/docs/providers/pcloud.md");
    expect(PCLOUD_ACCOUNT_LINE).toBe("pCloud connects the account your browser is signed in to; to connect another one, sign out at pCloud first.");
    // Only pCloud has a line under the button.
    for (const type of ["gdrive", "onedrive", "dropbox"] as const) expect(oauthFormKind(type).accountLine, type).toBeNull();
    expect(secretWords("pcloud")).toEqual({ id: "client ID", secret: "client secret", aSecret: "a client secret" });
  });

  it("the note: the Trash, Crypto folders skipped, the sign-in StorageRelay cannot end (a delete, a failed connect), and pCloud's one sign-in for each app and account (R22, 10.3); nothing about an expiry or a write check", () => {
    expect(PCLOUD_NOTE).toBe(
      "Files the app deletes go to pCloud's Trash, where they can be restored for as long as your plan keeps them. Crypto folders cannot be read by the app, so they are skipped. StorageRelay cannot sign out of pCloud for you: a sign-in stays valid at pCloud after you delete a remote, and may stay valid after a connect that failed, until you delete the app under pCloud's Settings, Linked Apps. pCloud keeps one sign-in for each app and account: signing in through the same app with the same account ends the one before it, even when another remote was using it.",
    );
    expect(PCLOUD_NOTE).not.toMatch(/expir|check(s|ed)? .*write|write .*check/i);
  });

  it("registration: three steps naming every field and option of pCloud's form, the approval by hand, the redirect URI with its copy button, Allow implicit grant on Disallow, the Client ID and secret", () => {
    const steps = registrationSteps("pcloud", ORIGIN);
    expect(steps.map((s) => s.title)).toEqual(["Request the app", "Wait for the approval", "Add the redirect URI and copy the client"]);
    const request = steps[0]!.body;
    for (const part of [
      "**My Apps** (docs.pcloud.com/my_apps)",
      "Choose **New app**",
      "**Request new application**: App name: one you will recognise, for example StorageRelay; Application Type",
      "Application Type **Personal use**",
      "Folder access **Private** for a backup destination, or **All folders** to copy files from pCloud",
      "Write access **Yes**",
      "Website: a site of your own, or this project's (storagerelay.com)",
      "Expected number of users **1**",
      'Reason: what the app is for, for example "Encrypted backup of my own pCloud files with StorageRelay, a self-hosted open-source backup tool."',
    ]) {
      expect(request, part).toContain(part);
    }
    expect(request.indexOf("**Private**")).toBeLessThan(request.indexOf("**All folders**"));
    // Revision 7.3 (R14): write access is the app's, fixed when it is requested; a sign-in cannot add it.
    expect(request).toContain(
      "A pCloud app requested without write access can be read from but not written to, and that is fixed for the app: signing in again does not change it.",
    );
    expect(steps[0]!.copy).toBeUndefined();
    expect(steps[1]).toEqual({
      title: "Wait for the approval",
      body: 'pCloud approves each request by hand. It emails "Your app request was approved"; ours took about 4 days. You cannot connect before that.',
    });
    expect(steps[2]).toEqual({
      title: "Add the redirect URI and copy the client",
      body: "Then open the app in **My Apps**. Under **Settings**, paste the redirect URI below into **Redirect URIs** exactly as shown, and set **Allow implicit grant** to **Disallow**. Under **Details**, copy the **Client ID** and the **Client secret** straight into this form (select the whole secret: a double-click can take only a part of it).",
      copy: "https://sync.example.com/api/oauth/callback/pcloud",
      copyLabel: "Redirect URI",
    });
    expect(steps.filter((s) => s.copy !== undefined)).toHaveLength(1);
    expect(registrationSteps("pcloud", "https://other.example.com/x")[2]!.copy).toBe("https://other.example.com/api/oauth/callback/pcloud");
    // Nothing promises a write check at connect, and no step names a scope (pCloud's sign-in has none).
    for (const step of steps) {
      expect(step.body, step.title).not.toMatch(/scope|permission|test(s|ed)? .*write|check(s|ed)? .*write/i);
    }
  });
});

describe("pCloud: the draft, the checks and the start body", () => {
  it("a new pCloud draft has no name option (off)", () => {
    expect(emptyOAuthDraft("pcloud")).toEqual({ type: "pcloud", name: "", clientId: "", clientSecret: "", tenant: "consumers", encodeNames: false, appFrom: null });
  });

  it("checks name, client ID and client secret; no tenant check", () => {
    expect(validateOAuthDraft(pcloud(), { reconnect: false })).toEqual({});
    expect(validateOAuthDraft(pcloud({ tenant: "" }), { reconnect: false })).toEqual({});
    expect(validateOAuthDraft(pcloud({ name: "", clientId: "", clientSecret: "" }), { reconnect: false })).toEqual({
      name: "Enter a name for this remote",
      clientId: "Enter the client ID",
      clientSecret: "Enter the client secret",
    });
    expect(validateOAuthDraft(pcloud({ clientSecret: "" }), { reconnect: true })).toEqual({});
  });

  it("the start body: type, name, client ID and secret only, no tenant and no encodeNames whatever the draft holds; a reuse sends no config; a reconnect as for the others", () => {
    expect(startBody(pcloud({ name: "  pCloud ", clientId: ` ${PC_ID} `, clientSecret: " s \n", tenant: "organizations", encodeNames: true }))).toEqual({
      type: "pcloud",
      name: "pCloud",
      config: { clientId: PC_ID, clientSecret: "s" },
    });
    expect(startBody(pcloud({ appFrom: "c1", encodeNames: true }))).toEqual({ type: "pcloud", name: "pCloud", appFrom: "c1" });
    expect(startBody(pcloud({ clientSecret: "" }), "c9")).toEqual({ remoteId: "c9" });
    expect(startBody(pcloud({ clientSecret: "new" }), "c9", { sameApp: true })).toEqual({ remoteId: "c9", config: { clientSecret: "new" }, sameApp: true });
  });

  it("a settings file's pCloud remote: the name and client ID, the secret empty, the name option off; the region is not taken (the sign-in decides it)", () => {
    expect(oauthDraftFromImported("pcloud", "Archive", { clientId: PC_ID, account: "a@example.com", region: "eu", encodeNames: true, tenant: "organizations" })).toEqual({
      ...emptyOAuthDraft("pcloud"),
      name: "Archive",
      clientId: PC_ID,
    });
  });
});

describe("pCloud: sign-in URL, rows and apps", () => {
  it("isAuthorizeUrl accepts https://my.pcloud.com/oauth2/authorize and refuses http, a port, a look-alike host, the API hosts and credentials", () => {
    expect(isAuthorizeUrl("https://my.pcloud.com/oauth2/authorize?client_id=x&response_type=code&force_reapprove=1")).toBe(true);
    for (const url of [
      "http://my.pcloud.com/oauth2/authorize?client_id=x",
      "https://my.pcloud.com:8443/oauth2/authorize",
      "https://my.pcloud.com.evil.example/oauth2/authorize",
      "https://evil.example/https://my.pcloud.com/",
      "https://user:pw@my.pcloud.com/oauth2/authorize",
      "https://pcloud.com/oauth2/authorize",
      "https://api.pcloud.com/oauth2/authorize",
      "https://eapi.pcloud.com/oauth2/authorize",
    ]) {
      expect(isAuthorizeUrl(url), url).toBe(false);
    }
  });

  it("the row line: the email and the region (US or EU); never an expiry; no standing note", () => {
    expect(oauthLocation("pcloud", { clientId: PC_ID, account: "me@example.com", region: "us", clientSecret: null, accessToken: null })).toBe(
      "pCloud · US · me@example.com",
    );
    expect(oauthLocation("pcloud", { clientId: PC_ID, account: "me@example.com", region: "eu" })).toBe("pCloud · EU · me@example.com");
    expect(oauthLocation("pcloud", { account: "me@example.com", region: "EU" })).toBe("pCloud · me@example.com");
    expect(oauthLocation("pcloud", { account: "me@example.com" })).toBe("pCloud · me@example.com");
    expect(oauthLocation("pcloud", null)).toBe("pCloud");
    expect(oauthRowNote("pcloud", { account: "me@example.com", region: "eu" })).toBeNull();
    expect(oauthRowNote("pcloud", null)).toBeNull();
    // No expiry line: a pCloud remote reports none, so no access warning either.
    expect(remoteAccessWarning({ ...pc("c1", "Archive"), accessExpiresAt: null }, Date.now())).toBeNull();
  });

  it("apps: one choice per client ID, no tenant; resolveApp by the client ID alone; sameAppRemotes within pCloud", () => {
    const remotes = [pc("c1", "Backup"), dbx("d1", "Box", PC_ID), pc("c2", "Work", PC_ID, { region: "eu" }), pc("c3", "Other", "otherclient")];
    expect(appChoices(remotes, "pcloud")).toEqual([
      { remoteId: "c1", clientId: PC_ID, tenant: null, names: ["Backup", "Work"], needsSecret: false },
      { remoteId: "c3", clientId: "otherclient", tenant: null, names: ["Other"], needsSecret: false },
    ]);
    const choices = appChoices(remotes, "pcloud");
    expect(appChoiceLabel("pcloud", choices[0]!)).toBe("Backup and Work");
    expect(resolveApp({ ...emptyOAuthDraft("pcloud"), clientId: "otherclient", tenant: "organizations" }, choices)).toBe("c3");
    expect(sameAppRemotes(remotes, remotes[0]!).map((r) => r.id)).toEqual(["c2"]);
  });
});

describe("pCloud: what a delete, a reconnect and a failed sign-in leave at pCloud (R20, Q8)", () => {
  it("the delete confirmation of a pCloud remote holds the Linked Apps text; that of another type does not, and keeps its own", () => {
    expect(PCLOUD_DELETE_NOTE).toBe(
      "StorageRelay cannot sign out of pCloud for you. To end this connection at pCloud, open pCloud's website, Settings, Linked Apps, and delete the app there. That disconnects every remote that uses the same pCloud app and account.",
    );
    expect(deleteAccessNote("pcloud")).toBe(PCLOUD_DELETE_NOTE);
    for (const [type, provider] of [
      ["gdrive", "Google"],
      ["onedrive", "Microsoft"],
      ["dropbox", "Dropbox"],
    ] as const) {
      const text = deleteAccessNote(type);
      expect(text, type).toBe(`The access you granted at ${provider} is not revoked: remove the app there if you no longer use it.`);
      expect(text, type).not.toMatch(/Linked Apps|pCloud|StorageRelay cannot/);
    }
  });

  it("the note after a reconnect is pCloud's only (R22, 10.3): pCloud is expected to have ended the one before; Linked Apps and connecting again make sure", () => {
    expect(PCLOUD_RECONNECTED_NOTE).toBe(
      "Signed in again. pCloud keeps one sign-in for each app and account, so pCloud is expected to have ended the one before it. To be sure nothing else holds access, delete the app under pCloud's Settings, Linked Apps, and connect again.",
    );
    expect(reconnectedNote("pcloud")).toBe(PCLOUD_RECONNECTED_NOTE);
    for (const type of ["gdrive", "onedrive", "dropbox"] as const) expect(reconnectedNote(type), type).toBeNull();
  });

  it("the Remotes page wires both: the delete confirmation ends with deleteAccessNote; the note after a reconnect is shown on its row once, with Dismiss", () => {
    const pages = import.meta.glob("../../web/src/pages/Remotes.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    const page = pages["../../web/src/pages/Remotes.tsx"] ?? "";
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a line of the page's source that holds a template literal
    expect(page).toContain("{oauthType !== null && ` ${deleteAccessNote(oauthType)}`}");
    expect(page).not.toContain("is not revoked");
    // Read on a success return only, from the reconnect memo of that remote; set once (connectedShown), dropped by Dismiss.
    expect(page).toContain('const reconnected = plain?.kind === "ok" ? reconnectedRemoteId(readMemo(store, Date.now()), plain.remoteId) : null;');
    expect(page).toContain("reconnectedNote(r.type)");
    expect(page).toContain("onDismissReconnected={() => setAfterReconnect(null)}");
    expect(page).toContain("Dismiss<span className=\"visually-hidden\"> the note about {remote.name}</span>");
  });

  it("the provider error of a pCloud sign-in also covers a region parameter the app does not know and an account not confirmed; the other types keep theirs", () => {
    const errorText = (search: string, type?: "gdrive" | "onedrive" | "dropbox" | "pcloud") => {
      const n = callbackNotice(search, type);
      return n?.kind === "error" ? n.text : "";
    };
    expect(PCLOUD_PROVIDER_ERROR).toBe(
      "pCloud reported an error, sent back a region the app does not know, or the account could not be confirmed after signing in. Try again in a moment; if it keeps failing, check the app registration.",
    );
    expect(errorText("?oauth_error=provider", "pcloud")).toBe(PCLOUD_PROVIDER_ERROR);
    const before = errorText("?oauth_error=provider");
    expect(before).toBe(
      "The provider reported an error, or the account could not be read after signing in. Try again in a moment; if it keeps failing, check the app registration.",
    );
    for (const type of ["gdrive", "onedrive", "dropbox"] as const) expect(errorText("?oauth_error=provider", type), type).toBe(before);
    // The exchange text names the Client ID and secret as for Google and Microsoft; every other code is as without a type.
    expect(errorText("?oauth_error=exchange", "pcloud")).toBe(errorText("?oauth_error=exchange"));
    for (const code of ERROR_CODES.filter((c) => c !== "provider" && c !== "account_mismatch")) {
      expect(errorText(`?oauth_error=${code}`, "pcloud"), code).toBe(errorText(`?oauth_error=${code}`));
    }
  });

  it("audit A L2: a pCloud reconnect signed in to another account says that remote of that account needs a reconnect too", () => {
    const errorText = (search: string, type?: "gdrive" | "onedrive" | "dropbox" | "pcloud") => {
      const n = callbackNotice(search, type);
      return n?.kind === "error" ? n.text : "";
    };
    expect(PCLOUD_ACCOUNT_MISMATCH).toBe(
      "You signed in with another pCloud account than this remote uses, so this remote was not changed. If another remote uses that account with the same pCloud app, reconnect it: pCloud ended its sign-in. To reconnect this remote, sign out at pCloud first, then sign in with this remote's account.",
    );
    expect(errorText("?oauth_error=account_mismatch", "pcloud")).toBe(PCLOUD_ACCOUNT_MISMATCH);
    const before = errorText("?oauth_error=account_mismatch");
    expect(before).toBe(
      "You signed in with another account or drive than this remote uses, so it was not changed. Reconnect with the same account, or add the other one as a new remote.",
    );
    for (const type of ["gdrive", "onedrive", "dropbox"] as const) expect(errorText("?oauth_error=account_mismatch", type), type).toBe(before);
  });

  it("the Reconnect needed badge: a refused pCloud sign-in points at Linked Apps; a refused client asks to check the Details (pCloud issues no new secret)", () => {
    expect(reconnectText("revoked", "pcloud")).toBe(PCLOUD_REFUSED_TEXT);
    expect(reconnectText(undefined, "pcloud")).toBe(PCLOUD_REFUSED_TEXT);
    expect(PCLOUD_REFUSED_TEXT).toBe(
      "pCloud refused the saved sign-in, for example because the app was deleted under pCloud's Settings, Linked Apps. Reconnect to sign in again.",
    );
    expect(reconnectText("client_rejected", "pcloud")).toBe(
      "pCloud refused the app's client ID or client secret. Check both under the app's Details in My Apps, then reconnect.",
    );
    for (const type of ["gdrive", "onedrive", "dropbox"] as const) expect(reconnectText("revoked", type), type).toBe(reconnectText("revoked"));
  });

  it("no text of the web app says that a pCloud sign-in is ended, revoked or signed out by the app; pCloud's own rule (R22) is said only in its own sentences", () => {
    const steps = registrationSteps("pcloud", ORIGIN);
    const kind = oauthFormKind("pcloud");
    const texts: string[] = [
      ...Object.values(kind).filter((v): v is string => typeof v === "string"),
      ...steps.flatMap((step) => [step.title, step.body]),
      deleteAccessNote("pcloud"),
      reconnectedNote("pcloud") ?? "",
      reconnectText("revoked", "pcloud"),
      reconnectText("client_rejected", "pcloud"),
      ...ERROR_CODES.map((code) => {
        const n = callbackNotice(`?oauth_error=${code}`, "pcloud");
        return n?.kind === "error" ? n.text : "";
      }),
      tryAgainHint("pcloud"),
      retryGoneText("pcloud"),
      reconnectSecretField("pcloud").label,
      reconnectSecretField("pcloud").hint,
      sameAppText(["Photos"], "pcloud") ?? "",
      pcloudSameAppWarning([pc("c1", "Photos")], PC_ID) ?? "",
      pcloudSameAppWarning([pc("c1", "Photos"), pc("c2", "Work", PC_ID, { account: "c1@example.com" })], PC_ID) ?? "",
      pcloudSameAppWarning([pc("c1", "Photos"), pc("c2", "Work")], PC_ID) ?? "",
      pcloudReconnectWarning([pc("c1", "Photos"), pc("c2", "Work", PC_ID, { account: "c1@example.com" })], pc("c1", "Photos")) ?? "",
      pcloudReconnectWarning([pc("c1", "Photos"), pc("c2", "Work")], pc("c1", "Photos")) ?? "",
      pcloudReconnectWarning([pc("c1", "Photos"), pc("c2", "Work"), pc("c3", "Music")], pc("c1", "Photos")) ?? "",
      deletionNote("pcloud") ?? "",
      PCLOUD_DELETED_NOTE,
      PCLOUD_WEBDAV_NOTE,
      remoteAccessWarning({ ...pc("c1", "Archive"), auth: "reconnect", reconnectReason: "revoked" }, Date.now()) ?? "",
    ];
    // The user's own sign-out, the sentence that says StorageRelay cannot sign out, and pCloud's own
    // rule of one sign-in for each app and account (R22: pCloud ends the earlier one) are the allowed uses.
    const allowed = [
      "StorageRelay cannot sign out of pCloud for you",
      "sign out at pCloud first",
      "signing in through the same app with the same account ends the one before it",
      "Reconnecting ends the sign-in of ",
    ];
    for (const text of texts) {
      let rest = text;
      for (const a of allowed) rest = rest.split(a).join("");
      expect(rest, text).not.toMatch(/revok|sign(s|ed)? (you )?out|log(s|ged)? ?out|logout|ends (the|this|your|its) |is ended|was ended|ended by|disconnects? (you|it) |deletes? the (token|sign-in)/i);
    }
    // And neither the pCloud texts' module nor the Remotes page names pCloud's logout or listtokens
    // (the app calls neither, G4). Only these two files: a sign-out link elsewhere (Cloudflare
    // Access's, say) is not about pCloud and must not fail this test.
    const sources = import.meta.glob(["../../web/src/oauth-form.ts", "../../web/src/pages/Remotes.tsx"], {
      query: "?raw",
      import: "default",
      eager: true,
    }) as Record<string, string>;
    expect(Object.keys(sources).sort()).toEqual(["../../web/src/oauth-form.ts", "../../web/src/pages/Remotes.tsx"]);
    for (const [file, source] of Object.entries(sources)) expect(source, file).not.toMatch(/listtokens|\blogout\b/i);
  });
});

describe("pCloud: the Reconnect panel asks for the saved Client secret, never a new one (Task 8 review I-1, Q9)", () => {
  /** The texts of the three other types as they read before pCloud, byte for byte. */
  const HINT_BEFORE = "Only if you created a new one (for example, the old one expired). Leave empty to keep the saved secret.";

  it("reconnectSecretField: pCloud's label and hint; Google, Microsoft and Dropbox exactly as before", () => {
    expect(reconnectSecretField("pcloud")).toEqual({
      label: "Client secret",
      hint: "Only if the saved one is wrong: copy it again from the app's Details in My Apps, which offers no way to make another one. Leave empty to keep the saved secret.",
    });
    expect(reconnectSecretField("pcloud").label).not.toMatch(/new/i);
    // The choice of an app whose remotes were all refused asks for no new secret either (re-review N-1).
    expect(needsSecretText("pcloud")).toBe(" (its client secret was refused: reconnect it first)");
    expect(needsSecretText("pcloud")).not.toMatch(/new/i);
    expect(reconnectSecretField("pcloud").hint).not.toMatch(/expir|created a new/i);
    expect(reconnectSecretField("gdrive")).toEqual({ label: "New client secret", hint: HINT_BEFORE });
    expect(reconnectSecretField("onedrive")).toEqual({ label: "New client secret", hint: HINT_BEFORE });
    expect(reconnectSecretField("dropbox")).toEqual({ label: "New app secret", hint: HINT_BEFORE });
  });

  it("sameAppText: pCloud names the other remotes and promises no renewal; the other types keep their sentence", () => {
    expect(sameAppText(["Photos"], "pcloud")).toBe("This app is also used by Photos.");
    expect(sameAppText(["Photos", "Work", "Music"], "pcloud")).toBe("This app is also used by Photos, Work and Music.");
    expect(sameAppText([], "pcloud")).toBeNull();
    for (const type of [undefined, "gdrive", "onedrive"] as const) {
      expect(sameAppText(["Photos"], type), String(type)).toBe(
        "This app is also used by Photos: when its client secret is renewed, Reconnect can save the new one for it too.",
      );
      expect(sameAppText(["Photos", "Work"], type), String(type)).toBe(
        "This app is also used by Photos and Work: when its client secret is renewed, Reconnect can save the new one for all of them.",
      );
    }
    expect(sameAppText(["Photos"], "dropbox")).toBe(
      "This app is also used by Photos: when its app secret is renewed, Reconnect can save the new one for it too.",
    );
  });

  it("the Remotes page: the Reconnect panel's field reads reconnectSecretField; the account line shows under Connect and under Continue, each button described by it (review M-2, M-3)", () => {
    const pages = import.meta.glob("../../web/src/pages/Remotes.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    const page = pages["../../web/src/pages/Remotes.tsx"] ?? "";
    expect(page).toContain("const secretField = reconnectSecretField(type);");
    expect(page).toContain("label={secretField.label}");
    expect(page).toContain("hint={secretField.hint}");
    expect(page).not.toContain("Only if you created a new one");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a line of the page's source that holds a template literal
    expect(page).toContain("kind.accountLine !== null ? `${titleId}-account-line` : null]");
    expect(page).toContain("aria-describedby={describedBy !== \"\" ? describedBy : undefined}");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a line of the page's source that holds a template literal
    expect(page).toContain('<p className="detail-line" id={`${titleId}-account-line`}>');
    expect(page).toContain("const accountLine = oauthFormKind(type).accountLine;");
    expect(page).toContain("accountLine !== null ? accountLineId : null]");
    expect(page).toContain('<p className="detail-line" id={accountLineId}>');
    // The line under Continue is pCloud's only, the same text as under Connect.
    expect(oauthFormKind("pcloud").accountLine).toBe(PCLOUD_ACCOUNT_LINE);
  });
});

/* ------------------------------------------------------------------ one pCloud sign-in for each app and account (R22, 10.3) */

describe("pCloud: one sign-in for each app and account; the connect and reconnect forms warn (R22, 10.3)", () => {
  const ONE =
    "pCloud keeps one sign-in for each app and account. If your browser is signed in to the pCloud account that Photos uses, that remote stops working until it is reconnected, and reconnecting it stops this one. One remote is enough for one pCloud account: every job can choose its own folder.";
  const TWO =
    "pCloud keeps one sign-in for each app and account. If your browser is signed in to the pCloud account that Photos and Work use, those remotes stop working until they are reconnected, and reconnecting one of them stops this one. One remote is enough for one pCloud account: every job can choose its own folder.";

  it("pcloudSameAppWarning: null without a pCloud remote of that client ID, for remotes of other types, and for an empty client ID", () => {
    const remotes = [pc("c1", "Photos"), dbx("d1", "Box", "DbxSameId"), pc("c2", "Other", "otherclient")];
    expect(pcloudSameAppWarning([], PC_ID)).toBeNull();
    expect(pcloudSameAppWarning(remotes, "unknownclient")).toBeNull();
    // A Dropbox remote whose app key reads the same is another provider's app.
    expect(pcloudSameAppWarning(remotes, "DbxSameId")).toBeNull();
    expect(pcloudSameAppWarning(remotes, "")).toBeNull();
    expect(pcloudSameAppWarning(remotes, "   ")).toBeNull();
    // An unreadable remote (no public config) has no client ID to compare.
    expect(pcloudSameAppWarning([row("c9", "Lost", "pcloud", null)], PC_ID)).toBeNull();
  });

  it("pcloudSameAppWarning: one remote, several of one account (through namesText), and a typed client ID with spaces around it", () => {
    expect(pcloudSameAppWarning([pc("c1", "Photos"), pc("c2", "Other", "otherclient")], PC_ID)).toBe(ONE);
    expect(pcloudSameAppWarning([pc("c1", "Photos")], `  ${PC_ID} `)).toBe(ONE);
    const same = { account: "me@example.com" };
    expect(pcloudSameAppWarning([pc("c1", "Photos", PC_ID, same), pc("c2", "Work", PC_ID, same)], PC_ID)).toBe(TWO);
    const four = ["Photos", "Work", "Music", "Films"].map((n, i) => pc(`c${i}`, n, PC_ID, same));
    expect(pcloudSameAppWarning(four, PC_ID)).toBe(
      "pCloud keeps one sign-in for each app and account. If your browser is signed in to the pCloud account that Photos, Work and 2 more use, those remotes stop working until they are reconnected, and reconnecting one of them stops this one. One remote is enough for one pCloud account: every job can choose its own folder.",
    );
  });

  it("pcloudSameAppWarning: remotes of the app with different accounts get their own wording (the owner's, 2026-12-18; 10.3 has none)", () => {
    expect(pcloudSameAppWarning([pc("c1", "Photos"), pc("c2", "Work")], PC_ID)).toBe(
      "pCloud keeps one sign-in for each app and account. Photos and Work use this app with different pCloud accounts. If your browser is signed in to the account of one of them, every one of them with that account stops working until it is reconnected, and reconnecting any of those remotes stops this one. One remote is enough for one pCloud account: every job can choose its own folder.",
    );
    // One email in two regions is two accounts (a userid lives in one region).
    expect(pcloudSameAppWarning([pc("c1", "Photos", PC_ID, { account: "me@example.com", region: "us" }), pc("c2", "Work", PC_ID, { account: "me@example.com", region: "eu" })], PC_ID)).toBe(
      "pCloud keeps one sign-in for each app and account. Photos and Work use this app with different pCloud accounts. If your browser is signed in to the account of one of them, every one of them with that account stops working until it is reconnected, and reconnecting any of those remotes stops this one. One remote is enough for one pCloud account: every job can choose its own folder.",
    );
    // One email in one region is one account.
    const same = { account: "me@example.com", region: "eu" };
    expect(pcloudSameAppWarning([pc("c1", "Photos", PC_ID, same), pc("c2", "Work", PC_ID, same)], PC_ID)).toMatch(/that Photos and Work use, those remotes/);
  });

  it("connectSignInWarning: pCloud's only; the other types have none, even with a pCloud remote of that client ID", () => {
    const remotes = [pc("c1", "Photos")];
    expect(connectSignInWarning("pcloud", remotes, PC_ID)).toBe(ONE);
    for (const type of ["gdrive", "onedrive", "dropbox"] as const) expect(connectSignInWarning(type, remotes, PC_ID), type).toBeNull();
  });

  it("pcloudReconnectWarning: null unless another pCloud remote has the same client ID, account and region; then it names them", () => {
    const me = pc("c1", "Photos", PC_ID, { account: "me@example.com", region: "eu" });
    const twin = (id: string, name: string, patch: Record<string, unknown> = {}) =>
      pc(id, name, PC_ID, { account: "me@example.com", region: "eu", ...patch });
    expect(pcloudReconnectWarning([me], me)).toBeNull();
    expect(pcloudReconnectWarning([me, twin("c2", "Other app", { clientId: "otherclient" })], me)).toBeNull();
    expect(pcloudReconnectWarning([me, dbx("d1", "Box", PC_ID, { account: "me@example.com", region: "eu" })], me)).toBeNull();
    expect(pcloudReconnectWarning([me, twin("c2", "Work")], me)).toBe("Reconnecting ends the sign-in of Work, which uses the same pCloud app and account.");
    expect(pcloudReconnectWarning([twin("c2", "Work"), me, twin("c3", "Music")], me)).toBe(
      "Reconnecting ends the sign-in of Work and Music, which use the same pCloud app and account.",
    );
    // Audit A L2: another account (or region) with the same app. pCloud shows no account chooser,
    // so a browser signed in to that account ends that remote's sign-in, and this one stays as it was.
    expect(pcloudReconnectWarning([me, twin("c2", "Other account", { account: "you@example.com" })], me)).toBe(
      "pCloud signs in the account your browser is signed in to. If that is the account of Other account, which uses the same pCloud app, Other account stops working until it is reconnected, and this remote is not changed.",
    );
    expect(pcloudReconnectWarning([me, twin("c2", "Other region", { region: "us" }), twin("c3", "Music", { account: "you@example.com" })], me)).toBe(
      "pCloud signs in the account your browser is signed in to. If that is the account of one of Other region and Music, which use the same pCloud app, the ones with that account stop working until they are reconnected, and this remote is not changed.",
    );
    expect(pcloudReconnectWarning([me, twin("c2", "Work"), twin("c3", "Music", { account: "you@example.com" })], me)).toBe(
      "Reconnecting ends the sign-in of Work, which uses the same pCloud app and account. pCloud signs in the account your browser is signed in to. If that is the account of Music, which uses the same pCloud app, Music stops working until it is reconnected, and this remote is not changed.",
    );
    // Not for another type, nor for a remote whose settings cannot be read.
    expect(pcloudReconnectWarning([twin("c2", "Work")], dbx("d1", "Box", PC_ID, { account: "me@example.com", region: "eu" }))).toBeNull();
    expect(pcloudReconnectWarning([twin("c2", "Work")], row("c9", "Lost", "pcloud", null))).toBeNull();
  });

  it("reconnectSameAppText: one line naming the other remotes in the Reconnect panel; for pCloud the sign-in warning is that line when it is shown", () => {
    const me = pc("c1", "Photos", PC_ID, { account: "me@example.com", region: "eu" });
    const twin = (id: string, name: string, patch: Record<string, unknown> = {}) =>
      pc(id, name, PC_ID, { account: "me@example.com", region: "eu", ...patch });
    // The warning names every other remote of the app (same account, other account) and pCloud
    // renews no secret: the "also used by" line would only repeat the names.
    for (const others of [[twin("c2", "Work")], [twin("c2", "Work", { account: "you@example.com" })], [twin("c2", "Work"), twin("c3", "Music", { region: "us" })]]) {
      expect(pcloudReconnectWarning(others, me)).not.toBeNull();
      expect(reconnectSameAppText(others, me, "pcloud")).toBeNull();
    }
    // No warning (this remote's account is not known): the names stay, once.
    const noAccount = pc("c1", "Photos", PC_ID, { account: "", region: "eu" });
    expect(pcloudReconnectWarning([twin("c2", "Work")], noAccount)).toBeNull();
    expect(reconnectSameAppText([twin("c2", "Work")], noAccount, "pcloud")).toBe("This app is also used by Work.");
    // A remote the warning would not name (another app passed in): the line stays.
    expect(reconnectSameAppText([twin("c2", "Work", { clientId: "otherclient" })], me, "pcloud")).toBe("This app is also used by Work.");
    expect(reconnectSameAppText([], me, "pcloud")).toBeNull();
    // The other types keep sameAppText, with its secret-renewal fact.
    const g = gd("g1", "Drive");
    expect(reconnectSameAppText([gd("g2", "Work")], g, "gdrive")).toBe(sameAppText(["Work"], "gdrive"));
  });

  it("the Remotes page shows the “also used by” line once: in the Reconnect panel while it is open, else in the row", () => {
    const pages = import.meta.glob("../../web/src/pages/Remotes.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    const page = pages["../../web/src/pages/Remotes.tsx"] ?? "";
    expect(page).toContain("const sharedText = reconnectSameAppText(props.others, remote, type);");
    expect(page).toContain('{sharedText !== null && panel !== "reconnect" && (');
  });

  it("the Remotes page shows each warning above its button and describes the button with it", () => {
    const pages = import.meta.glob("../../web/src/pages/Remotes.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    const page = pages["../../web/src/pages/Remotes.tsx"] ?? "";
    expect(page).toContain('const signInWarning = connectSignInWarning(draft.type, props.remotes, app !== "" ? (chosen?.clientId ?? "") : draft.clientId);');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a line of the page's source that holds a template literal
    expect(page).toContain('<p className="alert alert-warn" id={`${titleId}-sign-in-warning`}>');
    expect(page).toContain("const signInWarning = pcloudReconnectWarning(props.others, remote);");
    expect(page).toContain('<p className="alert alert-warn" id={signInWarningId}>');
  });

  it("no pCloud text of the module says a sign-in is still valid (R22 replaced it)", () => {
    const sources = import.meta.glob("../../web/src/oauth-form.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    const source = sources["../../web/src/oauth-form.ts"] ?? "";
    expect(source.length).toBeGreaterThan(0);
    expect(source).not.toMatch(/still valid/i);
    for (const text of [PCLOUD_NOTE, PCLOUD_RECONNECTED_NOTE, PCLOUD_DELETE_NOTE, PCLOUD_REFUSED_TEXT, PCLOUD_ACCOUNT_LINE]) {
      expect(text).not.toMatch(/still valid|earlier sign-in is/i);
    }
  });
});

/* ------------------------------------------------------------------ "App used by" and "Use the app of another remote" (10.11) */

describe("(10.11) the app choice's words: no text the Remotes page renders says “existing remote”", () => {
  // Raw sources of the SPA and of shared/, inlined by Vite at test time.
  const sources = {
    ...(import.meta.glob("../../web/src/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>),
    ...(import.meta.glob("../../shared/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>),
  };
  const PAGE = "../../web/src/pages/Remotes.tsx";

  /** A path as `a/b/../c` → `a/c` (the glob's keys are relative to this file). */
  const normal = (path: string) => {
    const out: string[] = [];
    for (const part of path.split("/")) {
      if (part === "..") {
        if (out.length > 0 && out.at(-1) !== "..") out.pop();
        else out.push(part);
      } else if (part !== ".") out.push(part);
    }
    return out.join("/");
  };

  /** The page and the modules of web/src and shared/ it imports, by their glob keys. */
  function pageAndImports(): string[] {
    const page = sources[PAGE] ?? "";
    const dir = PAGE.slice(0, PAGE.lastIndexOf("/"));
    const keys = [PAGE];
    for (const m of page.matchAll(/from "(\.{1,2}\/[^"]+)\.js"/g)) {
      const base = normal(`${dir}/${m[1]!}`);
      const key = [`${base}.ts`, `${base}.tsx`].find((k) => sources[k] !== undefined);
      expect(key, m[1]).toBeDefined();
      keys.push(key!);
    }
    return keys;
  }

  /**
   * `source` without its code comments, which are not texts: block comments (JSX's {/* … *\/}
   * and JSDoc included) and whole-line // comments. A comment after code on its line stays, so
   * a scan can only be stricter for it.
   */
  const withoutComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  /** Every run of white space as one space, so words split over two lines are found. */
  const folded = (text: string) => text.replace(/\s+/g, " ");

  it("withoutComments leaves out block, JSDoc, JSX and whole-line comments, and keeps strings and JSX text", () => {
    const sample = [
      "/** the app of an existing",
      " * remote */",
      "// an existing remote",
      "  // existing remote",
      'const a = "kept text";',
      "<p>{/* existing remote */}Shown text</p>",
    ].join("\n");
    const out = folded(withoutComments(sample));
    expect(out).not.toMatch(/existing remote/i);
    expect(out).toContain('const a = "kept text";');
    expect(out).toContain("<p>{}Shown text</p>");
  });

  it("the page and every module it imports (positive control: the modules the texts come from are among them)", () => {
    const keys = pageAndImports();
    for (const must of [
      "../../web/src/oauth-form.ts",
      "../../web/src/connect-memo.ts",
      "../../web/src/settings-file.ts",
      "../../web/src/api.ts",
      "../../web/src/remote-form.ts",
      "../../shared/expiry-text.ts",
    ]) {
      expect(keys, must).toContain(must);
    }
    // Their comments do say it (so leaving comments out is what the scan relies on).
    expect(keys.some((k) => /existing\s+remote/i.test(sources[k] ?? ""))).toBe(true);
  });

  it("no text of the page or of those modules says “existing remote” (comments left out)", () => {
    for (const key of pageAndImports()) {
      const text = folded(withoutComments(sources[key] ?? ""));
      expect(text.length, key).toBeGreaterThan(0);
      expect(text, key).not.toMatch(/existing remote/i);
    }
  });

  it("the choice reads “Use the app of another remote”, and the select is labelled “App used by”", () => {
    const page = sources[PAGE] ?? "";
    expect(page).toContain('Use the app of another remote{firstUsable === undefined ? needsSecretText(draft.type) : ""}');
    expect(page).toContain("-app-from`}>App used by</label>");
    expect(folded(withoutComments(page))).not.toMatch(/>\s*App of\s*</);
    // appChoiceLabel and namesText keep the names list as it is: "App used by: pcloud and pcloud2".
    const choices = appChoices(
      [
        row("p1", "pcloud", "pcloud", { clientId: "PCID", region: "eu", account: "a@example.com", clientSecret: null, refreshToken: null }, { auth: "ok" }),
        row("p2", "pcloud2", "pcloud", { clientId: "PCID", region: "eu", account: "b@example.com", clientSecret: null, refreshToken: null }, { auth: "ok" }),
      ],
      "pcloud",
    );
    expect(choices.map((c) => appChoiceLabel("pcloud", c))).toEqual(["pcloud and pcloud2"]);
  });
});
