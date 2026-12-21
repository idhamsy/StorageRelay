/**
 * The browser smoke test of the app (pre-release Task 7, rulings R3 and R4): one browser
 * context, serial, each test building on the last, against the launcher's app instance (dev
 * bypass, loopback) and its test SFTP server as both source and destination. Controls are found
 * by role and accessible name, with the texts of web/src as they are.
 *
 * Console errors, uncaught page errors and CSP violations are collected for the whole file and
 * asserted in afterAll. The one expected entry is the browser's own line for the 409 of the
 * stale-tab save (test 4).
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { type E2EState, readState, type SftpDump, seedFile, sftpControl } from "./state.js";

const SRC_REMOTE = "e2e source";
const DST_REMOTE = "e2e destination";
const JOB = "e2e backup";

/** web/src/pages/JobEditor.tsx JOB_CHANGED. */
const JOB_CHANGED = "This job was changed in another tab — reload the page to edit the current version";
/** web/src/remote-form.ts validateDraft (no key fetched) and HOST_KEY_CONFIRM (fetched, not ticked). */
const HOST_KEY_MISSING = "Fetch the server's host key, compare it and confirm it";
const HOST_KEY_CONFIRM = "Compare the fingerprint with the server's own, then tick the box to confirm it";

/** web/src/notify-form.ts BINDING_MISSING_HINT: the e2e app has no send_email binding. */
const BINDING_MISSING =
  'This Worker has no email binding. Add the send_email line to wrangler.jsonc and deploy again (see "Set it up" in docs/notifications.md).';

/** web/src/oauth-form.ts PCLOUD_ACCOUNT_LINE: under Connect and under the Reconnect panel's Continue. */
const PCLOUD_ACCOUNT_LINE = "pCloud connects the account your browser is signed in to; to connect another one, sign out at pCloud first.";
/** web/src/oauth-form.ts PCLOUD_DELETE_NOTE: the last sentences of a pCloud remote's delete confirmation. */
const PCLOUD_DELETE_NOTE =
  "StorageRelay cannot sign out of pCloud for you. To end this connection at pCloud, open pCloud's website, Settings, Linked Apps, and delete the app there. That disconnects every remote that uses the same pCloud app and account.";
/** web/src/oauth-form.ts PCLOUD_RECONNECTED_NOTE: the row's note after a reconnect of a pCloud remote. */
const PCLOUD_RECONNECTED_NOTE =
  "Signed in again. pCloud keeps one sign-in for each app and account, so pCloud is expected to have ended the one before it. To be sure nothing else holds access, delete the app under pCloud's Settings, Linked Apps, and connect again.";
/** web/src/oauth-form.ts pcloudSameAppWarning for the routed row: above Connect when the new remote uses its app (R22, 10.3). */
const PCLOUD_SAME_APP_WARNING =
  "pCloud keeps one sign-in for each app and account. If your browser is signed in to the pCloud account that e2e pCloud uses, that remote stops working until it is reconnected, and reconnecting it stops this one. One remote is enough for one pCloud account: every job can choose its own folder.";

const STALE_TAB_TEST = "a job changed in another tab cannot be overwritten";
/** How long a run of the app may take to end (it runs in a local Workflow). */
const RUN_TIMEOUT = 150_000;

interface Problem {
  test: string;
  text: string;
}

let state: E2EState;
let context: BrowserContext | undefined;
let page: Page;
const problems: Problem[] = [];
let current = "beforeAll";

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** What the test SFTP server holds under the job's destination folder. */
async function dstDump(): Promise<SftpDump> {
  const prefix = `${state.seed.home}/${state.seed.dst}`;
  return (await sftpControl("main", `__dump?prefix=${encodeURIComponent(prefix)}`)) as SftpDump;
}

/** The destination after the first backup (test 5), compared after the approved deletions (test 6). */
let afterBackup: SftpDump | undefined;

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }) => {
  state = readState();
  const ctx = await browser.newContext();
  context = ctx;
  await ctx.exposeBinding("__e2eCspViolation", (_source, text: string) => {
    problems.push({ test: current, text: `CSP violation: ${text}` });
  });
  await ctx.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => {
      const report = (window as unknown as { __e2eCspViolation?: (text: string) => void }).__e2eCspViolation;
      report?.(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  ctx.on("console", (msg) => {
    if (msg.type() === "error") problems.push({ test: current, text: msg.text() });
  });
  ctx.on("weberror", (err) => problems.push({ test: current, text: `uncaught: ${err.error().message}` }));
  page = await ctx.newPage();
});

test.beforeEach(() => {
  current = test.info().title;
});

test.afterAll(async () => {
  await context?.close();
  // The browser logs a failed request as a console error: the stale tab's refused save is one.
  const unexpected = problems.filter((p) => !(p.test === STALE_TAB_TEST && /status of 409/.test(p.text)));
  expect(unexpected, "console errors, page errors and CSP violations").toEqual([]);
});

/** Waits until the run on screen has ended; returns its status line ("Run status: …"). */
async function runEnded(p: Page): Promise<string> {
  const status = p.getByRole("status").filter({ hasText: /^Run status:/ });
  await expect(status).toHaveText(/^Run status: (Succeeded|Failed|Cancelled|Nothing copied)/, { timeout: RUN_TIMEOUT });
  return (await status.textContent()) ?? "";
}

/** Adds an SFTP remote of the test server through the form; `refuseFirst`: try saving before confirming the key. */
async function addSftpRemote(p: Page, name: string, refuseFirst: boolean): Promise<void> {
  await p.getByRole("button", { name: "SFTP", exact: true }).click();
  await p.getByLabel("Name", { exact: true }).fill(name);
  await p.getByLabel("Host", { exact: true }).fill(state.sftp.host);
  await p.getByLabel("Port", { exact: true }).fill(String(state.sftp.port));
  await p.getByLabel("User", { exact: true }).fill(state.sftp.user);
  await p.getByLabel("Password", { exact: true }).fill(state.sftp.password);

  const saveRemote = p.getByRole("button", { name: "Save remote", exact: true });
  // A saved remote is a row of the list, headed by its name.
  const stored = p.getByRole("region", { name: "Your remotes" }).getByRole("heading", { name, exact: true });
  if (refuseFirst) {
    // No key fetched: refused, with the form's message under the host key and the summary.
    await saveRemote.click();
    await expect(p.getByText(HOST_KEY_MISSING)).toBeVisible();
    await expect(p.getByText("Fix the highlighted field.")).toBeVisible();
  }

  await p.getByRole("button", { name: "Fetch host key" }).click();
  await expect(p.locator(".hostkey-value")).toHaveText(state.sftp.hostKeySha256);

  if (refuseFirst) {
    // Fetched but not confirmed: still refused.
    await saveRemote.click();
    await expect(p.getByText(HOST_KEY_CONFIRM)).toBeVisible();
    // Neither refused save stored anything.
    await expect(stored).toHaveCount(0);
  }

  await p.getByLabel("I compared the fingerprint and it matches").check();
  await p.getByRole("button", { name: "Save and test", exact: true }).click();
  await expect(p.getByText(`Saved “${name}”. Connected.`, { exact: false })).toBeVisible({ timeout: 60_000 });
  await expect(stored).toHaveCount(1);
}

test("the app loads on loopback and the console stays clean", async () => {
  const response = await page.goto(`${state.appUrl}/`);
  expect(response?.status()).toBe(200);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(/^(Welcome|Jobs$)/);
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
});

test("an SFTP remote cannot be saved until its host key is confirmed", async () => {
  await page.goto(`${state.appUrl}/remotes`);
  await expect(page.getByRole("heading", { level: 1, name: "Remotes" })).toBeVisible();
  await addSftpRemote(page, SRC_REMOTE, true);
  // A second remote of the same server, for the destination.
  await addSftpRemote(page, DST_REMOTE, false);
});

test("ticking Mirror deletions does not turn it on", async () => {
  await page.goto(`${state.appUrl}/jobs/new`);
  await expect(page.getByRole("heading", { level: 1, name: "New job" })).toBeVisible();
  await page.getByLabel("Job name").fill(JOB);
  await page.getByLabel("Source remote", { exact: true }).selectOption({ label: SRC_REMOTE });
  await page.getByLabel("Source folder", { exact: true }).fill(state.seed.src);
  await page.getByLabel("Destination remote", { exact: true }).selectOption({ label: DST_REMOTE });
  await page.getByLabel("Destination folder", { exact: true }).fill(state.seed.dst);
  const names = page.getByLabel("Encrypt file and folder names too");
  await expect(names).toBeChecked();

  await page.getByText("Advanced: parallel transfers, part size, strict mode, previous versions, mirror deletions").click();
  const mirror = page.getByRole("checkbox", { name: "Mirror deletions" });
  const confirm = page.getByRole("group", { name: "Confirm turning on mirror deletions" });
  const keepOff = confirm.getByRole("button", { name: "Keep off" });

  // Ticking opens the confirmation, focus on the safe button; the switch stays off.
  await mirror.click();
  await expect(confirm).toBeVisible();
  await expect(keepOff).toBeFocused();
  await expect(mirror).not.toBeChecked();

  // Keep off: closed, still off, focus back on the switch.
  await keepOff.click();
  await expect(confirm).toHaveCount(0);
  await expect(mirror).not.toBeChecked();
  await expect(mirror).toBeFocused();

  // Only "Turn on mirror deletions" turns it on.
  await mirror.click();
  await confirm.getByRole("button", { name: "Turn on mirror deletions" }).click();
  await expect(mirror).toBeChecked();
  await expect(mirror).toBeFocused();

  // Turning it off needs no confirmation.
  await mirror.click();
  await expect(mirror).not.toBeChecked();
  await expect(confirm).toHaveCount(0);

  // File names not encrypted on an SFTP destination: unavailable, but focusable, with its reason.
  await names.uncheck();
  await expect(mirror).toHaveAttribute("aria-disabled", "true");
  await expect(mirror).toHaveAccessibleDescription(/mirror deletions need Encrypt/);
  await expect(page.locator("label.mirror-label")).toHaveCSS("opacity", "0.6");
  await page.getByLabel("Previous versions to keep").focus();
  await page.keyboard.press("Tab");
  await expect(mirror).toBeFocused();
  await page.keyboard.press("Space");
  await expect(mirror).not.toBeChecked();
  await expect(confirm).toHaveCount(0);
  // Playwright treats aria-disabled controls as disabled and would wait: force the click, as a user can make it.
  await mirror.click({ force: true });
  await expect(mirror).not.toBeChecked();
  await expect(confirm).toHaveCount(0);
  await page.locator("label.mirror-label").click({ force: true });
  await expect(mirror).not.toBeChecked();
  await expect(confirm).toHaveCount(0);

  // Names encrypted again: available again; turn it on for the rest of the file.
  await names.check();
  // The confirmation does not reopen by itself once the switch is available again.
  await expect(confirm).toHaveCount(0);
  await expect(mirror).not.toHaveAttribute("aria-disabled", "true");
  await mirror.click();
  await confirm.getByRole("button", { name: "Turn on mirror deletions" }).click();
  await expect(mirror).toBeChecked();
  await expect(page.getByLabel("Previous versions to keep")).toHaveValue("0");
});

test(STALE_TAB_TEST, async () => {
  // Save the job built above (mirror on, versions 0).
  await page.getByRole("button", { name: "Save job", exact: true }).click();
  await page.waitForURL(/\/jobs$/);
  const href = await page.getByRole("link", { name: `Edit ${JOB}` }).getAttribute("href");
  expect(href).toMatch(/^\/jobs\/[^/]+$/);

  const second = await (context as BrowserContext).newPage();
  try {
    for (const p of [page, second]) {
      await p.goto(`${state.appUrl}${href}`);
      await expect(p.getByLabel("Job name")).toHaveValue(JOB);
    }
    // The first tab saves a change.
    await page.getByLabel("Parallel transfers").selectOption("1");
    await page.getByRole("button", { name: "Save job", exact: true }).click();
    await page.waitForURL(/\/jobs$/);

    // The second, loaded before that save, is refused.
    await second.getByLabel("Parallel transfers").selectOption("3");
    await second.getByRole("button", { name: "Save job", exact: true }).click();
    await expect(second.getByText(JOB_CHANGED)).toBeVisible();

    // The stored job is the first tab's.
    await second.reload();
    await expect(second.getByLabel("Parallel transfers")).toHaveValue("1");
    await expect(second.getByRole("checkbox", { name: "Mirror deletions" })).toBeChecked();
    await expect(second.getByLabel("Previous versions to keep")).toHaveValue("0");
  } finally {
    await second.close();
  }
});

test("a backup runs, and Browse downloads a file decrypted", async () => {
  await page.goto(`${state.appUrl}/jobs`);
  await page.getByRole("button", { name: "Run now", exact: true }).click();
  await page.waitForURL(/\/runs\/[^/]+$/);
  expect(await runEnded(page)).toBe("Run status: Succeeded");

  // At the destination: four stored files, none under a plaintext name, none holding a seed's bytes.
  const stored = await dstDump();
  expect(stored.files).toHaveLength(4);
  const seedHashes = state.seed.files.map((f) => sha256(Buffer.from(f.base64, "base64")));
  for (const f of stored.files) {
    for (const plain of ["a.txt", "b.txt", "c.bin", "Report.txt", "docs"]) expect(f.path).not.toContain(plain);
    expect(seedHashes).not.toContain(f.sha256);
  }
  afterBackup = stored;

  await page.goto(`${state.appUrl}/jobs`);
  await page.getByRole("link", { name: `Browse the backup of ${JOB}` }).click();
  // Decrypted names at the destination's root.
  await expect(page.getByRole("button", { name: "Download a.txt", exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.locator(".browse-name").filter({ hasText: /^a\.txt$/ })).toBeVisible();
  await expect(page.locator(".browse-name").filter({ hasText: /^docs$/ })).toBeVisible();
  await expect(page.getByText("decrypted", { exact: true }).first()).toBeVisible();

  await page.getByRole("button", { name: /^docs/ }).click();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download c.bin", exact: true }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("c.bin");
  const saved: string | null = await file.path();
  expect(saved).not.toBeNull();
  const bytes = await readFile(saved as string);
  expect(sha256(bytes)).toBe(sha256(Buffer.from(seedFile(state, "docs/c.bin").base64, "base64")));
});

test("more than half the files gone: deletions wait for an approval of the count shown", async () => {
  // Three of the four source files go: reset the source folder (an unscoped reset is refused by
  // the fake), then seed a.txt again with the same bytes and mtime, so it is unchanged for the run.
  const srcDir = `${state.seed.home}/${state.seed.src}`;
  const keep = seedFile(state, "a.txt");
  await sftpControl("main", "__reset", { pathPrefix: srcDir });
  await sftpControl("main", "__seed", { files: [keep] });
  const dump = (await sftpControl("main", `__dump?prefix=${encodeURIComponent(srcDir)}`)) as SftpDump;
  expect(dump.files.map((f) => f.path)).toEqual([keep.path]);

  // The run copies nothing new and skips its deletions.
  await page.goto(`${state.appUrl}/jobs`);
  await page.getByRole("button", { name: "Run now", exact: true }).click();
  await page.waitForURL(/\/runs\/[^/]+$/);
  await runEnded(page);
  await expect(page.getByText(/^Mirror deletions skipped: 3 of 4 backed-up files would be deleted/)).toBeVisible();

  // The Jobs page offers the approval; opening it moves focus to Cancel, Cancel moves it back.
  await page.goto(`${state.appUrl}/jobs`);
  const allow = page.getByRole("button", { name: `Run now and allow large deletions for ${JOB}` });
  await allow.click();
  const confirm = page.getByRole("group", { name: `Confirm allowing large deletions for ${JOB}` });
  await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
  await expect(confirm.getByRole("button", { name: "Delete up to 3 files" })).toBeVisible();
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(allow).toBeFocused();

  // Approve: the new run's page opens with focus on its heading, and the run deletes three files.
  await allow.click();
  await confirm.getByRole("button", { name: "Delete up to 3 files" }).click();
  await page.waitForURL(/\/runs\/[^/]+$/);
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
  expect(await runEnded(page)).toBe("Run status: Succeeded");
  // Gate A of the Dropbox plan: the figures say how many files this run copied (none: a.txt is
  // unchanged), and the Deletions card names the destination, never read as the source.
  const figure = (label: string) =>
    page
      .locator(".run-stats > div")
      .filter({ has: page.getByText(label, { exact: true }) })
      .locator("dd");
  await expect(figure("Copied")).toHaveText("0");
  await expect(page.getByRole("heading", { level: 2, name: `Deletions at ${DST_REMOTE} (the destination)` })).toBeVisible();
  await expect(page.getByText("They never change the source.", { exact: false })).toBeVisible();
  const deletions = page.getByRole("group", { name: "Show deletions" });
  await expect(deletions.getByRole("button", { name: "Deleted (3)" })).toHaveAttribute("aria-pressed", "true");
  const deleted = page.getByRole("region", { name: "Deleted: deletions" });
  await expect(deleted.locator("tbody tr")).toHaveCount(3);
  await expect(deleted).toContainText("Report.txt");
  await expect(deleted).toContainText("c.bin");

  // At the destination: only a.txt's copy is left, untouched by both runs (a.txt never changed),
  // at the destination's top level. Folders are never deleted (src/engine/mirror.ts), so the
  // encrypted docs folder stays, empty.
  const left = await dstDump();
  expect(left.files).toHaveLength(1);
  const copy = left.files[0];
  if (copy === undefined) throw new Error("no file left at the destination");
  expect(afterBackup?.files).toContainEqual(copy);
  expect(copy.path.slice(0, copy.path.lastIndexOf("/"))).toBe(`${state.seed.home}/${state.seed.dst}`);
});

test("Settings shows the Notifications card and says the binding is missing", async () => {
  // The launcher's app has no send_email binding (wrangler.jsonc ships it commented out, R1).
  await page.goto(`${state.appUrl}/settings`);
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  const card = page.getByRole("region", { name: "Notifications" });
  await expect(card).toBeVisible();
  await expect(card.getByText(BINDING_MISSING, { exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: "Send a test email" })).toBeDisabled();
  // The form's own check: nothing is sent, the invalid field says why and gets the focus.
  await card.getByLabel("To", { exact: true }).fill("a@b");
  await card.getByLabel("From", { exact: true }).fill("storagerelay@example.com");
  await card.getByRole("button", { name: "Save", exact: true }).click();
  await expect(card.getByText("To must be one email address")).toBeVisible();
  await expect(card.getByLabel("To", { exact: true })).toBeFocused();
});

test("the Add-remote form offers Dropbox and shows its own fields; no request goes to Dropbox or starts a sign-in", async () => {
  // Dropbox plan Task 9: the form only, as for the other connected types (no sign-in is made).
  await page.goto(`${state.appUrl}/remotes`);
  await expect(page.getByRole("heading", { level: 1, name: "Remotes" })).toBeVisible();
  // Every request the page sends from here on: none may go to Dropbox or start a sign-in.
  const requests: string[] = [];
  const record = (req: { url(): string }) => requests.push(req.url());
  page.on("request", record);
  try {
    const types = page.getByRole("group", { name: "Remote type" });
    // OneDrive first: the account type and "Encode special names" are there, so the absence
    // checks below look for names that exist.
    await types.getByRole("button", { name: "OneDrive", exact: true }).click();
    await expect(page.getByRole("group", { name: "Account type" })).toBeVisible();
    await expect(page.getByRole("checkbox", { name: "Encode special names" })).toBeVisible();
    await expect(page.getByLabel("Client ID", { exact: true })).toBeVisible();

    await types.getByRole("button", { name: "Dropbox", exact: true }).click();
    await expect(types.getByRole("button", { name: "Dropbox", exact: true })).toHaveAttribute("aria-pressed", "true");
    // web/src/oauth-form.ts oauthFormKind("dropbox"): the app key and app secret, not a client ID.
    await expect(page.getByLabel("App key", { exact: true })).toBeVisible();
    await expect(page.getByLabel("App secret", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Client ID", { exact: true })).toHaveCount(0);
    // The redirect URI to register, on this app's own origin.
    await expect(page.getByLabel("Redirect URI", { exact: true })).toHaveValue(`${state.appUrl}/api/oauth/callback/dropbox`);
    // Neither OneDrive's account type nor "Encode special names" (Dropbox has no name set).
    await expect(page.getByRole("group", { name: "Account type" })).toHaveCount(0);
    await expect(page.getByRole("checkbox", { name: "Encode special names" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Connect with Dropbox", exact: true })).toBeVisible();
  } finally {
    page.off("request", record);
  }
  for (const url of requests) {
    expect(url).not.toMatch(/dropboxapi\.com|www\.dropbox\.com|\/api\/oauth\//);
  }
});

test("pCloud: the Add-remote form shows its fields and the account line; a pCloud row's delete names Linked Apps; after a reconnect the row's note shows once, Dismiss removes it and a reload does not bring it back", async () => {
  // pCloud plan Task 9 (and the Task 8 review's M-6). The form is the app's own, as the Dropbox
  // test above checks it. No pCloud remote can be connected here (the Worker would have to reach
  // pCloud), so the row is the browser's alone: the page's GET /api/remotes is answered with the
  // Worker's own list plus one pCloud remote, its POST /api/oauth/start with a pCloud sign-in
  // address, and that address with a redirect back to /remotes?connected=<id>, as the Worker's
  // callback sends after a reconnect. Nothing of that remote reaches the Worker, and nothing
  // leaves for pCloud.
  const PCLOUD_ID = "e2e-pcloud-remote";
  const PCLOUD_NAME = "e2e pCloud";
  const pcloudRow = {
    id: PCLOUD_ID,
    name: PCLOUD_NAME,
    type: "pcloud",
    config: { clientId: "e2e-pcloud-client-id", account: "e2e.pcloud@example.com", region: "eu", clientSecret: null, accessToken: null },
    hasSecret: true,
    auth: "ok",
    accessExpiresAt: null,
  };
  const requests: { method: string; url: string }[] = [];
  const record = (req: { method(): string; url(): string }) => requests.push({ method: req.method(), url: req.url() });
  const starts: unknown[] = [];
  const isList = (url: URL) => url.origin === state.appUrl && url.pathname === "/api/remotes";
  const isStart = (url: URL) => url.origin === state.appUrl && url.pathname === "/api/oauth/start";
  const isSignIn = (url: URL) => url.hostname === "my.pcloud.com";
  page.on("request", record);
  await page.route(isList, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const list = (await response.json()) as unknown[];
    await route.fulfill({ response, json: [...list, pcloudRow] });
  });
  await page.route(isStart, async (route) => {
    starts.push(route.request().postDataJSON());
    const back = `${state.appUrl}/api/oauth/callback/pcloud`;
    const authorizeUrl = `https://my.pcloud.com/oauth2/authorize?client_id=${pcloudRow.config.clientId}&response_type=code&redirect_uri=${encodeURIComponent(back)}&state=e2e-state`;
    await route.fulfill({ status: 200, json: { authorizeUrl } });
  });
  await page.route(isSignIn, (route) => route.fulfill({ status: 302, headers: { location: `${state.appUrl}/remotes?connected=${PCLOUD_ID}` } }));
  try {
    await page.goto(`${state.appUrl}/remotes`);
    await expect(page.getByRole("heading", { level: 1, name: "Remotes" })).toBeVisible();
    const types = page.getByRole("group", { name: "Remote type" });
    // S3-compatible, WebDAV, SFTP, Google Drive, OneDrive, Dropbox and pCloud.
    await expect(types.getByRole("button")).toHaveCount(7);

    // pCloud is its own type: the WebDAV menu offers no pCloud preset (pCloud plan Task 1).
    await types.getByRole("button", { name: "WebDAV", exact: true }).click();
    const providers = await page.getByLabel("Provider", { exact: true }).locator("option").allTextContents();
    expect(providers.length).toBeGreaterThan(1);
    for (const label of providers) expect(label).not.toMatch(/pcloud/i);

    await types.getByRole("button", { name: "pCloud", exact: true }).click();
    await expect(types.getByRole("button", { name: "pCloud", exact: true })).toHaveAttribute("aria-pressed", "true");
    // The list holds a pCloud remote (the routed row), so the form starts on "Use the app of
    // another remote" (Ruling R6), without the guide or the client fields; "Enter another app"
    // shows them (web/src/pages/Remotes.tsx ConnectForm).
    const appGroup = page.getByRole("group", { name: "OAuth app" });
    await expect(appGroup.getByRole("radio", { name: /^Use the app of another remote/ })).toBeChecked();
    await expect(page.getByLabel("App used by", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Client ID", { exact: true })).toHaveCount(0);
    // Its app is the routed row's: the warning stands above Connect (R22, 10.3).
    await expect(page.getByText(PCLOUD_SAME_APP_WARNING, { exact: true })).toBeVisible();
    await appGroup.getByRole("radio", { name: /^Enter another app/ }).check();
    await expect(page.getByLabel("App used by", { exact: true })).toHaveCount(0);
    await expect(page.getByLabel("Client ID", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Client secret", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Redirect URI", { exact: true })).toHaveValue(`${state.appUrl}/api/oauth/callback/pcloud`);
    // Neither OneDrive's account type nor "Encode special names".
    await expect(page.getByRole("group", { name: "Account type" })).toHaveCount(0);
    await expect(page.getByRole("checkbox", { name: "Encode special names" })).toHaveCount(0);
    // The account line stands under Connect, and describes it.
    const connectButton = page.getByRole("button", { name: "Connect with pCloud", exact: true });
    await expect(connectButton).toBeVisible();
    await expect(connectButton).toHaveAccessibleDescription(PCLOUD_ACCOUNT_LINE);
    await expect(page.getByText(PCLOUD_ACCOUNT_LINE, { exact: true })).toBeVisible();

    // The pCloud row: its region and account; its delete confirmation says where the sign-in ends.
    const rowHeading = page.getByRole("region", { name: "Your remotes" }).getByRole("heading", { name: PCLOUD_NAME, exact: true });
    await expect(rowHeading).toHaveCount(1);
    await expect(page.getByText("pCloud · EU · e2e.pcloud@example.com", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: `Delete ${PCLOUD_NAME}`, exact: true }).click();
    const confirmDelete = page.getByRole("group", { name: `Confirm deleting ${PCLOUD_NAME}` });
    await expect(confirmDelete).toContainText(PCLOUD_DELETE_NOTE);
    await expect(confirmDelete).not.toContainText("is not revoked");
    await confirmDelete.getByRole("button", { name: "Keep remote", exact: true }).click();
    await expect(confirmDelete).toHaveCount(0);

    // Reconnect: the saved Client secret again (never a new one), the account line under Continue.
    const reconnectButton = page.getByRole("button", { name: `Reconnect ${PCLOUD_NAME}`, exact: true });
    await reconnectButton.click();
    const panel = page.getByRole("form", { name: `Reconnect ${PCLOUD_NAME}` });
    await expect(panel.getByLabel("Client secret (optional)", { exact: true })).toBeVisible(); // optional here: empty keeps the saved one
    const continueButton = panel.getByRole("button", { name: "Continue to pCloud", exact: true });
    await expect(continueButton).toHaveAccessibleDescription(PCLOUD_ACCOUNT_LINE);
    await continueButton.click();

    // Back from the sign-in: the notice, and the row's note once; the address loses its query.
    await expect(page.getByText(`Connected “${PCLOUD_NAME}”. Test it, then use it in a job.`, { exact: true })).toBeVisible();
    await expect(page).toHaveURL(`${state.appUrl}/remotes`);
    expect(starts).toEqual([{ remoteId: PCLOUD_ID }]);
    const note = page.getByText(PCLOUD_RECONNECTED_NOTE, { exact: true });
    await expect(note).toBeVisible();
    await page.getByRole("button", { name: `Dismiss the note about ${PCLOUD_NAME}`, exact: true }).click();
    await expect(note).toHaveCount(0);
    await expect(reconnectButton).toBeFocused();

    // A reload shows the row again without the note.
    await page.reload();
    await expect(rowHeading).toHaveCount(1);
    await expect(page.getByText(PCLOUD_RECONNECTED_NOTE, { exact: true })).toHaveCount(0);
  } finally {
    page.off("request", record);
    await page.unrouteAll({ behavior: "wait" });
  }
  // The routed remote never reached the Worker, and nothing went to pCloud but the one sign-in
  // address this test answered itself (the start request was answered here as well).
  for (const r of requests) expect(r.url, `${r.method} ${r.url}`).not.toMatch(/\/api\/remotes\/e2e-pcloud-remote/);
  const toPcloud = requests.filter((r) => /pcloud\.com/.test(new URL(r.url).hostname));
  expect(toPcloud.map((r) => `${r.method} ${new URL(r.url).hostname}`)).toEqual(["GET my.pcloud.com"]);
});
