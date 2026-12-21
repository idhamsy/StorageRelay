import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  api,
  ApiFailure,
  applyImport,
  browseAllVersions,
  browseDownload,
  browseInspect,
  browseList,
  browseVersions,
  downloadUrl,
  EXPORT_UNEXPECTED_MESSAGE,
  exportFileName,
  exportSettings,
  exportSettingsUrl,
  httpFailure,
  isJsonContentType,
  planImport,
  SETTINGS_FILE_FALLBACK_NAME,
  cancelRun,
  createJob,
  createRemote,
  deleteJob,
  deleteRemote,
  fetchSftpHostKey,
  getJob,
  getNotifications,
  getRun,
  getSettings,
  isOAuthType,
  isUnknownTypeRemote,
  listAllRemotes,
  OAUTH_TYPES,
  unknownType,
  listJobs,
  listRunItems,
  listRuns,
  previewSchedule,
  saveNotifications,
  sendTestEmail,
  startRun,
  startVerify,
  updateJob,
  listRemoteDir,
  listRemotes,
  renameRemote,
  retryOAuth,
  discardOAuthRetry,
  startOAuth,
  testRemote,
  updateOAuthRemote,
  updateRemote,
  type PublicRemote,
  type UnknownTypeRemote,
  type UnsupportedEntry,
} from "../../web/src/api.js";

const SECRET = "web-test-secret-do-not-leak";

interface Call {
  url: string;
  init: RequestInit;
}

let calls: Call[];
let respond: (call: Call) => Response | Promise<Response>;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function headersOf(call: Call): Headers {
  return new Headers(call.init.headers);
}

beforeEach(() => {
  calls = [];
  respond = () => json(200, {});
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = { url: String(input), init };
    calls.push(call);
    return respond(call);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function failureOf(p: Promise<unknown>): Promise<ApiFailure> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ApiFailure);
    return err as ApiFailure;
  }
  throw new Error("expected the call to fail");
}

describe("api()", () => {
  it("parses a 2xx JSON body and sends a same-origin GET without a body", async () => {
    respond = () => json(200, [{ id: "r1" }]);
    await expect(api("GET", "/api/remotes")).resolves.toEqual([{ id: "r1" }]);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call!.url).toBe("/api/remotes");
    expect(call!.init.method).toBe("GET");
    expect(call!.init.credentials).toBe("same-origin");
    expect(call!.init.body).toBeUndefined();
    expect(call!.init.mode ?? "cors").toBe("cors");
    expect(call!.init.redirect).toBe("manual");
    expect(headersOf(call!).get("accept")).toBe("application/json");
  });

  it("sends writes as JSON so the CSRF guard accepts them", async () => {
    await api("POST", "/api/x", { a: 1 });
    await api("PUT", "/api/x", { b: 2 });
    await api("DELETE", "/api/x");
    for (const call of calls) {
      expect(headersOf(call).get("content-type")).toBe("application/json");
      expect(call.init.credentials).toBe("same-origin");
      expect(typeof call.init.body).toBe("string");
    }
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ a: 1 });
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ b: 2 });
    expect(calls.map((c) => c.init.method)).toEqual(["POST", "PUT", "DELETE"]);
  });

  it("returns undefined for 204 No Content", async () => {
    respond = () => new Response(null, { status: 204 });
    await expect(api("DELETE", "/api/x")).resolves.toBeUndefined();
  });

  it("turns the error envelope into an ApiFailure with status, code and message", async () => {
    respond = () => json(409, { error: { code: "run_active", message: "a job using this remote has an active run" } });
    const err = await failureOf(api("PUT", "/api/remotes/r1", {}));
    expect(err.status).toBe(409);
    expect(err.code).toBe("run_active");
    expect(err.message).toBe("A job using this remote has an active run");
  });

  it("maps 401 to access_denied with the Access-expired message, whatever the body", async () => {
    respond = () => new Response("<html>denied</html>", { status: 401, headers: { "content-type": "text/html" } });
    const html = await failureOf(api("GET", "/api/settings"));
    expect(html.status).toBe(401);
    expect(html.code).toBe("access_denied");
    expect(html.message).toBe("Your Cloudflare Access session expired — reload the page");

    respond = () => json(401, { error: { code: "access_denied", message: "Cloudflare Access token is missing or invalid" } });
    const env = await failureOf(api("GET", "/api/settings"));
    expect(env.code).toBe("access_denied");
    expect(env.message).toBe("Your Cloudflare Access session expired — reload the page");
  });

  it("maps a redirect (Access sending an expired session to its login page) to access_denied", async () => {
    // With redirect: "manual" the browser hands back an opaque redirect instead of following it
    // cross-origin; a Response with that type cannot be constructed, so this is a stand-in.
    respond = () => ({ type: "opaqueredirect", status: 0, ok: false, headers: new Headers() }) as unknown as Response;
    for (const method of ["GET", "POST"] as const) {
      const err = await failureOf(api(method, "/api/remotes", method === "GET" ? undefined : {}));
      expect(err.status).toBe(401);
      expect(err.code).toBe("access_denied");
      expect(err.message).toBe("Your Cloudflare Access session expired — reload to sign in again");
    }
    for (const call of calls) expect(call.init.redirect).toBe("manual");
  });

  it("maps a non-JSON 502 to bad_gateway", async () => {
    respond = () => new Response("Bad Gateway", { status: 502, headers: { "content-type": "text/plain" } });
    const err = await failureOf(api("GET", "/api/remotes"));
    expect(err.status).toBe(502);
    expect(err.code).toBe("bad_gateway");
    expect(err.message).toMatch(/try again/i);
  });

  it("maps a non-JSON error of another status to http_error", async () => {
    respond = () => new Response("oops", { status: 500 });
    const err = await failureOf(api("GET", "/api/remotes"));
    expect(err.status).toBe(500);
    expect(err.code).toBe("http_error");
  });

  it("maps a network failure to code network with status 0", async () => {
    respond = () => {
      throw new TypeError("Failed to fetch");
    };
    const err = await failureOf(api("GET", "/api/remotes"));
    expect(err.status).toBe(0);
    expect(err.code).toBe("network");
  });

  it("maps a 2xx body that is not JSON to bad_response", async () => {
    respond = () => new Response("<html>login</html>", { status: 200, headers: { "content-type": "text/html" } });
    const err = await failureOf(api("GET", "/api/remotes"));
    expect(err.code).toBe("bad_response");
  });

  it("keeps the server's code for the setup page's 503 envelope", async () => {
    respond = () => json(503, { error: { code: "setup_required", message: "This app is not set up yet: see the setup page" } });
    const err = await failureOf(api("GET", "/api/settings"));
    expect(err.status).toBe(503);
    expect(err.code).toBe("setup_required");
  });
});

describe("typed helpers", () => {
  it("listRemotes and getSettings GET their endpoints", async () => {
    respond = (c) => (c.url === "/api/settings" ? json(200, { fingerprint: "ab", accessConfigured: true, version: "1", chunkSize: 1 }) : json(200, []));
    await expect(listRemotes()).resolves.toEqual([]);
    await expect(getSettings()).resolves.toMatchObject({ fingerprint: "ab", accessConfigured: true });
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ["GET", "/api/remotes"],
      ["GET", "/api/settings"],
    ]);
  });

  it("createRemote sends the secret in the JSON body, never the URL", async () => {
    respond = () => json(201, { id: "new-id" });
    const out = await createRemote({
      name: "R2",
      type: "s3",
      config: {
        endpoint: "https://acc.r2.cloudflarestorage.com",
        region: "auto",
        bucket: "b",
        prefix: "",
        accessKeyId: "AKID",
        secretAccessKey: SECRET,
        pathStyle: true,
        fixedPartSize: true,
      },
    });
    expect(out).toEqual({ id: "new-id" });
    const [call] = calls;
    expect(call!.url).toBe("/api/remotes");
    expect(call!.init.method).toBe("POST");
    expect(call!.url).not.toContain(SECRET);
    expect(JSON.parse(call!.init.body as string).config.secretAccessKey).toBe(SECRET);
  });

  it("updateRemote PUTs to the encoded id; a kept secret is sent as null", async () => {
    await updateRemote("a/b?c", {
      name: "dav",
      type: "webdav",
      config: { baseUrl: "https://dav.example.com/", username: "u", password: null },
    });
    await updateRemote("r2", {
      name: "dav",
      type: "webdav",
      config: { baseUrl: "https://dav.example.com/", username: "u", password: SECRET },
    });
    expect(calls[0]!.url).toBe("/api/remotes/a%2Fb%3Fc");
    expect(calls[0]!.init.method).toBe("PUT");
    expect(JSON.parse(calls[0]!.init.body as string).config.password).toBeNull();
    expect(calls[1]!.url).toBe("/api/remotes/r2");
    expect(calls[1]!.url).not.toContain(SECRET);
    expect(JSON.parse(calls[1]!.init.body as string).config.password).toBe(SECRET);
  });

  it("listRemotes passes an OAuth remote's auth state and reconnect reason through", async () => {
    const drive: PublicRemote = {
      id: "g1",
      name: "Drive",
      type: "gdrive",
      config: { clientId: "id", account: "me@example.com", clientSecret: null, refreshToken: null },
      hasSecret: true,
      auth: "reconnect",
      reconnectReason: "revoked",
    };
    respond = () => json(200, [drive]);
    const [got] = await listRemotes();
    expect(got).toEqual(drive);
    expect(isOAuthType(got!.type)).toBe(true);
    expect(isOAuthType("onedrive")).toBe(true);
    expect(isOAuthType("s3")).toBe(false);
    expect(isOAuthType("sftp")).toBe(false);
  });

  it("(pCloud plan Task 8) the connected types are one list: Google Drive, OneDrive, Dropbox, pCloud; nothing else, no other spelling", () => {
    expect(OAUTH_TYPES).toEqual(["gdrive", "onedrive", "dropbox", "pcloud"]);
    for (const t of OAUTH_TYPES) expect(isOAuthType(t), t).toBe(true);
    for (const t of ["Dropbox", "DROPBOX", "dropbox ", "pCloud", "PCLOUD", "pcloud ", "ftpx", "webdav", "", "constructor", "__proto__"]) {
      expect(isOAuthType(t), t).toBe(false);
    }
    expect(() => unknownType("ftpx" as never)).toThrow("unknown remote type: ftpx");
  });

  it("listRemotes passes a pCloud remote's public config through (the region, no encodeNames, no expiry)", async () => {
    const pc: PublicRemote = {
      id: "c1",
      name: "pCloud",
      type: "pcloud",
      config: { clientId: "id", account: "me@example.com", region: "eu", clientSecret: null, accessToken: null },
      hasSecret: true,
      auth: "ok",
      accessExpiresAt: null,
    };
    respond = () => json(200, [pc]);
    const [got] = await listRemotes();
    expect(got).toEqual(pc);
    expect(isOAuthType(got!.type)).toBe(true);
  });

  it("a remote of a type this build does not know: listAllRemotes keeps it (for the Remotes page), listRemotes leaves it out", async () => {
    const known: PublicRemote = { id: "s1", name: "Bucket", type: "s3", config: null, hasSecret: false };
    const foreign: UnknownTypeRemote = { id: "p1", name: "Cloud", type: "ftpx", config: null, hasSecret: false, unknown: true };
    respond = () => json(200, [foreign, known]);
    await expect(listAllRemotes()).resolves.toEqual([foreign, known]);
    await expect(listRemotes()).resolves.toEqual([known]);
    for (const c of calls) {
      expect(c.url).toBe("/api/remotes");
      expect(c.init.method).toBe("GET");
    }
    expect(isUnknownTypeRemote(foreign)).toBe(true);
    expect(isUnknownTypeRemote(known)).toBe(false);
  });

  it("listRemotes passes a Dropbox remote's public config through (team only when set, no encodeNames)", async () => {
    const box: PublicRemote = {
      id: "d1",
      name: "Dropbox",
      type: "dropbox",
      config: { clientId: "key", account: "me@example.com", team: true, clientSecret: null, refreshToken: null },
      hasSecret: true,
      auth: "ok",
      accessExpiresAt: null,
    };
    respond = () => json(200, [box]);
    const [got] = await listRemotes();
    expect(got).toEqual(box);
    expect(isOAuthType(got!.type)).toBe(true);
  });

  it("startOAuth POSTs the client in the body (never the URL) and returns the sign-in URL", async () => {
    respond = () => json(200, { authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth?x=1" });
    const out = await startOAuth({ type: "gdrive", name: "Drive", config: { clientId: "id", clientSecret: SECRET } });
    expect(out).toEqual({ authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth?x=1" });
    await startOAuth({ remoteId: "r1" });
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ["POST", "/api/oauth/start"],
      ["POST", "/api/oauth/start"],
    ]);
    expect(calls[0]!.url).not.toContain(SECRET);
    expect(headersOf(calls[0]!).get("content-type")).toBe("application/json");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ type: "gdrive", name: "Drive", config: { clientId: "id", clientSecret: SECRET } });
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ remoteId: "r1" });
  });

  it("retryOAuth and discardOAuthRetry POST the token in the body only", async () => {
    const token = "T".repeat(43);
    respond = (c) =>
      c.url === "/api/oauth/retry" ? json(200, { authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth?x=2" }) : new Response(null, { status: 204 });
    expect(await retryOAuth(token)).toEqual({ authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth?x=2" });
    expect(await discardOAuthRetry(token)).toBeUndefined();
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ["POST", "/api/oauth/retry"],
      ["POST", "/api/oauth/retry/discard"],
    ]);
    for (const c of calls) {
      expect(c.url).not.toContain(token);
      expect(headersOf(c).get("content-type")).toBe("application/json");
      expect(JSON.parse(c.init.body as string)).toEqual({ retry: token });
    }
  });

  it("retryOAuth surfaces a 404 retry_gone", async () => {
    respond = () => json(404, { error: { code: "retry_gone", message: "this sign-in can no longer be tried again" } });
    const err = await failureOf(retryOAuth("T".repeat(43)));
    expect(err.code).toBe("retry_gone");
  });

  it("startOAuth surfaces a 409 name_taken", async () => {
    respond = () => json(409, { error: { code: "name_taken", message: "a remote with this name already exists" } });
    const err = await failureOf(startOAuth({ type: "onedrive", name: "x", config: { clientId: "id", clientSecret: "s", tenant: "consumers" } }));
    expect(err.code).toBe("name_taken");
    expect(err.message).toBe("A remote with this name already exists");
  });

  it("renameRemote PUTs only the name to the encoded id", async () => {
    await renameRemote("a/b", "New name");
    expect(calls[0]!.url).toBe("/api/remotes/a%2Fb");
    expect(calls[0]!.init.method).toBe("PUT");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ name: "New name" });
  });

  it("updateOAuthRemote PUTs the name and config.encodeNames only", async () => {
    await updateOAuthRemote("a/b", "Drive", true);
    expect(calls[0]!.url).toBe("/api/remotes/a%2Fb");
    expect(calls[0]!.init.method).toBe("PUT");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ name: "Drive", config: { encodeNames: true } });
  });

  it("listRemoteDir passes the cloud drives' unsupported reasons through", async () => {
    const unsupported: UnsupportedEntry[] = [
      { path: "a", isDir: false, reason: "duplicate" },
      { path: "b", isDir: false, reason: "native" },
      { path: "c", isDir: false, reason: "export_too_large" },
      { path: "d.docx", isDir: false, reason: "export_failed" },
    ];
    respond = () => json(200, { entries: [], unsupported });
    await expect(listRemoteDir("g1", "")).resolves.toEqual({ entries: [], unsupported });
  });

  it("testRemote POSTs to /test and returns the result", async () => {
    respond = () => json(200, { ok: false, detail: "the remote rejected the credentials — check them" });
    await expect(testRemote("r1")).resolves.toEqual({ ok: false, detail: "the remote rejected the credentials — check them" });
    expect(calls[0]!.url).toBe("/api/remotes/r1/test");
    expect(calls[0]!.init.method).toBe("POST");
    expect(headersOf(calls[0]!).get("content-type")).toBe("application/json");
  });

  it("deleteRemote surfaces the 409 in_use message", async () => {
    respond = () => json(409, { error: { code: "in_use", message: "remote is used by job Nightly" } });
    const err = await failureOf(deleteRemote("r1"));
    expect(calls[0]!.url).toBe("/api/remotes/r1");
    expect(calls[0]!.init.method).toBe("DELETE");
    expect(err.code).toBe("in_use");
    expect(err.message).toBe("Remote is used by job Nightly");
  });

  it("fetchSftpHostKey posts host and port and returns the fingerprint", async () => {
    const answer = {
      sha256: `SHA256:${"A".repeat(43)}`,
      type: "ssh-ed25519",
      notice: "Compare this fingerprint with the server's real one, obtained another way, before you save it.",
    };
    respond = () => json(200, answer);
    await expect(fetchSftpHostKey("sftp.example.com", 2222)).resolves.toEqual(answer);
    expect(calls[0]!.url).toBe("/api/remotes/sftp-host-key");
    expect(calls[0]!.init.method).toBe("POST");
    expect(headersOf(calls[0]!).get("content-type")).toBe("application/json");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ host: "sftp.example.com", port: 2222 });
  });

  it("fetchSftpHostKey surfaces the 502 remote_error text", async () => {
    respond = () => json(502, { error: { code: "remote_error", message: "the server could not be reached — Workers cannot connect to private, local or Cloudflare-proxied addresses" } });
    const err = await failureOf(fetchSftpHostKey("sftp.example.com", 22));
    expect(err.status).toBe(502);
    expect(err.code).toBe("remote_error");
    expect(err.message).toMatch(/^The server could not be reached/);
  });

  it("createRemote sends an SFTP key login with its passphrase in the body", async () => {
    respond = () => json(201, { id: "s1" });
    await createRemote({
      name: "box",
      type: "sftp",
      config: {
        host: "sftp.example.com",
        port: 22,
        username: "me",
        auth: "key",
        privateKey: SECRET,
        passphrase: "",
        root: "",
        hostKeySha256: `SHA256:${"A".repeat(43)}`,
        wholeFiles: false,
      },
    });
    expect(calls[0]!.url).not.toContain(SECRET);
    expect(JSON.parse(calls[0]!.init.body as string).config).toMatchObject({ privateKey: SECRET, passphrase: "" });
  });

  it("testRemote passes a successful test's note through", async () => {
    respond = () => json(200, { ok: true, note: "this server has no atomic rename" });
    await expect(testRemote("r1")).resolves.toEqual({ ok: true, note: "this server has no atomic rename" });
  });

  it("listRemoteDir POSTs { path, cursor } as JSON to /api/remotes/<id>/list and puts no path in the URL", async () => {
    respond = () => json(200, { entries: [], cursor: "next" });
    await expect(listRemoteDir("r/1", "a b/ü&x", "c1")).resolves.toEqual({ entries: [], cursor: "next" });
    await listRemoteDir("r1", "");
    expect(calls[0]!.url).toBe("/api/remotes/r%2F1/list");
    expect(calls[0]!.init.method).toBe("POST");
    expect(headersOf(calls[0]!).get("content-type")).toBe("application/json");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ path: "a b/ü&x", cursor: "c1" });
    expect(calls[1]!.url).toBe("/api/remotes/r1/list");
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ path: "" });
    for (const call of calls) {
      expect(call.url).not.toContain("?");
      expect(call.url).not.toContain("a%20b");
    }
  });

  it("fetchSftpHostKey sends savedType only when given (\"\" included) and returns an RSA key's bits (plan 2026-12-15)", async () => {
    const answer = { sha256: `SHA256:${"A".repeat(43)}`, type: "ssh-rsa", bits: 3072, notice: "Compare this fingerprint…" };
    respond = () => json(200, answer);
    await expect(fetchSftpHostKey("sftp.example.com", 22, "ssh-rsa")).resolves.toEqual(answer);
    await fetchSftpHostKey("sftp.example.com", 22, "");
    await fetchSftpHostKey("sftp.example.com", 22);
    expect(calls.map((c) => JSON.parse(c.init.body as string))).toEqual([
      { host: "sftp.example.com", port: 22, savedType: "ssh-rsa" },
      { host: "sftp.example.com", port: 22, savedType: "" },
      { host: "sftp.example.com", port: 22 },
    ]);
  });
});

describe("browse (Plan 3D)", () => {
  const PATH = "Backup/Fotos ü/a&b?.jpg";

  it("browseList, browseInspect, browseDownload and browseVersions send the path in a JSON body and never in the URL", async () => {
    respond = () => json(200, {});
    await browseList({ remoteId: "r/1" }, PATH, "c1");
    await browseList({ jobId: "j1" }, "");
    await browseInspect({ jobId: "j1" }, PATH);
    await browseDownload({ remoteId: "r1" }, PATH);
    await browseDownload({ jobId: "j1" }, PATH, { versionAt: 1_762_853_405_000 });
    await browseDownload({ jobId: "j1" }, PATH, { versionAt: 5, asStored: true });
    await browseDownload({ remoteId: "r1" }, PATH, { asStored: false });
    await browseVersions("j1", PATH);
    await browseAllVersions("j1");
    await browseAllVersions("j1", { cursor: "42", reason: "deleted" });
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ["POST", "/api/browse/list"],
      ["POST", "/api/browse/list"],
      ["POST", "/api/browse/inspect"],
      ["POST", "/api/browse/download"],
      ["POST", "/api/browse/download"],
      ["POST", "/api/browse/download"],
      ["POST", "/api/browse/download"],
      ["POST", "/api/browse/versions"],
      ["POST", "/api/browse/versions/all"],
      ["POST", "/api/browse/versions/all"],
    ]);
    const bodies = calls.map((c) => JSON.parse(c.init.body as string) as unknown);
    expect(bodies).toEqual([
      { remoteId: "r/1", path: PATH, cursor: "c1" },
      { jobId: "j1", path: "" },
      { jobId: "j1", path: PATH },
      { remoteId: "r1", path: PATH },
      { jobId: "j1", path: PATH, versionAt: 1_762_853_405_000 },
      { jobId: "j1", path: PATH, versionAt: 5, asStored: true },
      { remoteId: "r1", path: PATH },
      { jobId: "j1", path: PATH },
      { jobId: "j1" },
      { jobId: "j1", cursor: "42", reason: "deleted" },
    ]);
    for (const call of calls) {
      expect(headersOf(call).get("content-type")).toBe("application/json");
      expect(call.url).not.toContain("?");
      expect(call.url).not.toContain("Fotos");
      expect(call.url).not.toContain("Backup");
    }
  });

  it("only the scope's one id travels, whatever else the caller's object holds", async () => {
    respond = () => json(200, {});
    const scope = { jobId: "j1", secret: SECRET } as unknown as { jobId: string };
    await browseInspect(scope, "x");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ jobId: "j1", path: "x" });
  });

  it("downloadUrl puts only the ticket in the URL, encoded", () => {
    expect(downloadUrl("abc_-123")).toBe("/api/browse/download/abc_-123");
    expect(downloadUrl("a/b?c")).toBe("/api/browse/download/a%2Fb%3Fc");
  });

  it("a refused download keeps the server's code (the page decides by code, never by message)", async () => {
    respond = () => json(413, { error: { code: "too_large", message: "larger than 1 GiB: restore it with a restore job" } });
    const err = await failureOf(browseDownload({ jobId: "j1" }, "a", { versionAt: 1 }));
    expect(err.status).toBe(413);
    expect(err.code).toBe("too_large");
    respond = () => json(409, { error: { code: "remote_auth_failed", message: "reconnect" } });
    expect((await failureOf(browseList({ remoteId: "r1" }, ""))).code).toBe("remote_auth_failed");
  });

  it("passes the inspection and versions answers through", async () => {
    respond = () => json(200, { isDir: true, size: 0, mtime: null, encrypted: false, validator: null, exported: false, downloadable: false, reason: "is_folder" });
    await expect(browseInspect({ remoteId: "r1" }, "prefix")).resolves.toMatchObject({ isDir: true, reason: "is_folder" });
    respond = () => json(200, { name: "a.txt", versions: [{ at: 1, stamp: "s", size: 2, reason: null, state: "unchecked" }], incomplete: true });
    await expect(browseVersions("j1", "a.txt")).resolves.toMatchObject({ incomplete: true, versions: [{ state: "unchecked" }] });
  });
});

describe("Settings → Notifications (email notifications v1)", () => {
  it("reads, saves the two addresses as JSON and posts the test; a refused test is its code, a 429 the server's text", async () => {
    const view = { binding: true, to: "you@example.com", from: "storagerelay@example.com", on: true, lastError: null, lastSentAt: null, failed: 0 };
    respond = (c) => (c.url.endsWith("/test") ? json(200, { ok: false, code: "E_RECIPIENT_NOT_ALLOWED" }) : json(200, view));
    await expect(getNotifications()).resolves.toEqual(view);
    await expect(saveNotifications("you@example.com", "storagerelay@example.com")).resolves.toEqual(view);
    await expect(sendTestEmail()).resolves.toEqual({ ok: false, code: "E_RECIPIENT_NOT_ALLOWED" });
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ["GET", "/api/settings/notifications"],
      ["PUT", "/api/settings/notifications"],
      ["POST", "/api/settings/notifications/test"],
    ]);
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ to: "you@example.com", from: "storagerelay@example.com" });
    for (const call of calls.slice(1)) expect(headersOf(call).get("content-type")).toBe("application/json");

    respond = () => json(429, { error: { code: "too_soon", message: "wait 20 seconds between two test emails" } });
    const soon = await failureOf(sendTestEmail());
    expect(soon.status).toBe(429);
    expect(soon.code).toBe("too_soon");
    expect(soon.message).toBe("Wait 20 seconds between two test emails");
  });
});

describe("settings export and import (Plan 3D)", () => {
  const file = {
    format: "storagerelay-settings",
    version: 1,
    exportedAt: "2026-11-13T10:00:00.000Z",
    appVersion: "0.1.0",
    keyFingerprint: "0123456789abcdef",
    remotes: [{ name: "archive", type: "s3", config: { bucket: "b" } }],
    jobs: [],
  };
  const planHash = "ab".repeat(32);

  it("applyImport posts the file and the plan's planHash as JSON; planImport posts the file", async () => {
    const plan = { keyMatches: true, remotes: [], jobs: [], create: 0, planHash };
    respond = (c) => (c.url.endsWith("/plan") ? json(200, plan) : json(200, { created: [{ index: 0, id: "j1", name: "a" }], skipped: [] }));
    await expect(planImport(file)).resolves.toEqual(plan);
    await expect(applyImport(file, planHash)).resolves.toEqual({ created: [{ index: 0, id: "j1", name: "a" }], skipped: [] });
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ["POST", "/api/settings/import/plan"],
      ["POST", "/api/settings/import/apply"],
    ]);
    for (const call of calls) expect(headersOf(call).get("content-type")).toBe("application/json");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ file });
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ file, planHash });
    for (const call of calls) expect(call.url).not.toContain("?");
  });

  it("applyImport surfaces a 409 import_changed with the server's text", async () => {
    respond = () => json(409, { error: { code: "import_changed", message: "the settings here changed since the plan was made — review the plan again" } });
    const changed = await failureOf(applyImport(file, planHash));
    expect(changed.status).toBe(409);
    expect(changed.code).toBe("import_changed");
    expect(changed.message).toBe("The settings here changed since the plan was made — review the plan again");
  });

  it("exportSettings GETs the same-origin export with redirect: manual and returns the body and a plain file name", async () => {
    respond = () =>
      new Response(JSON.stringify(file), {
        status: 200,
        headers: { "content-type": "application/json", "content-disposition": 'attachment; filename="storagerelay-settings-20261113.json"' },
      });
    const { blob, fileName } = await exportSettings();
    expect(fileName).toBe("storagerelay-settings-20261113.json");
    expect(JSON.parse(await blob.text())).toEqual(file);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(exportSettingsUrl);
    expect(exportSettingsUrl).toBe("/api/settings/export");
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.init.redirect).toBe("manual");
    expect(calls[0]!.init.credentials).toBe("same-origin");
    expect(calls[0]!.init.body).toBeUndefined();
  });

  it("exportSettings returns the file's warnings (string entries only) for the page to show; none when it has none or does not parse", async () => {
    const warned = { ...file, warnings: ["remote Cloud: left out, because this app does not know its type (ftpx)", 7, null] };
    const answer = (body: string) => () =>
      new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    respond = answer(JSON.stringify(warned));
    expect((await exportSettings()).warnings).toEqual(["remote Cloud: left out, because this app does not know its type (ftpx)"]);
    respond = answer(JSON.stringify(file));
    expect((await exportSettings()).warnings).toEqual([]);
    respond = answer("{not json");
    const broken = await exportSettings();
    expect(broken.warnings).toEqual([]);
    expect(await broken.blob.text()).toBe("{not json");
  });

  it("exportSettings shows a refused export, an expired Access session and a lost connection instead of failing silently", async () => {
    respond = () =>
      json(409, { error: { code: "settings_too_large", message: "the settings are too large for one file: 1200 jobs (at most 1000)" } });
    const tooLarge = await failureOf(exportSettings());
    expect(tooLarge.status).toBe(409);
    expect(tooLarge.code).toBe("settings_too_large");
    expect(tooLarge.message).toBe("The settings are too large for one file: 1200 jobs (at most 1000)");

    respond = () => ({ type: "opaqueredirect", status: 0, ok: false, headers: new Headers() }) as unknown as Response;
    const redirected = await failureOf(exportSettings());
    expect(redirected.code).toBe("access_denied");
    expect(redirected.message).toBe("Your Cloudflare Access session expired — reload to sign in again");

    respond = () => json(401, {});
    expect((await failureOf(exportSettings())).message).toBe("Your Cloudflare Access session expired — reload the page");

    respond = () => new Response("oops", { status: 500, headers: { "content-type": "text/plain" } });
    expect((await failureOf(exportSettings())).code).toBe("http_error");

    respond = () => {
      throw new TypeError("Failed to fetch");
    };
    expect((await failureOf(exportSettings())).code).toBe("network");
  });

  it("exportSettings saves only a 200 JSON answer: another 2xx or a non-JSON body is refused with a fixed message", async () => {
    const answer = (status: number, contentType: string | null, body = JSON.stringify(file)) => () =>
      new Response(body, { status, headers: contentType === null ? {} : { "content-type": contentType } });

    respond = answer(200, "Application/JSON; charset=utf-8");
    await expect(exportSettings()).resolves.toMatchObject({ fileName: SETTINGS_FILE_FALLBACK_NAME });

    for (const [status, type] of [
      [200, "text/html; charset=utf-8"],
      [200, null],
      [200, "application/jsonx"],
      [203, "application/json"],
      [206, "application/json"],
    ] as const) {
      respond = answer(status, type, status === 200 && type !== null && type.startsWith("text/html") ? "<html>login</html>" : JSON.stringify(file));
      const refused = await failureOf(exportSettings());
      expect(refused.code, `${status} ${type}`).toBe("bad_response");
      expect(refused.message).toBe(EXPORT_UNEXPECTED_MESSAGE);
    }
  });

  it("isJsonContentType: application/json with or without parameters, in any case; nothing else", () => {
    expect(isJsonContentType("application/json")).toBe(true);
    expect(isJsonContentType("application/json; charset=utf-8")).toBe(true);
    expect(isJsonContentType(" APPLICATION/JSON ;charset=UTF-8")).toBe(true);
    for (const t of [null, "", "text/json", "application/json-seq", "application/problem+json", "text/html"]) expect(isJsonContentType(t), String(t)).toBe(false);
  });

  it("exportFileName takes only a plain name from Content-Disposition, else a fixed one", () => {
    expect(exportFileName('attachment; filename="storagerelay-settings-20261113.json"')).toBe("storagerelay-settings-20261113.json");
    expect(exportFileName("attachment; filename=settings.json")).toBe("settings.json");
    for (const header of [
      null,
      "",
      "attachment",
      'attachment; filename="../evil.json"',
      'attachment; filename="a b.json"',
      'attachment; filename="x.json',
      "attachment; filename*=UTF-8''s%C3%A9.json",
      'attachment; filename=".."',
      'attachment; filename="<b>x</b>.json"',
    ]) {
      expect(exportFileName(header), String(header)).toBe(SETTINGS_FILE_FALLBACK_NAME);
    }
  });

  it("httpFailure maps a status and an error envelope to the message shown", () => {
    const env = httpFailure(409, { error: { code: "export_changed", message: "the settings changed during the export — try again" } });
    expect([env.status, env.code, env.message]).toEqual([409, "export_changed", "The settings changed during the export — try again"]);
    expect(httpFailure(401, { error: { code: "x", message: "y" } }).message).toBe("Your Cloudflare Access session expired — reload the page");
    expect(httpFailure(503, undefined).code).toBe("unavailable");
    expect(httpFailure(500, { error: "not an envelope" }).code).toBe("http_error");
  });

  it("getSettings passes the ECS1 format version through", async () => {
    respond = () => json(200, { fingerprint: "ab", accessConfigured: true, version: "0.1.0", formatVersion: 1, chunkSize: 1048576, identity: null });
    await expect(getSettings()).resolves.toMatchObject({ version: "0.1.0", formatVersion: 1, chunkSize: 1048576 });
  });
});

describe("job, run and schedule helpers", () => {
  it("use the right method and encoded URL, with writes as JSON bodies", async () => {
    respond = (c) => (c.init.method === "DELETE" ? new Response(null, { status: 204 }) : json(200, {}));
    await listJobs();
    await getJob("j/1");
    await createJob({
      name: "n",
      srcRemoteId: "a",
      srcPath: "",
      dstRemoteId: "b",
      dstPath: "x",
      transform: "encrypt",
      kind: "backup",
      encryptNames: true,
      includeGlob: null,
      excludeGlob: null,
      concurrency: 2,
      partSizeMib: 256,
      strict: false,
      schedule: { cron: "0 2 * * *", tz: "Asia/Jakarta" },
      enabled: true,
      mirror: false,
      keepVersions: 0,
      keepVersionDays: null,
      notifyOnSuccess: false,
    });
    await updateJob("j/1", { schedule: null, enabled: false });
    await deleteJob("j/1");
    await startRun("j/1");
    await getRun("r?1");
    await listRuns();
    await listRuns({ jobId: "j/1", limit: 1 });
    await listRunItems("r?1", { status: "failed" });
    await listRunItems("r1", { status: "failed", cursor: "abc_-" });
    await cancelRun("r?1");
    await previewSchedule({ cron: "0 2 * * *", tz: "Asia/Jakarta" });
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ["GET", "/api/jobs"],
      ["GET", "/api/jobs/j%2F1"],
      ["POST", "/api/jobs"],
      ["PUT", "/api/jobs/j%2F1"],
      ["DELETE", "/api/jobs/j%2F1"],
      ["POST", "/api/jobs/j%2F1/run"],
      ["GET", "/api/runs/r%3F1"],
      ["GET", "/api/runs"],
      ["GET", "/api/runs?jobId=j%2F1&limit=1"],
      ["GET", "/api/runs/r%3F1/items?status=failed"],
      ["GET", "/api/runs/r1/items?status=failed&cursor=abc_-"],
      ["POST", "/api/runs/r%3F1/cancel"],
      ["POST", "/api/schedule/preview"],
    ]);
    expect(JSON.parse(calls[3]!.init.body as string)).toEqual({ schedule: null, enabled: false });
    expect(JSON.parse(calls[12]!.init.body as string)).toEqual({ cron: "0 2 * * *", tz: "Asia/Jakarta" });
    for (const c of calls.filter((c) => c.init.method !== "GET")) {
      expect(headersOf(c).get("content-type")).toBe("application/json");
    }
  });

  it("startRun sends { allowLargeDeletion: true, approvedCount } only when asked; updateJob passes ifUpdatedAt through", async () => {
    respond = () => json(200, {});
    await startRun("j1");
    await startRun("j1", { allowLargeDeletion: true, approvedCount: 7 });
    await updateJob("j1", { mirror: true, keepVersions: 3, keepVersionDays: null, ifUpdatedAt: 1_700_000_000_123 });
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ["POST", "/api/jobs/j1/run"],
      ["POST", "/api/jobs/j1/run"],
      ["PUT", "/api/jobs/j1"],
    ]);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({});
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ allowLargeDeletion: true, approvedCount: 7 });
    expect(JSON.parse(calls[2]!.init.body as string)).toEqual({
      mirror: true,
      keepVersions: 3,
      keepVersionDays: null,
      ifUpdatedAt: 1_700_000_000_123,
    });
  });

  it("a stale edit surfaces the server's 409 job_changed", async () => {
    respond = () => json(409, { error: { code: "job_changed", message: "the job was changed elsewhere — reload it" } });
    const err = await failureOf(updateJob("j1", { name: "x", ifUpdatedAt: 1 }));
    expect(err.status).toBe(409);
    expect(err.code).toBe("job_changed");
  });

  it("listRunItems sends status and action as query parameters and no path", async () => {
    respond = () => json(200, { items: [{ path: "a/b.txt", action: "verify", status: "skipped", versionAt: 5 }], cursor: "42" });
    const page = await listRunItems("r/1", { status: "skipped", action: "delete" });
    await listRunItems("r1", { status: "done", action: "delete", cursor: "42" });
    await listRunItems("r1", { action: "verify" });
    await listRunItems("r1", { action: "delete", limit: 1 });
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ["GET", "/api/runs/r%2F1/items?status=skipped&action=delete"],
      ["GET", "/api/runs/r1/items?status=done&action=delete&cursor=42"],
      ["GET", "/api/runs/r1/items?action=verify"],
      ["GET", "/api/runs/r1/items?action=delete&limit=1"],
    ]);
    for (const c of calls) {
      expect(c.init.body).toBeUndefined();
      expect(c.url).not.toContain("a/b.txt");
    }
    // A finding's version time passes through.
    expect(page.items[0]?.versionAt).toBe(5);
    expect(page.cursor).toBe("42");
  });

  it("startVerify posts mode and versions", async () => {
    respond = () => json(202, { runId: "v1" });
    expect(await startVerify("j/1", { mode: "full", versions: false })).toEqual({ runId: "v1" });
    await startVerify("j1", { mode: "quick", versions: true });
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ["POST", "/api/jobs/j%2F1/verify"],
      ["POST", "/api/jobs/j1/verify"],
    ]);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ mode: "full", versions: false });
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ mode: "quick", versions: true });
    expect(headersOf(calls[0]!).get("content-type")).toBe("application/json");
  });

  it("startVerify surfaces 409 run_active and nothing_to_verify with their codes", async () => {
    respond = () => json(409, { error: { code: "nothing_to_verify", message: "nothing to verify: the job has not stored any file yet" } });
    const err = await failureOf(startVerify("j1", { mode: "quick", versions: true }));
    expect(err.code).toBe("nothing_to_verify");
    expect(err.message).toBe("Nothing to verify: the job has not stored any file yet");
  });

  it("listRuns sends the kind filter only when given", async () => {
    respond = () => json(200, []);
    await listRuns({ kind: "transfer", limit: 200 });
    await listRuns({ jobId: "j1", kind: "verify", limit: 1 });
    await listRuns({ jobId: "j1", limit: 1 });
    expect(calls.map((c) => c.url)).toEqual([
      "/api/runs?limit=200&kind=transfer",
      "/api/runs?jobId=j1&limit=1&kind=verify",
      "/api/runs?jobId=j1&limit=1",
    ]);
  });

  it("a second Run now surfaces the server's 409 run_active", async () => {
    respond = () => json(409, { error: { code: "run_active", message: "job already has an active run" } });
    const err = await failureOf(startRun("j1"));
    expect(err.status).toBe(409);
    expect(err.code).toBe("run_active");
    expect(err.message).toBe("Job already has an active run");
  });
});
