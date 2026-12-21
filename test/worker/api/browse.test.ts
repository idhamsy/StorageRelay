// Plan 3D Task 2: /api/browse end to end, through the Worker's real fetch handler (Access JWT,
// CSRF guard), D1 and the routed fakes: S3 (bucket "t3d2-browse"), Google Drive and Microsoft
// Graph (each under a top folder of this file), and the test SFTP server (a root folder and a
// tagged listener of this file). Every provider a route builds is closed before it answers.
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CHUNK_SIZE,
  HEADER_LENGTH,
  TAG_LENGTH,
  deriveSubkeys,
  encryptFile,
  encryptName,
  encryptPath,
  importMasterKey,
  prepareFile,
  type Subkeys,
} from "@storagerelay/crypto";
import { OAUTH_RECONNECT } from "../../../src/api/remotes.js";
import { getJob, type Job } from "../../../src/db/jobs.js";
import { loadRemote, providerFor } from "../../../src/db/remotes.js";
import { insertVersionStmt, type VersionReason } from "../../../src/db/versions.js";
import { contentDisposition, versionedName } from "../../../src/engine/browse.js";
import { versionPathFor, versionStamp } from "../../../src/engine/versions.js";
import { closeProviders } from "../../../src/providers/scope.js";
import { Fatal } from "../../../src/providers/types.js";
import { getAppKeys } from "../../../src/secrets.js";
import { accessToken, authedRequest } from "../access-token.js";
import { workerFetch } from "../second-user.js";
import { sftpTestListener } from "../sftp-dial.js";
import { APP, api, createRemote as createUnusedRemote, jobBody, type ApiError } from "./jobs-helpers.js";
import { DRIVE, GRAPH, connect, oauthFake, resetClients } from "./oauth-flow.js";

const S3 = "https://s3.fake.test";
const BUCKET = "t3d2-browse";
const RUN = crypto.randomUUID().slice(0, 8);
const TOP = `t3d2-${RUN}`;

interface DisplaySegment {
  stored: string;
  name: string;
  decrypted: boolean;
}
interface BrowseEntry {
  name: string;
  storedName: string;
  path: string;
  isDir: boolean;
  size: number;
  mtime: number | null;
  nameDecrypted: boolean;
  reserved: boolean;
  exported: boolean;
}
interface Listing {
  root: string;
  segments: DisplaySegment[];
  entries: BrowseEntry[];
  cursor?: string;
  unsupported?: { path: string; isDir: boolean; reason: string }[];
}
interface Inspected {
  isDir: boolean;
  size: number;
  mtime: number | null;
  encrypted: boolean;
  plaintextSize?: number;
  chunkSize?: number;
  problem?: string;
  validator: string | null;
  exported: boolean;
  downloadable: boolean;
  reason?: string;
}

const jsonPost = (body: unknown): RequestInit => ({
  method: "POST",
  body: JSON.stringify(body),
  headers: { "content-type": "application/json" },
});

async function control(origin: string, name: string, body: unknown): Promise<void> {
  const res = await fetch(`${origin}/__${name}`, jsonPost(body));
  const detail = await res.text();
  expect(res.status, detail).toBe(204);
}

/** Drive's /__mutate answers 200 { id }. */
async function driveMutate(body: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${DRIVE}/__mutate`, jsonPost(body));
  const text = await res.text();
  expect(res.status, text).toBe(200);
  return (JSON.parse(text) as { id: string }).id;
}

function b64(bytes: Uint8Array | string): string {
  const b = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

const putS3 = (key: string, bytes: Uint8Array | string) => control(S3, "mutate", { path: `/${BUCKET}/${key}`, bytes: b64(bytes) });

async function ecs1(plain: Uint8Array, keys?: Subkeys): Promise<Uint8Array> {
  const plan = await prepareFile(keys ?? (await getAppKeys(env)).subkeys, { plaintextSize: plain.length });
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(plain.slice());
      c.close();
    },
  });
  return new Uint8Array(await new Response(body.pipeThrough(encryptFile(plan))).arrayBuffer());
}

let seq = 0;
const uniqueName = (label: string) => `t3d2 ${label} ${Date.now()}-${++seq}`;

async function s3Remote(bucket = BUCKET, extra: Record<string, unknown> = {}): Promise<string> {
  const res = await api<{ id: string }>("POST", "/api/remotes", {
    name: uniqueName("s3"),
    type: "s3",
    config: {
      endpoint: S3,
      region: "us-east-1",
      bucket,
      accessKeyId: "t3d2-AKID",
      secretAccessKey: "t3d2-secret-do-not-leak",
      pathStyle: true,
      ...extra,
    },
  });
  expect(res.status, res.text).toBe(201);
  return res.json.id;
}

async function createJob(dstRemoteId: string, dstPath: string): Promise<string> {
  const src = await createUnusedRemote();
  const res = await api<{ id: string }>("POST", "/api/jobs", jobBody(src, dstRemoteId, { dstPath, transform: "plain", kind: "migrate" }));
  expect(res.status, res.text).toBe(201);
  return res.json.id;
}

const list = (body: unknown, query = "") => api<Listing & ApiError>("POST", `/api/browse/list${query}`, body);
const inspect = (body: unknown, query = "") => api<Inspected & ApiError>("POST", `/api/browse/inspect${query}`, body);

let s3Id = "";
let encPhotos = "";
let encReport = "";
const REPORT = new TextEncoder().encode("the quarterly report, in full");

beforeAll(async () => {
  await control(S3, "reset", { pathPrefix: `/${BUCKET}/` });
  const { subkeys } = await getAppKeys(env);
  encPhotos = await encryptName(subkeys, "Photos");
  encReport = await encryptName(subkeys, "Report.pdf");
  await putS3(`${encPhotos}/x.txt`, "x");
  await putS3(encReport, await ecs1(REPORT));
  await putS3("plain.txt", "plain");
  await putS3("backup/a.txt", "a");
  await putS3("backup/.ecs-versions/a.txt/20261111T093000123Z", "old a");
  await putS3("backup/.ECS-Versions/x", "folded");
  await putS3("backup/sub/.ecs-versions/y", "deeper");
  await putS3("backup/sub/b.txt", "b");
  s3Id = await s3Remote();
});

afterAll(async () => {
  await resetClients();
  await control(GRAPH, "reset", { pathPrefix: `/${TOP}/` });
  await control(DRIVE, "reset", { pathPrefix: `/${TOP}/` });
});

describe("POST /api/browse/list", () => {
  it("POST /api/browse/list with a remoteId lists the root with decrypted names and a segments breadcrumb", async () => {
    const root = await list({ remoteId: s3Id, path: "" });
    expect(root.status, root.text).toBe(200);
    expect(root.json.root).toBe("");
    expect(root.json.segments).toEqual([]);
    expect(root.json.cursor).toBeUndefined();
    expect(root.json.entries.map((e) => [e.name, e.storedName, e.isDir, e.nameDecrypted])).toEqual([
      ["backup", "backup", true, false],
      ["Photos", encPhotos, true, true],
      ["plain.txt", "plain.txt", false, false],
      ["Report.pdf", encReport, false, true],
    ]);
    expect(root.json.entries.find((e) => e.name === "plain.txt")).toEqual({
      name: "plain.txt",
      storedName: "plain.txt",
      path: "plain.txt",
      isDir: false,
      size: 5,
      mtime: expect.any(Number),
      nameDecrypted: false,
      reserved: false,
      exported: false,
    });

    const photos = await list({ remoteId: s3Id, path: encPhotos });
    expect(photos.status, photos.text).toBe(200);
    expect(photos.json.segments).toEqual([{ stored: encPhotos, name: "Photos", decrypted: true }]);
    expect(photos.json.entries.map((e) => [e.name, e.path])).toEqual([["x.txt", `${encPhotos}/x.txt`]]);

    const report = await inspect({ remoteId: s3Id, path: encReport });
    expect(report.status, report.text).toBe(200);
    expect(report.json).toMatchObject({ encrypted: true, plaintextSize: REPORT.length, downloadable: true, exported: false });
    expect(report.json.reason).toBeUndefined();
    const small = await inspect({ remoteId: s3Id, path: "backup/a.txt" });
    expect(small.json).toMatchObject({ encrypted: false, size: 1, downloadable: true });
  });

  it("with a jobId it lists the job's destination folder and hides .ecs-versions and .ECS-Versions at its root only", async () => {
    const jobId = await createJob(s3Id, "backup");
    const root = await list({ jobId, path: "backup" });
    expect(root.status, root.text).toBe(200);
    expect(root.json.root).toBe("backup");
    expect(root.json.segments).toEqual([{ stored: "backup", name: "backup", decrypted: false }]);
    expect(root.json.entries.map((e) => e.name)).toEqual(["sub", "a.txt"]);

    const sub = await list({ jobId, path: "backup/sub" });
    expect(sub.status, sub.text).toBe(200);
    expect(sub.json.entries.map((e) => [e.name, e.reserved])).toEqual([
      [".ecs-versions", true],
      ["b.txt", false],
    ]);
    // A remote listing of the same folder shows everything, marked.
    const plain = await list({ remoteId: s3Id, path: "backup" });
    expect(plain.json.entries.filter((e) => e.reserved).map((e) => e.name).sort()).toEqual([".ECS-Versions", ".ecs-versions"]);

    const inspected = await inspect({ jobId, path: "backup/a.txt" });
    expect(inspected.status, inspected.text).toBe(200);
    expect(inspected.json).toMatchObject({ size: 1, downloadable: true });
    const missingJob = await list({ jobId: crypto.randomUUID(), path: "backup" });
    expect(missingJob.status).toBe(404);
    expect(missingJob.json.error.code).toBe("not_found");
  });

  it("with a jobId, a path outside the job's folder → 400 invalid_path", async () => {
    const jobId = await createJob(s3Id, "backup");
    for (const path of ["", "backupx", "other/backup", "plain.txt"]) {
      for (const call of [list, inspect]) {
        const res = await call({ jobId, path });
        expect(res.status, path).toBe(400);
        expect(res.json.error.code).toBe("invalid_path");
      }
    }
  });

  it("remoteId and jobId together, or neither → 400 invalid_request", async () => {
    const jobId = await createJob(s3Id, "backup");
    for (const body of [
      { remoteId: s3Id, jobId, path: "backup" },
      { path: "backup" },
      { remoteId: s3Id, path: 5 },
      { remoteId: s3Id, path: "", extra: "x" },
      { remoteId: s3Id, path: "", cursor: 1 },
      [s3Id],
    ]) {
      const res = await list(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.json.error.code).toBe("invalid_request");
    }
    const both = await inspect({ remoteId: s3Id, jobId, path: "backup/a.txt" });
    expect(both.status).toBe(400);
    expect(both.json.error.code).toBe("invalid_request");
    const cursorOnInspect = await inspect({ remoteId: s3Id, path: "plain.txt", cursor: "x" });
    expect(cursorOnInspect.json.error.code).toBe("invalid_request");
  });

  it("a path with .. , an empty segment or a control character → 400 invalid_path", async () => {
    for (const path of ["..", "a/../b", "a//b", "./a", "a\u0001b", "a\u0000b"]) {
      for (const call of [list, inspect]) {
        const res = await call({ remoteId: s3Id, path });
        expect(res.status, JSON.stringify(path)).toBe(400);
        expect(res.json.error.code).toBe("invalid_path");
      }
    }
    const root = await inspect({ remoteId: s3Id, path: "/" });
    expect(root.status).toBe(400);
    expect(root.json.error.code).toBe("invalid_path");
    const badCursor = await list({ remoteId: s3Id, path: "", cursor: "%%%" });
    expect(badCursor.status).toBe(400);
    expect(badCursor.json.error.code).toBe("invalid_cursor");
  });

  it("no browse route accepts a path in the query string: ?path=… is ignored and the body is required", async () => {
    const ignored = await list({ remoteId: s3Id, path: "" }, `?path=${encodeURIComponent(encPhotos)}`);
    expect(ignored.status, ignored.text).toBe(200);
    expect(ignored.json.segments).toEqual([]);
    expect(ignored.json.entries.some((e) => e.name === "plain.txt")).toBe(true);
    for (const call of [list, inspect]) {
      const res = await call({ remoteId: s3Id }, "?path=plain.txt");
      expect(res.status).toBe(400);
      expect(res.json.error.code).toBe("invalid_request");
    }
  });

  it("a GET to /api/browse/list is 404; a POST without JSON content type is refused by the CSRF guard", async () => {
    for (const path of ["/api/browse/list", "/api/browse/inspect", "/api/browse/list?path=plain.txt"]) {
      const res = await api<ApiError>("GET", path);
      expect(res.status, path).toBe(404);
      expect(res.json.error.code).toBe("not_found");
    }
    const req = await authedRequest(`${APP}/api/browse/list`, {
      method: "POST",
      headers: { origin: APP, "content-type": "text/plain" },
      body: JSON.stringify({ remoteId: s3Id, path: "" }),
    });
    const res = await exports.default.fetch(req);
    const body = (await res.json()) as ApiError;
    expect(res.status).toBe(403);
    expect(body.error.code).toBe("csrf");
  });

  it("an unreadable remote → 409 remote_credentials_unreadable; refused credentials → 409 remote_auth_failed; a 503 from the remote on inspect → 502 remote_error with no provider text", async () => {
    const broken = await s3Remote();
    const donor = await s3Remote();
    await env.DB.prepare("UPDATE remotes SET config_sealed = (SELECT config_sealed FROM remotes WHERE id = ?) WHERE id = ?")
      .bind(donor, broken)
      .run();
    for (const call of [list, inspect]) {
      const res = await call({ remoteId: broken, path: "plain.txt" });
      expect(res.status, res.text).toBe(409);
      expect(res.json.error.code).toBe("remote_credentials_unreadable");
    }

    await control(S3, "fault", { method: "GET", pathPrefix: `/${BUCKET}/`, status: 403, count: 1 });
    const refused = await list({ remoteId: s3Id, path: "" });
    expect(refused.status, refused.text).toBe(409);
    expect(refused.json.error.code).toBe("remote_auth_failed");

    // A key only this test touches: every attempt of its stat answers 503, whatever the adapter's
    // retry count, and the scoped reset drops the object and any fault left armed.
    await putS3("outage/o.txt", "o");
    try {
      await control(S3, "fault", { method: "HEAD", pathPrefix: `/${BUCKET}/outage/`, status: 503, count: 20 });
      const outage = await inspect({ remoteId: s3Id, path: "outage/o.txt" });
      expect(outage.status, outage.text).toBe(502);
      expect(outage.json.error).toEqual({ code: "remote_error", message: "the remote could not answer (HTTP 503)" });
      for (const leak of ["fake.test", "HeadObject", "o.txt", "outage", "t3d2-secret"]) expect(outage.text).not.toContain(leak);
    } finally {
      await control(S3, "reset", { pathPrefix: `/${BUCKET}/outage/` });
    }

    const missing = await inspect({ remoteId: s3Id, path: "nothing-here.txt" });
    expect(missing.status).toBe(404);
    expect(missing.json.error.code).toBe("not_found");
    const unknown = await list({ remoteId: crypto.randomUUID(), path: "" });
    expect(unknown.status).toBe(404);
  });

  it("nothing is logged: console.error and console.warn spies saw no call containing a listed name", async () => {
    const spies = [
      vi.spyOn(console, "error"),
      vi.spyOn(console, "warn"),
      vi.spyOn(console, "log"),
      vi.spyOn(console, "info"),
      vi.spyOn(console, "debug"),
    ];
    for (const s of spies) s.mockImplementation(() => {});
    try {
      await list({ remoteId: s3Id, path: "" });
      await list({ remoteId: s3Id, path: encPhotos });
      await inspect({ remoteId: s3Id, path: encReport });
      await inspect({ remoteId: s3Id, path: "plain.txt" });
      await inspect({ remoteId: s3Id, path: "nothing-here.txt" });
      await list({ remoteId: s3Id, path: "a//b" });
      const seen = spies.flatMap((s) => s.mock.calls.map((args) => args.map(String).join(" ")));
      for (const name of ["Photos", "Report.pdf", "plain.txt", "x.txt", "nothing-here", encPhotos, encReport]) {
        for (const line of seen) expect(line).not.toContain(name);
      }
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });
});

describe("names with “Encode special names” on (name encoding)", () => {
  // A bucket of its own: a key that starts with / adds an empty name at the bucket's root.
  const ENC_BUCKET = "t12-browse-enc";
  let encS3 = "";

  beforeAll(async () => {
    await control(S3, "reset", { pathPrefix: `/${ENC_BUCKET}/` });
    await control(S3, "mutate", { path: `/${ENC_BUCKET}//backups/db.tar`, bytes: b64("db") });
    encS3 = await s3Remote(ENC_BUCKET, { encodeNames: true });
  });

  it("browsing an S3 remote with the option on shows ‛ for the empty name and the path stays usable", async () => {
    const root = await list({ remoteId: encS3, path: "" });
    expect(root.status, root.text).toBe(200);
    expect(root.json.entries.find((e) => e.path === "‛")).toMatchObject({ name: "‛", storedName: "‛", isDir: true, nameDecrypted: false });

    const lead = await list({ remoteId: encS3, path: "‛" });
    expect(lead.status, lead.text).toBe(200);
    expect(lead.json.segments).toEqual([{ stored: "‛", name: "‛", decrypted: false }]);
    expect(lead.json.entries.map((e) => [e.name, e.path, e.isDir])).toEqual([["backups", "‛/backups", true]]);

    const file = await inspect({ remoteId: encS3, path: "‛/backups/db.tar" });
    expect(file.status, file.text).toBe(200);
    expect(file.json).toMatchObject({ isDir: false, size: 2, encrypted: false });

    // The folder picker lists the same standard paths.
    const picked = await api<{ entries: { name: string; path: string; isDir: boolean }[] } & ApiError>("POST", `/api/remotes/${encS3}/list`, { path: "‛" });
    expect(picked.status, picked.text).toBe(200);
    expect(picked.json.entries).toMatchObject([{ name: "backups", path: "‛/backups", isDir: true }]);
  });

  it("a job's backup shows the source's original names", async () => {
    // A Google Drive source with the option on: its name 2023/24 is the standard name 2023／24,
    // which an encrypting job stores encrypted. The backup is seeded directly (no run needed).
    const drive = await connect("gdrive", "t12-src");
    const on = await api("PUT", `/api/remotes/${drive.id}`, { name: drive.name, config: { encodeNames: true } });
    expect(on.status, on.text).toBe(200);
    const { subkeys } = await getAppKeys(env);
    const encFolder = await encryptName(subkeys, "2023／24");
    const encFile = await encryptName(subkeys, "report.txt");
    await control(S3, "mutate", { path: `/${ENC_BUCKET}/vault/${encFolder}/${encFile}`, bytes: b64(await ecs1(REPORT)) });
    const created = await api<{ id: string }>(
      "POST",
      "/api/jobs",
      jobBody(drive.id, encS3, { dstPath: "vault", transform: "encrypt", encryptNames: true, kind: "backup" }),
    );
    expect(created.status, created.text).toBe(201);
    const jobId = created.json.id;

    const root = await list({ jobId, path: "vault" });
    expect(root.status, root.text).toBe(200);
    expect(root.json.entries).toEqual([
      expect.objectContaining({ name: "2023/24", storedName: encFolder, path: `vault/${encFolder}`, isDir: true, nameDecrypted: true }),
    ]);

    const inside = await list({ jobId, path: `vault/${encFolder}` });
    expect(inside.status, inside.text).toBe(200);
    expect(inside.json.segments).toEqual([
      { stored: "vault", name: "vault", decrypted: false },
      { stored: encFolder, name: "2023/24", decrypted: true },
    ]);
    expect(inside.json.entries.map((e) => [e.name, e.path, e.nameDecrypted])).toEqual([["report.txt", `vault/${encFolder}/${encFile}`, true]]);

    // In the remote's scope there is no source: the decrypted name is the standard one.
    const plain = await list({ remoteId: encS3, path: "vault" });
    expect(plain.json.entries.find((e) => e.storedName === encFolder)).toMatchObject({ name: "2023／24", nameDecrypted: true });
  });
});

describe("cloud remotes", () => {
  const DOC = "application/vnd.google-apps.document";

  it("a Google Drive remote lists a document under its exported name with exported true and no validator, and a duplicate, an item with no file, a too-large document and a failed export as unsupported with their reasons", async () => {
    const exported = new TextEncoder().encode("exported document bytes ".repeat(40));
    await driveMutate({ parent: `/${TOP}/drive`, name: "Report", mimeType: DOC, exportBytes: b64(exported) });
    for (const content of ["first twin", "second twin"]) await driveMutate({ parent: `/${TOP}/drive`, name: "twin.txt", bytes: b64(content) });
    await driveMutate({ parent: `/${TOP}/drive`, name: "Survey", mimeType: "application/vnd.google-apps.form" });
    const big = await driveMutate({ parent: `/${TOP}/drive`, name: "Big", mimeType: DOC, exportBytes: b64("big") });
    const broken = await driveMutate({ parent: `/${TOP}/drive`, name: "Broken", mimeType: DOC, exportBytes: b64("broken") });
    await control(DRIVE, "fault", {
      method: "GET",
      pathPrefix: `/drive/v3/files/${big}/export`,
      status: 403,
      count: 1,
      reason: "exportSizeLimitExceeded",
      path: `/${TOP}/drive/Big`,
    });
    await control(DRIVE, "fault", { method: "GET", pathPrefix: `/drive/v3/files/${broken}/export`, status: 400, count: 1, path: `/${TOP}/drive/Broken` });
    const { id } = await connect("gdrive", "t3d2-drive");

    const res = await list({ remoteId: id, path: `${TOP}/drive` });
    expect(res.status, res.text).toBe(200);
    expect(res.json.entries).toEqual([
      {
        name: "Report.docx",
        storedName: "Report.docx",
        path: `${TOP}/drive/Report.docx`,
        isDir: false,
        size: exported.length,
        mtime: expect.any(Number),
        nameDecrypted: false,
        reserved: false,
        exported: true,
      },
    ]);
    const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    expect([...(res.json.unsupported ?? [])].sort(byPath)).toEqual(
      [
        { path: `${TOP}/drive/Big.docx`, isDir: false, reason: "export_too_large" },
        { path: `${TOP}/drive/Broken.docx`, isDir: false, reason: "export_failed" },
        { path: `${TOP}/drive/Survey`, isDir: false, reason: "native" },
        { path: `${TOP}/drive/twin.txt`, isDir: false, reason: "duplicate" },
        { path: `${TOP}/drive/twin.txt`, isDir: false, reason: "duplicate" },
      ].sort(byPath),
    );

    // An item the provider cannot hand out maps to a fixed answer, never the provider's text.
    const twin = await inspect({ remoteId: id, path: `${TOP}/drive/twin.txt` });
    expect(twin.status, twin.text).toBe(409);
    expect(twin.json.error.code).toBe("duplicate_name");
  });

  it("inspect of an exported document answers exported true, encrypted false, downloadable true, and reads no header", async () => {
    const exported = new TextEncoder().encode("ECS1 lookalike export");
    await driveMutate({ parent: `/${TOP}/drive2`, name: "Notes", mimeType: DOC, exportBytes: b64(exported) });
    const { id } = await connect("gdrive", "t3d2-drive2");
    const res = await inspect({ remoteId: id, path: `${TOP}/drive2/Notes.docx` });
    expect(res.status, res.text).toBe(200);
    // Its bytes start with "ECS1", yet no header is read: not encrypted and no problem.
    expect(res.json).toEqual({
      isDir: false,
      size: exported.length,
      mtime: expect.any(Number),
      encrypted: false,
      validator: null,
      exported: true,
      downloadable: true,
    });
  });

  it("an OAuth remote whose authorization was revoked → 409 remote_auth_failed with the reconnect text, on list and on inspect", async () => {
    const { id } = await connect("gdrive", "t3d2-revoked");
    const config = (await loadRemote(env.DB, await getAppKeys(env), id)).config as { refreshToken: string };
    await oauthFake.revoke(config.refreshToken);
    for (const call of [list, inspect]) {
      const res = await call({ remoteId: id, path: `${TOP}/drive/Report.docx` });
      expect(res.status, res.text).toBe(409);
      expect(res.json.error).toEqual({ code: "remote_auth_failed", message: OAUTH_RECONNECT });
      expect(res.text).not.toContain(config.refreshToken);
    }
  });

  it("a OneDrive remote: a path that differs only in case from the job's folder is 400 invalid_path (nothing is folded); inspect of a 10-byte file answers without a range past its end", async () => {
    await control(GRAPH, "mutate", { path: `/${TOP}/Backup/ten.bin`, bytes: b64("0123456789") });
    const { id } = await connect("onedrive", "t3d2-onedrive");
    const jobId = await createJob(id, `${TOP}/Backup`);

    for (const path of [`${TOP}/backup`, `${TOP}/backup/ten.bin`, `${TOP.toUpperCase()}/Backup`]) {
      const res = await list({ jobId, path });
      expect(res.status, path).toBe(400);
      expect(res.json.error.code).toBe("invalid_path");
    }
    const listed = await list({ jobId, path: `${TOP}/Backup` });
    expect(listed.status, listed.text).toBe(200);
    expect(listed.json.entries.map((e) => [e.name, e.size])).toEqual([["ten.bin", 10]]);

    const res = await inspect({ jobId, path: `${TOP}/Backup/ten.bin` });
    expect(res.status, res.text).toBe(200);
    expect(res.json).toMatchObject({ size: 10, encrypted: false, exported: false, downloadable: true });
    expect(res.json.problem).toBeUndefined();

    // The 200 proves the range ended at 10: this remote refuses a read past the end. The Graph fake
    // clamps "bytes=0-95" to 0-9 (test/fakes/common.ts parseRange) and the adapter fails a 206
    // whose Content-Range is not the range asked for (src/providers/onedrive.ts `ranged`).
    const provider = await providerFor(env.DB, await getAppKeys(env), id);
    try {
      await expect(provider.read(`${TOP}/Backup/ten.bin`, { start: 0, end: 96 })).rejects.toBeInstanceOf(Fatal);
      const exact = await provider.read(`${TOP}/Backup/ten.bin`, { start: 0, end: 10 });
      expect(new TextDecoder().decode(await new Response(exact).arrayBuffer())).toBe("0123456789");
    } finally {
      await closeProviders(provider);
    }
  });
});

describe("SFTP", () => {
  const CONTROL = "http://sftp.fake.test";
  const root = `/home/test/t3d2-${RUN}`;
  let tag = "";

  async function sftpPost(endpoint: string, body: unknown): Promise<void> {
    const res = await fetch(`${CONTROL}/main/${endpoint}`, jsonPost(body));
    if (!res.ok) throw new Error(`fake SFTP ${endpoint}: ${res.status} ${await res.text()}`);
    await res.body?.cancel();
  }

  afterAll(async () => {
    await sftpPost("__reset", { pathPrefix: root }).catch(() => undefined);
    if (tag !== "") await sftpPost("__unlisten", { tag }).catch(() => undefined);
  });

  it("an SFTP remote: list and inspect close their connection, also when the folder does not exist (the fake's open connections return to 0)", async () => {
    await sftpPost("__seed", { dirs: [root, `${root}/docs`], files: [{ path: `${root}/docs/a.txt`, size: 5, seed: 1 }] });
    const target = await sftpTestListener("main");
    tag = target.tag;
    const created = await api<{ id: string }>("POST", "/api/remotes", {
      name: uniqueName("sftp"),
      type: "sftp",
      config: {
        host: target.host,
        port: target.port,
        username: "test",
        auth: "password",
        password: "test-password",
        root,
        hostKeySha256: env.TEST_SFTP.servers.main.hostKeySha256,
      },
    });
    expect(created.status, created.text).toBe(201);
    const id = created.json.id;

    const listed = await list({ remoteId: id, path: "docs" });
    expect(listed.status, listed.text).toBe(200);
    expect(listed.json.entries.map((e) => [e.name, e.size])).toEqual([["a.txt", 5]]);
    const inspected = await inspect({ remoteId: id, path: "docs/a.txt" });
    expect(inspected.status, inspected.text).toBe(200);
    expect(inspected.json).toMatchObject({ size: 5, encrypted: false, downloadable: true });
    expect((await list({ remoteId: id, path: "nothing" })).status).toBe(404);
    expect((await inspect({ remoteId: id, path: "nothing/a.txt" })).status).toBe(404);

    const until = Date.now() + 10_000;
    let open = -1;
    for (;;) {
      const res = await fetch(`${CONTROL}/main/__stats?tag=${encodeURIComponent(tag)}`);
      open = ((await res.json()) as { openConnections: number }).openConnections;
      if (open === 0 || Date.now() > until) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(open).toBe(0);
  });
});

// ------------------------------------------------------------------ downloads (Plan 3D Task 6)

interface DownloadAnswer {
  ticket: string;
  name: string;
  size: number;
  decrypted: boolean;
  exported: boolean;
}

const requestDownload = (body: unknown) => api<DownloadAnswer & ApiError>("POST", "/api/browse/download", body);

/**
 * The download GET (or `method`) of `ticket`, its body unread, signed in as `email` (default: the
 * test user, alice@example.com): the deployed entrypoint for the test user, the same app with ALLOWED_EMAILS naming
 * `email` for anyone else (test/worker/second-user.ts).
 */
async function fetchDownload(
  ticket: string,
  opts: { method?: string; headers?: Record<string, string>; email?: string } = {},
): Promise<Response> {
  const headers = new Headers(opts.headers);
  headers.set("Cf-Access-Jwt-Assertion", await accessToken(opts.email === undefined ? {} : { email: opts.email }));
  return workerFetch(new Request(`${APP}/api/browse/download/${ticket}`, { method: opts.method ?? "GET", headers }), opts.email);
}

/** Every byte of a response body until it ends or fails, and whether it failed. */
async function readAll(res: Response): Promise<{ bytes: Uint8Array; failed: boolean }> {
  const reader = res.body!.getReader();
  const parts: Uint8Array[] = [];
  let failed = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }
  } catch {
    failed = true;
  }
  const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    bytes.set(p, o);
    o += p.length;
  }
  return { bytes, failed };
}

const bytesOf = (n: number, seed: number) => new Uint8Array(n).map((_, i) => (i * 7 + seed) % 253);
const anotherKey = () => deriveSubkeys(importMasterKey(btoa(String.fromCharCode(...new Uint8Array(32).fill(0x0b)))));

async function auditTargets(action: string): Promise<(string | null)[]> {
  const { results } = await env.DB.prepare("SELECT target FROM audit WHERE action = ? ORDER BY id").bind(action).all<{ target: string | null }>();
  return results.map((r) => r.target);
}

describe("downloads", () => {
  const DOC = bytesOf(2 * DEFAULT_CHUNK_SIZE + 333, 1);
  const PLAIN = bytesOf(5000, 2);
  const LOOKALIKE = new TextEncoder().encode("ECS1 meeting notes, not encrypted at all");
  const FLIPPED = bytesOf(DEFAULT_CHUNK_SIZE + 100, 3);
  let encResume = "";
  let resumeStored: Uint8Array = new Uint8Array(0);

  beforeAll(async () => {
    const { subkeys } = await getAppKeys(env);
    encResume = await encryptName(subkeys, "Résumé 2026.pdf");
    resumeStored = await ecs1(PLAIN);
    await putS3("dl/report.bin", await ecs1(DOC));
    await putS3(`dl/${encResume}`, resumeStored);
    await putS3("dl/plain.bin", PLAIN);
    await putS3("dl/lookalike.txt", LOOKALIKE);
    await putS3("dl/foreign.bin", await ecs1(PLAIN, await anotherKey()));
    const flipped = await ecs1(FLIPPED);
    const at = HEADER_LENGTH + DEFAULT_CHUNK_SIZE + TAG_LENGTH + 5; // inside the second chunk
    flipped[at] = flipped[at]! ^ 0x01;
    await putS3("dl/flipped.bin", flipped);
    await putS3("dl/changing.bin", "before");
    await putS3("dl/head.bin", "head");
  });

  it("downloading an encrypted file returns its plaintext, with Content-Length, attachment, octet-stream, nosniff and no-store", async () => {
    const asked = await requestDownload({ remoteId: s3Id, path: "dl/report.bin" });
    expect(asked.status, asked.text).toBe(200);
    expect(asked.json).toEqual({ ticket: expect.any(String), name: "report.bin", size: DOC.length, decrypted: true, exported: false });
    const res = await fetchDownload(asked.json.ticket);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-length")).toBe(String(DOC.length));
    expect(res.headers.get("content-disposition")).toBe(contentDisposition("report.bin"));
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
    const { bytes, failed } = await readAll(res);
    expect(failed).toBe(false);
    expect(bytes).toEqual(DOC);
  });

  it("downloading from a remote with encrypted names offers the decrypted file name", async () => {
    const asked = await requestDownload({ remoteId: s3Id, path: `dl/${encResume}` });
    expect(asked.status, asked.text).toBe(200);
    expect(asked.json).toMatchObject({ name: "Résumé 2026.pdf", size: PLAIN.length, decrypted: true });
    const res = await fetchDownload(asked.json.ticket);
    expect(res.headers.get("content-disposition")).toBe(
      `attachment; filename="R_sum_ 2026.pdf"; filename*=UTF-8''R%C3%A9sum%C3%A9%202026.pdf`,
    );
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PLAIN);
    // Through the job route too (rooted at its folder).
    const jobId = await createJob(s3Id, "dl");
    const viaJob = await requestDownload({ jobId, path: `dl/${encResume}` });
    expect(viaJob.status, viaJob.text).toBe(200);
    expect(viaJob.json.name).toBe("Résumé 2026.pdf");
  });

  it("a plain (not ECS1) file downloads as stored, with decrypted false", async () => {
    const asked = await requestDownload({ remoteId: s3Id, path: "dl/plain.bin" });
    expect(asked.status, asked.text).toBe(200);
    expect(asked.json).toMatchObject({ name: "plain.bin", size: PLAIN.length, decrypted: false, exported: false });
    const res = await fetchDownload(asked.json.ticket);
    expect(res.headers.get("content-length")).toBe(String(PLAIN.length));
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PLAIN);
  });

  it("a plain file that starts with the bytes ECS1 is 409 not_decryptable (bad_header); asked for asStored it downloads its stored bytes, decrypted false", async () => {
    const refused = await requestDownload({ remoteId: s3Id, path: "dl/lookalike.txt" });
    expect(refused.status, refused.text).toBe(409);
    expect(refused.json.error.code).toBe("not_decryptable");
    expect(refused.json.error.message).toContain("(bad_header)");
    const asked = await requestDownload({ remoteId: s3Id, path: "dl/lookalike.txt", asStored: true });
    expect(asked.status, asked.text).toBe(200);
    expect(asked.json).toMatchObject({ name: "lookalike.txt", size: LOOKALIKE.length, decrypted: false });
    expect(new Uint8Array(await (await fetchDownload(asked.json.ticket)).arrayBuffer())).toEqual(LOOKALIKE);
    // As stored, an encrypted file keeps its stored name (an encrypted one here): its bytes are not decrypted.
    const stored = await requestDownload({ remoteId: s3Id, path: `dl/${encResume}`, asStored: true });
    expect(stored.status, stored.text).toBe(200);
    expect(stored.json).toMatchObject({ name: encResume, size: resumeStored.length, decrypted: false });
    const storedRes = await fetchDownload(stored.json.ticket);
    expect(storedRes.headers.get("content-disposition")).toBe(contentDisposition(encResume));
    expect(storedRes.headers.get("content-length")).toBe(String(resumeStored.length));
    expect(new Uint8Array(await storedRes.arrayBuffer())).toEqual(resumeStored);
    for (const asStored of ["yes", 1, null]) {
      const bad = await requestDownload({ remoteId: s3Id, path: "dl/lookalike.txt", asStored });
      expect(bad.status, String(asStored)).toBe(400);
      expect(bad.json.error.code).toBe("invalid_request");
    }
  });

  it("a file under another key → 409 not_decryptable", async () => {
    const res = await requestDownload({ remoteId: s3Id, path: "dl/foreign.bin" });
    expect(res.status, res.text).toBe(409);
    expect(res.json.error.code).toBe("not_decryptable");
    expect(res.json.error.message).toContain("(wrong_key)");
  });

  it("a folder → 400 is_folder; nothing there → 404; the root → 400 invalid_path; a path too long for a ticket → 400 path_too_long at POST", async () => {
    expect((await requestDownload({ remoteId: s3Id, path: "dl" })).json.error.code).toBe("is_folder");
    // An S3 folder is only a prefix (no stat of its own): /inspect still calls it a folder.
    const folder = await inspect({ remoteId: s3Id, path: "dl" });
    expect(folder.status, folder.text).toBe(200);
    expect(folder.json).toEqual({
      isDir: true,
      size: 0,
      mtime: null,
      encrypted: false,
      validator: null,
      exported: false,
      downloadable: false,
      reason: "is_folder",
    });
    expect((await inspect({ remoteId: s3Id, path: "dl/nothing.bin" })).status).toBe(404);
    const missing = await requestDownload({ remoteId: s3Id, path: "dl/nothing.bin" });
    expect(missing.status).toBe(404);
    expect(missing.json.error.code).toBe("not_found");
    expect((await requestDownload({ remoteId: s3Id, path: "" })).json.error.code).toBe("invalid_path");
    const long = await requestDownload({ remoteId: s3Id, path: `dl/${"€".repeat(4000)}` });
    expect(long.status, long.text).toBe(400);
    expect(long.json.error.code).toBe("path_too_long");
  });

  it("a flipped byte in the second chunk: the body carries at most the first chunk's plaintext and ends short of Content-Length", async () => {
    const asked = await requestDownload({ remoteId: s3Id, path: "dl/flipped.bin" });
    expect(asked.status, asked.text).toBe(200);
    const res = await fetchDownload(asked.json.ticket);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(FLIPPED.length));
    const { bytes, failed } = await readAll(res);
    // The failure shows: the read errors, or the body stops short of its Content-Length.
    expect(failed || (bytes.length > 0 && bytes.length < FLIPPED.length)).toBe(true);
    expect(bytes.length).toBeLessThanOrEqual(DEFAULT_CHUNK_SIZE);
    expect(bytes).toEqual(FLIPPED.subarray(0, bytes.length));
    await new Promise((r) => setTimeout(r, 50)); // let any stray rejection surface in this test
  });

  it("an object replaced between ticket and GET → 409 changed (validator) and no byte is sent", async () => {
    const asked = await requestDownload({ remoteId: s3Id, path: "dl/changing.bin" });
    expect(asked.status, asked.text).toBe(200);
    await putS3("dl/changing.bin", "after, and longer");
    const res = await fetchDownload(asked.json.ticket);
    expect(res.status).toBe(409);
    expect(res.headers.get("content-disposition")).toBeNull();
    expect(((await res.json()) as ApiError).error.code).toBe("changed");
  });

  it("the download URL contains no path segment of the file: the ticket decodes to nothing readable", async () => {
    const asked = await requestDownload({ remoteId: s3Id, path: `dl/${encResume}` });
    const { ticket } = asked.json;
    expect(ticket).toMatch(/^[A-Za-z0-9_-]+$/);
    const bin = atob(ticket.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (ticket.length % 4)) % 4));
    const utf8 = (s: string) => String.fromCharCode(...new TextEncoder().encode(s));
    for (const secret of [encResume, utf8("Résumé"), "Resume", s3Id, "alice@example.com", "browse-download"]) {
      expect(bin).not.toContain(secret);
      expect(ticket).not.toContain(secret);
    }
  });

  it("GET /api/browse/download/<ticket> with Sec-Fetch-Site: cross-site is refused", async () => {
    const asked = await requestDownload({ remoteId: s3Id, path: "dl/plain.bin" });
    const res = await fetchDownload(asked.json.ticket, { headers: { "Sec-Fetch-Site": "cross-site" } });
    expect(res.status).toBe(403);
    expect(((await res.json()) as ApiError).error.code).toBe("cross_site");
  });

  it("a ticket of another actor, tampered, or longer than 8 KB → 403 ticket_invalid", async () => {
    const asked = await requestDownload({ remoteId: s3Id, path: "dl/plain.bin" });
    const { ticket } = asked.json;
    const other = await fetchDownload(ticket, { email: "mallory@example.com" });
    expect(other.status).toBe(403);
    expect(((await other.json()) as ApiError).error.code).toBe("ticket_invalid");
    const mid = Math.floor(ticket.length / 2);
    const tampered = await fetchDownload(ticket.slice(0, mid) + (ticket[mid] === "A" ? "B" : "A") + ticket.slice(mid + 1));
    expect(tampered.status).toBe(403);
    await tampered.body?.cancel();
    const long = await fetchDownload("A".repeat(9 * 1024));
    expect(long.status).toBe(403);
    expect(((await long.json()) as ApiError).error.code).toBe("ticket_invalid");
  });

  it("the download makes no mutating provider call and writes one audit row whose target is the remote id", async () => {
    const dump = async () => {
      const res = await fetch(`${S3}/__dump?prefix=${encodeURIComponent(`/${BUCKET}/dl/`)}`);
      return res.json();
    };
    const before = await dump();
    const audited = await auditTargets("browse.download");
    const asked = await requestDownload({ remoteId: s3Id, path: "dl/report.bin" });
    expect(asked.status, asked.text).toBe(200);
    const res = await fetchDownload(asked.json.ticket);
    expect((await readAll(res)).bytes.length).toBe(DOC.length);
    expect(await dump()).toEqual(before);
    const after = await auditTargets("browse.download");
    expect(after.slice(audited.length)).toEqual([s3Id]); // the POST audits, the GET does not
    for (const target of after) expect(target ?? "").not.toContain("dl/");
  });

  it("HEAD /api/browse/download/<ticket> is 405, opens no ticket and makes no provider call; any method but GET is 405", async () => {
    // A ticket that cannot open: 405, not 403, so it was never looked at.
    const garbage = await fetchDownload("A".repeat(9 * 1024), { method: "HEAD" });
    expect(garbage.status).toBe(405);
    expect(garbage.headers.get("allow")).toBe("GET");

    const asked = await requestDownload({ remoteId: s3Id, path: "dl/head.bin" });
    expect(asked.status, asked.text).toBe(200);
    // One refusal armed on the object's GET: a HEAD that read it would use it up.
    await control(S3, "fault", { method: "GET", pathPrefix: `/${BUCKET}/dl/head.bin`, status: 403, count: 1 });
    const head = await fetchDownload(asked.json.ticket, { method: "HEAD" });
    expect(head.status).toBe(405);
    expect(head.headers.get("content-disposition")).toBeNull();
    const refused = await fetchDownload(asked.json.ticket);
    expect(refused.status).toBe(409); // the armed refusal reached this GET
    expect(((await refused.json()) as ApiError).error.code).toBe("remote_auth_failed");
    const ok = await fetchDownload(asked.json.ticket);
    expect(new TextDecoder().decode(await ok.arrayBuffer())).toBe("head");

    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const res = await api<ApiError>(method, `/api/browse/download/${asked.json.ticket}`, {});
      expect(res.status, method).toBe(405);
      expect(res.json.error.code).toBe("method_not_allowed");
    }
  });

  it("a 503 from the remote during the ticket's inspect → 502 remote_error with no provider text", async () => {
    await putS3("dl-outage/o.bin", "o");
    try {
      await control(S3, "fault", { method: "HEAD", pathPrefix: `/${BUCKET}/dl-outage/`, status: 503, count: 20 });
      const res = await requestDownload({ remoteId: s3Id, path: "dl-outage/o.bin" });
      expect(res.status, res.text).toBe(502);
      expect(res.json.error).toEqual({ code: "remote_error", message: "the remote could not answer (HTTP 503)" });
      for (const leak of ["fake.test", "HeadObject", "o.bin", "dl-outage", "t3d2-secret"]) expect(res.text).not.toContain(leak);
    } finally {
      await control(S3, "reset", { pathPrefix: `/${BUCKET}/dl-outage/` });
    }
  });
});

describe("a job that encrypts: a file that is not ECS1 (ruling A-I2)", () => {
  const OWN = bytesOf(700, 4);
  const STRANGER = new TextEncoder().encode("replaced at the storage, not encrypted");
  const AT = Date.UTC(2026, 10, 11, 9, 30, 0, 123);
  let ownStored: Uint8Array = new Uint8Array(0);
  let jobId = "";

  beforeAll(async () => {
    ownStored = await ecs1(OWN);
    await putS3("ej/own.bin", ownStored);
    await putS3("ej/stranger.txt", STRANGER);
    await putS3(`ej/.ecs-versions/stranger.txt/${versionStamp(AT)}`, STRANGER);
    await putS3(`ej/.ecs-versions/own.bin/${versionStamp(AT)}`, ownStored);
    const src = await createUnusedRemote();
    const res = await api<{ id: string }>(
      "POST",
      "/api/jobs",
      jobBody(src, s3Id, { dstPath: "ej", transform: "encrypt", kind: "backup", encryptNames: false }),
    );
    expect(res.status, res.text).toBe(201);
    jobId = res.json.id;
  });

  it("/inspect in the job answers downloadable false, reason problem, problem not_encrypted; through the remote the same file is an ordinary plain file", async () => {
    const inJob = await inspect({ jobId, path: "ej/stranger.txt" });
    expect(inJob.status, inJob.text).toBe(200);
    expect(inJob.json).toMatchObject({ encrypted: false, problem: "not_encrypted", downloadable: false, reason: "problem" });
    const own = await inspect({ jobId, path: "ej/own.bin" });
    expect(own.json).toMatchObject({ encrypted: true, plaintextSize: OWN.length, downloadable: true });
    expect(own.json.problem).toBeUndefined();
    // Remote scope is unchanged (decision 1).
    const viaRemote = await inspect({ remoteId: s3Id, path: "ej/stranger.txt" });
    expect(viaRemote.status, viaRemote.text).toBe(200);
    expect(viaRemote.json).toMatchObject({ encrypted: false, downloadable: true });
    expect(viaRemote.json.problem).toBeUndefined();
  });

  it("/download in the job is 409 not_decryptable (not_encrypted) for the file and for a version, unless asStored, which sends the stored bytes undecrypted", async () => {
    const refused = await requestDownload({ jobId, path: "ej/stranger.txt" });
    expect(refused.status, refused.text).toBe(409);
    expect(refused.json.error.code).toBe("not_decryptable");
    expect(refused.json.error.message).toContain("(not_encrypted)");
    const version = await requestDownload({ jobId, path: "ej/stranger.txt", versionAt: AT });
    expect(version.status, version.text).toBe(409);
    expect(version.json.error.code).toBe("not_decryptable");

    const asked = await requestDownload({ jobId, path: "ej/stranger.txt", asStored: true });
    expect(asked.status, asked.text).toBe(200);
    expect(asked.json).toMatchObject({ name: "stranger.txt", size: STRANGER.length, decrypted: false, exported: false });
    expect(new Uint8Array(await (await fetchDownload(asked.json.ticket)).arrayBuffer())).toEqual(STRANGER);
    const askedVersion = await requestDownload({ jobId, path: "ej/stranger.txt", versionAt: AT, asStored: true });
    expect(askedVersion.status, askedVersion.text).toBe(200);
    // Named as any version, from the stored name (ruling A-M3), not by its bare stamp.
    expect(askedVersion.json).toMatchObject({ name: "stranger.20261111T093000123Z.txt", size: STRANGER.length, decrypted: false });

    // The job's own copies still download decrypted, a version too; the remote route is unchanged.
    expect((await requestDownload({ jobId, path: "ej/own.bin" })).json).toMatchObject({ decrypted: true, size: OWN.length });
    expect((await requestDownload({ jobId, path: "ej/own.bin", versionAt: AT })).json).toMatchObject({ decrypted: true, size: OWN.length });
    expect((await requestDownload({ remoteId: s3Id, path: "ej/stranger.txt" })).json).toMatchObject({ decrypted: false, size: STRANGER.length });
  });
});

describe("downloads from cloud remotes", () => {
  const DOC = "application/vnd.google-apps.document";
  const SECRET = bytesOf(70_000, 9);

  it("a file on a connected OneDrive remote and on a connected Google Drive remote downloads decrypted (the token store reaches the GET)", async () => {
    const stored = await ecs1(SECRET);
    await control(GRAPH, "mutate", { path: `/${TOP}/dl-graph/s.bin`, bytes: b64(stored) });
    await driveMutate({ parent: `/${TOP}/dl-drive`, name: "s.bin", bytes: b64(stored) });
    const graph = await connect("onedrive", "t3d6-graph");
    const drive = await connect("gdrive", "t3d6-drive");
    for (const [id, path] of [
      [graph.id, `${TOP}/dl-graph/s.bin`],
      [drive.id, `${TOP}/dl-drive/s.bin`],
    ] as const) {
      const asked = await requestDownload({ remoteId: id, path });
      expect(asked.status, asked.text).toBe(200);
      expect(asked.json).toMatchObject({ name: "s.bin", size: SECRET.length, decrypted: true, exported: false });
      const res = await fetchDownload(asked.json.ticket);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-length")).toBe(String(SECRET.length));
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(SECRET);
    }
  });

  it("an exported document downloads through a ticket with u true: no Content-Length, attachment, the provider's export bytes, decrypted false", async () => {
    const exported = new TextEncoder().encode("ECS1-looking export bytes of a document ".repeat(50));
    await driveMutate({ parent: `/${TOP}/dl-export`, name: "Notes", mimeType: DOC, exportBytes: b64(exported) });
    const { id } = await connect("gdrive", "t3d6-export");
    const asked = await requestDownload({ remoteId: id, path: `${TOP}/dl-export/Notes.docx` });
    expect(asked.status, asked.text).toBe(200);
    expect(asked.json).toMatchObject({ name: "Notes.docx", size: exported.length, decrypted: false, exported: true });
    const res = await fetchDownload(asked.json.ticket);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBeNull();
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toBe(contentDisposition("Notes.docx"));
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(exported);
  });

  it("a download from a remote whose authorization was revoked → 409 remote_auth_failed, at the ticket request and at the GET", async () => {
    await driveMutate({ parent: `/${TOP}/dl-revoked`, name: "s.bin", bytes: b64(await ecs1(SECRET)) });
    const { id } = await connect("gdrive", "t3d6-revoked");
    const asked = await requestDownload({ remoteId: id, path: `${TOP}/dl-revoked/s.bin` });
    expect(asked.status, asked.text).toBe(200);
    const config = (await loadRemote(env.DB, await getAppKeys(env), id)).config as { refreshToken: string };
    await oauthFake.revoke(config.refreshToken);
    const res = await fetchDownload(asked.json.ticket);
    expect(res.status).toBe(409);
    const text = await res.text();
    expect((JSON.parse(text) as ApiError).error).toEqual({ code: "remote_auth_failed", message: OAUTH_RECONNECT });
    expect(text).not.toContain(config.refreshToken);
    const again = await requestDownload({ remoteId: id, path: `${TOP}/dl-revoked/s.bin` });
    expect(again.status, again.text).toBe(409);
    expect(again.json.error).toEqual({ code: "remote_auth_failed", message: OAUTH_RECONNECT });
  });
});

describe("SFTP downloads", () => {
  const CONTROL = "http://sftp.fake.test";
  const root = `/home/test/t3d6-${RUN}`;
  const BIG = 16 * 1024 * 1024;
  let tag = "";
  let id = "";

  async function sftpControl(endpoint: string, body: unknown): Promise<void> {
    const res = await fetch(`${CONTROL}/main/${endpoint}`, jsonPost(body));
    if (!res.ok) throw new Error(`fake SFTP ${endpoint}: ${res.status} ${await res.text()}`);
    await res.body?.cancel();
  }

  async function openConnections(): Promise<number> {
    const res = await fetch(`${CONTROL}/main/__stats?tag=${encodeURIComponent(tag)}`);
    return ((await res.json()) as { openConnections: number }).openConnections;
  }

  /** The listener's open connections once they reach 0, or what they are after `ms`. */
  async function settled(ms = 10_000): Promise<number> {
    const until = Date.now() + ms;
    for (;;) {
      const open = await openConnections();
      if (open === 0 || Date.now() > until) return open;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  beforeAll(async () => {
    await sftpControl("__seed", {
      dirs: [root],
      files: [
        { path: `${root}/big.bin`, size: BIG, seed: 3 },
        { path: `${root}/gone.bin`, size: 10, seed: 4 },
      ],
    });
    const target = await sftpTestListener("main");
    tag = target.tag;
    const created = await api<{ id: string }>("POST", "/api/remotes", {
      name: uniqueName("sftp-dl"),
      type: "sftp",
      config: {
        host: target.host,
        port: target.port,
        username: "test",
        auth: "password",
        password: "test-password",
        root,
        hostKeySha256: env.TEST_SFTP.servers.main.hostKeySha256,
      },
    });
    expect(created.status, created.text).toBe(201);
    id = created.json.id;
  });

  afterAll(async () => {
    await sftpControl("__reset", { pathPrefix: root }).catch(() => undefined);
    if (tag !== "") await sftpControl("__unlisten", { tag }).catch(() => undefined);
  });

  it("the ticket request closes its provider before answering", async () => {
    const asked = await requestDownload({ remoteId: id, path: "big.bin" });
    expect(asked.status, asked.text).toBe(200);
    expect(asked.json).toMatchObject({ size: BIG, decrypted: false });
    expect(await settled(2_000)).toBe(0);
  });

  it("an SFTP download holds its connection until the body ends and closes it then; a body cancelled after the first chunk closes it too; a failure before the first byte closes it (the fake's open connections return to 0 in all three)", async () => {
    // To its end: the connection stays while the body is unfinished.
    const whole = await requestDownload({ remoteId: id, path: "big.bin" });
    expect(await settled()).toBe(0);
    const res = await fetchDownload(whole.json.ticket);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(BIG));
    const reader = res.body!.getReader();
    let received = (await reader.read()).value?.length ?? 0;
    expect(received).toBeGreaterThan(0);
    expect(await openConnections()).toBe(1);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.length;
    }
    expect(received).toBe(BIG);
    expect(await settled()).toBe(0);

    // Cancelled by the browser after the first chunk.
    const cancelled = await fetchDownload(whole.json.ticket);
    expect(cancelled.status).toBe(200);
    const partial = cancelled.body!.getReader();
    expect((await partial.read()).done).toBe(false);
    await partial.cancel();
    expect(await settled()).toBe(0);

    // The file is gone before the GET: 404, and the connection the GET opened is closed.
    const gone = await requestDownload({ remoteId: id, path: "gone.bin" });
    expect(gone.status, gone.text).toBe(200);
    await sftpControl("__reset", { pathPrefix: `${root}/gone.bin` });
    const failed = await fetchDownload(gone.json.ticket);
    expect(failed.status).toBe(404);
    expect(((await failed.json()) as ApiError).error.code).toBe("not_found");
    expect(await settled()).toBe(0);
  });
});

// ------------------------------------------------------------ previous versions (Plan 3D Task 6)

interface VersionView {
  at: number;
  stamp: string;
  size: number;
  reason: string | null;
  state: string;
}
interface VersionRow {
  segments: DisplaySegment[];
  path: string;
  at: number;
  size: number;
  reason: string;
}

const versionsOfFile = (body: unknown) => api<{ name: string; versions: VersionView[]; incomplete?: boolean } & ApiError>("POST", "/api/browse/versions", body);
const allVersions = (body: unknown) => api<{ versions: VersionRow[]; cursor?: string } & ApiError>("POST", "/api/browse/versions/all", body);

async function jobOf(id: string): Promise<Job> {
  const job = await getJob(env.DB, id);
  expect(job).not.toBeNull();
  return job!;
}

/** Records versions of `job` as the transfer engine does, one run each. */
async function addVersions(
  job: Job,
  rows: { path: string; dstPath: string; at: number; reason?: VersionReason; size?: number }[],
): Promise<void> {
  await env.DB.batch(
    rows.map((r, i) =>
      insertVersionStmt(env.DB, {
        jobId: job.id,
        path: r.path,
        dstPath: r.dstPath,
        versionPath: versionPathFor(job, r.dstPath, r.at),
        size: r.size ?? 100,
        validator: null,
        reason: r.reason ?? "replaced",
        createdAt: r.at,
        runId: `t3d6-run-${r.at}-${i}`,
      }),
    ),
  );
}

describe("previous versions", () => {
  const T1 = Date.UTC(2026, 10, 11, 9, 30, 0, 123);
  const T2 = Date.UTC(2026, 10, 12, 10, 0, 0, 0);
  const OLD = new TextEncoder().encode("the report as it was");

  it("a version downloads by { jobId, path, versionAt } under report.<stamp>.docx; a versionAt with no object → 404", async () => {
    const jobId = await createJob(s3Id, "vj");
    const job = await jobOf(jobId);
    await putS3("vj/report.docx", "the report now");
    await putS3(`vj/.ecs-versions/report.docx/${versionStamp(T1)}`, OLD);
    await putS3(`vj/.ecs-versions/report.docx/${versionStamp(T2)}`, "unrecorded"); // no row
    await addVersions(job, [{ path: "report.docx", dstPath: "vj/report.docx", at: T1, size: OLD.length }]);

    const listed = await versionsOfFile({ jobId, path: "vj/report.docx" });
    expect(listed.status, listed.text).toBe(200);
    expect(listed.json).toEqual({
      name: "report.docx",
      versions: [
        { at: T2, stamp: versionStamp(T2), size: 10, reason: null, state: "unrecorded" },
        { at: T1, stamp: versionStamp(T1), size: OLD.length, reason: "replaced", state: "present" },
      ],
    });

    const asked = await requestDownload({ jobId, path: "vj/report.docx", versionAt: T1 });
    expect(asked.status, asked.text).toBe(200);
    expect(asked.json).toMatchObject({ name: "report.20261111T093000123Z.docx", size: OLD.length, decrypted: false });
    const res = await fetchDownload(asked.json.ticket);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe(contentDisposition("report.20261111T093000123Z.docx"));
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(OLD);
    // An unrecorded version downloads too.
    const unrecorded = await requestDownload({ jobId, path: "vj/report.docx", versionAt: T2 });
    expect(unrecorded.status, unrecorded.text).toBe(200);

    const none = await requestDownload({ jobId, path: "vj/report.docx", versionAt: T1 + 1 });
    expect(none.status, none.text).toBe(404);
    expect(none.json.error.code).toBe("not_found");
  });

  it("the version path is always computed inside the job's own .ecs-versions folder: a path outside the job → 400", async () => {
    const jobId = await createJob(s3Id, "vj");
    for (const path of ["other/report.docx", "vjx/report.docx", "vj", "vj/.ecs-versions/report.docx", "vj/.ECS-Versions/report.docx"]) {
      const res = await requestDownload({ jobId, path, versionAt: T1 });
      expect(res.status, path).toBe(400);
      expect(res.json.error.code, path).toBe("invalid_path");
      const listed = await versionsOfFile({ jobId, path });
      expect(listed.status, path).toBe(400);
      expect(listed.json.error.code, path).toBe("invalid_path");
    }
    // A version needs a job; versionAt must be a time a stamp can name.
    const viaRemote = await requestDownload({ remoteId: s3Id, path: "vj/report.docx", versionAt: T1 });
    expect(viaRemote.status).toBe(400);
    expect(viaRemote.json.error.code).toBe("invalid_request");
    for (const versionAt of [-1, 1.5, "20261111T093000123Z", 253_402_300_800_000, null]) {
      const res = await requestDownload({ jobId, path: "vj/report.docx", versionAt });
      expect(res.status, String(versionAt)).toBe(400);
      expect(res.json.error.code).toBe("invalid_request");
    }
    for (const body of [{ path: "vj/report.docx" }, { remoteId: s3Id, path: "vj/report.docx" }, { jobId, path: "vj/report.docx", cursor: "x" }]) {
      const res = await versionsOfFile(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.json.error.code).toBe("invalid_request");
    }
  });

  it("versions/all pages the job's rows newest first and filters reason deleted", async () => {
    const jobId = await createJob(s3Id, "va");
    const job = await jobOf(jobId);
    const base = Date.UTC(2026, 9, 1);
    await addVersions(
      job,
      Array.from({ length: 105 }, (_, i) => ({
        path: `f${i}.txt`,
        dstPath: `va/f${i}.txt`,
        at: base + i * 1000,
        size: i,
        reason: (i % 20 === 0 ? "deleted" : "replaced") as VersionReason,
      })),
    );
    const first = await allVersions({ jobId });
    expect(first.status, first.text).toBe(200);
    expect(first.json.versions.length).toBe(100);
    expect(first.json.versions[0]).toEqual({
      segments: [{ stored: "f104.txt", name: "f104.txt", decrypted: false }],
      path: "va/f104.txt",
      at: base + 104_000,
      size: 104,
      reason: "replaced",
    });
    expect(first.json.cursor).toMatch(/^[1-9][0-9]*$/);
    const second = await allVersions({ jobId, cursor: first.json.cursor });
    expect(second.status, second.text).toBe(200);
    expect(second.json.cursor).toBeUndefined();
    const all = [...first.json.versions, ...second.json.versions];
    expect(all.map((v) => v.size)).toEqual(Array.from({ length: 105 }, (_, i) => 104 - i));

    const deleted = await allVersions({ jobId, reason: "deleted" });
    expect(deleted.status, deleted.text).toBe(200);
    expect(deleted.json.versions.map((v) => [v.path, v.reason])).toEqual(
      [100, 80, 60, 40, 20, 0].map((i) => [`va/f${i}.txt`, "deleted"]),
    );
    expect(deleted.json.cursor).toBeUndefined();

    for (const [body, code] of [
      [{ jobId, cursor: "abc" }, "invalid_cursor"],
      [{ jobId, cursor: "0" }, "invalid_cursor"],
      [{ jobId, reason: "expired" }, "invalid_request"],
      [{ jobId, path: "va" }, "invalid_request"],
      [{}, "invalid_request"],
    ] as const) {
      const res = await allVersions(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.json.error.code).toBe(code);
    }
    expect((await allVersions({ jobId: crypto.randomUUID() })).status).toBe(404);
  });

  it("a versions folder longer than the listing's 3-page budget answers incomplete: true, and a row it did not reach is unchecked", async () => {
    const jobId = await createJob(s3Id, "vinc");
    const job = await jobOf(jobId);
    const base = Date.UTC(2026, 8, 1);
    // 3001 objects: one more than 3 provider pages of 1000 (S3 lists in key order, i.e. by time).
    const OBJECTS = 3001;
    try {
      for (let i = 0; i < OBJECTS; i += 50) {
        await Promise.all(
          Array.from({ length: Math.min(50, OBJECTS - i) }, (_, k) =>
            putS3(`vinc/.ecs-versions/a.txt/${versionStamp(base + (i + k) * 1000)}`, "v"),
          ),
        );
      }
      const late = base + 10_000_000; // after every object: past the cut, never seen
      await addVersions(job, [{ path: "a.txt", dstPath: "vinc/a.txt", at: late, size: 5 }]);
      const res = await versionsOfFile({ jobId, path: "vinc/a.txt" });
      expect(res.status, res.text).toBe(200);
      expect(res.json.incomplete).toBe(true);
      expect(res.json.versions.length).toBe(200);
      expect(res.json.versions[0]).toEqual({ at: late, stamp: versionStamp(late), size: 5, reason: "replaced", state: "unchecked" });
      // The newest object listed is the 3000th; the 3001st lies past the cut and is not shown.
      expect(res.json.versions[1]).toEqual({ at: base + 2999 * 1000, stamp: versionStamp(base + 2999 * 1000), size: 1, reason: null, state: "unrecorded" });
      expect(res.json.versions.some((v) => v.at === base + 3000 * 1000)).toBe(false);
    } finally {
      await control(S3, "reset", { pathPrefix: `/${BUCKET}/vinc/` });
    }
  }, 120_000);

  it("a 503 from the remote during the versions listing → 502 remote_error with no provider text", async () => {
    const jobId = await createJob(s3Id, "vout");
    await putS3("vout/a.txt", "a");
    // Only listings of this job's versions folder (prefix=vout…), each of the adapter's 4 attempts
    // (src/providers/http.ts), so nothing stays armed after the request.
    await control(S3, "fault", { method: "GET", pathPrefix: `/${BUCKET}/`, query: "prefix=vout", status: 503, count: 4 });
    const res = await versionsOfFile({ jobId, path: "vout/a.txt" });
    expect(res.status, res.text).toBe(502);
    expect(res.json.error).toEqual({ code: "remote_error", message: "the remote could not answer (HTTP 503)" });
    for (const leak of ["fake.test", "ListObjects", "a.txt", "vout", ".ecs-versions", "t3d2-secret"]) expect(res.text).not.toContain(leak);
  });

  it("two objects under one version stamp (reported duplicate by the listing) give the state duplicate and no download", async () => {
    const stamp = versionStamp(T1);
    await driveMutate({ parent: `/${TOP}/vdup`, name: "a.txt", bytes: b64("live") });
    for (const content of ["first", "second"]) {
      await driveMutate({ parent: `/${TOP}/vdup/.ecs-versions/a.txt`, name: stamp, bytes: b64(content) });
    }
    const { id } = await connect("gdrive", "t3d6-vdup");
    const jobId = await createJob(id, `${TOP}/vdup`);
    const listed = await versionsOfFile({ jobId, path: `${TOP}/vdup/a.txt` });
    expect(listed.status, listed.text).toBe(200);
    expect(listed.json.versions).toEqual([{ at: T1, stamp, size: 0, reason: null, state: "duplicate" }]);
    const res = await requestDownload({ jobId, path: `${TOP}/vdup/a.txt`, versionAt: T1 });
    expect(res.status, res.text).toBe(409);
    expect(res.json.error.code).toBe("duplicate_name");
  });
});

describe("(final wave, Task 12) a Google Drive remote with “Encode special names” on", () => {
  const FOLDER_MIME = "application/vnd.google-apps.folder";

  it("Browse and the folder picker show a name with / as it is in Drive; storedName, stored and path stay standard", async () => {
    await driveMutate({ parent: `/${TOP}/encd`, name: "2023/24", mimeType: FOLDER_MIME });
    await driveMutate({ parent: `/${TOP}/encd`, name: "a/b.txt", bytes: b64("ab") });
    const drive = await connect("gdrive", "t12-display");
    const on = await api("PUT", `/api/remotes/${drive.id}`, { name: drive.name, config: { encodeNames: true } });
    expect(on.status, on.text).toBe(200);

    const res = await list({ remoteId: drive.id, path: `${TOP}/encd` });
    expect(res.status, res.text).toBe(200);
    expect(res.json.entries.map((e) => [e.name, e.storedName, e.path, e.isDir])).toEqual([
      ["2023/24", "2023／24", `${TOP}/encd/2023／24`, true],
      ["a/b.txt", "a／b.txt", `${TOP}/encd/a／b.txt`, false],
    ]);
    // The standard path opens the folder; its breadcrumb shows the name as Drive has it.
    const inside = await list({ remoteId: drive.id, path: `${TOP}/encd/2023／24` });
    expect(inside.status, inside.text).toBe(200);
    expect(inside.json.segments.at(-1)).toEqual({ stored: "2023／24", name: "2023/24", decrypted: false });

    const picked = await api<{ entries: { name: string; path: string; isDir: boolean }[] } & ApiError>(
      "POST",
      `/api/remotes/${drive.id}/list`,
      { path: `${TOP}/encd` },
    );
    expect(picked.status, picked.text).toBe(200);
    expect(picked.json.entries.find((e) => e.isDir)).toMatchObject({ name: "2023/24", path: `${TOP}/encd/2023／24`, isDir: true });
  });

  it("versions/all shows each segment through the destination's codec; path stays standard", async () => {
    const drive = await connect("gdrive", "t12-versions");
    const on = await api("PUT", `/api/remotes/${drive.id}`, { name: drive.name, config: { encodeNames: true } });
    expect(on.status, on.text).toBe(200);
    const jobId = await createJob(drive.id, `${TOP}/vjob`);
    const job = await jobOf(jobId);
    const at = Date.UTC(2026, 9, 2);
    await addVersions(job, [{ path: "2023／24/r.txt", dstPath: `${TOP}/vjob/2023／24/r.txt`, at, size: 7 }]);
    const res = await allVersions({ jobId });
    expect(res.status, res.text).toBe(200);
    expect(res.json.versions).toEqual([
      {
        segments: [
          { stored: "2023／24", name: "2023/24", decrypted: false },
          { stored: "r.txt", name: "r.txt", decrypted: false },
        ],
        path: `${TOP}/vjob/2023／24/r.txt`,
        at,
        size: 7,
        reason: "replaced",
      },
    ]);
  });

  it("/versions/all of a job on a Drive remote with the option on: segments hold display names", async () => {
    // Every segment, the file's own name too, is shown as Drive has it; `stored` and `path` stay
    // standard (what /download and /versions take back).
    const drive = await connect("gdrive", "t10-versions");
    const on = await api("PUT", `/api/remotes/${drive.id}`, { name: drive.name, config: { encodeNames: true } });
    expect(on.status, on.text).toBe(200);
    const jobId = await createJob(drive.id, `${TOP}/vseg`);
    const job = await jobOf(jobId);
    const at = Date.UTC(2026, 9, 3);
    await addVersions(job, [{ path: "2023／24/a／b.txt", dstPath: `${TOP}/vseg/2023／24/a／b.txt`, at, size: 2, reason: "deleted" }]);
    const res = await allVersions({ jobId });
    expect(res.status, res.text).toBe(200);
    expect(res.json.versions).toHaveLength(1);
    const [row] = res.json.versions;
    expect(row!.segments.map((s) => s.name)).toEqual(["2023/24", "a/b.txt"]);
    expect(row!.segments.map((s) => s.stored)).toEqual(["2023／24", "a／b.txt"]);
    expect(row!.path).toBe(`${TOP}/vseg/2023／24/a／b.txt`);
    expect(row!.reason).toBe("deleted");
  });
});

// ------------------------------------------------ long names (plan 2026-12-04, Task 4: Browse)

describe("long encrypted names (plan 2026-12-04 Rulings 9 to 11)", () => {
  const FOLDER_MIME = "application/vnd.google-apps.folder";
  /** A name of `bytes` bytes starting with `label`: over 131 bytes its stored form at 255 is a group. */
  const longName = (label: string, bytes: number) => `${label}${"x".repeat(bytes - label.length)}`;
  const T1 = Date.UTC(2026, 10, 21, 9, 0, 0, 1);
  const T2 = Date.UTC(2026, 10, 22, 9, 0, 0, 2);

  it("a folder holding 45 empty piece folders and nothing else: the first page has no entry and a cursor, the second no entry and none", async () => {
    const { subkeys } = await getAppKeys(env);
    const parent = `/${TOP}/lp45`;
    for (let i = 0; i < 45; i++) {
      const piece = (await encryptPath(subkeys, longName(`empty ${i} `, 140), { splitOver: 255 })).split("/")[0]!;
      await driveMutate({ parent, name: piece, mimeType: FOLDER_MIME });
    }
    const { id } = await connect("gdrive", "t4-pieces");
    const first = await list({ remoteId: id, path: `${TOP}/lp45` });
    expect(first.status, first.text).toBe(200);
    expect(first.json.entries).toEqual([]);
    expect(first.json.cursor).toEqual(expect.any(String));
    expect(first.json.segments.map((s) => s.stored)).toEqual([TOP, "lp45"]);
    const second = await list({ remoteId: id, path: `${TOP}/lp45`, cursor: first.json.cursor });
    expect(second.status, second.text).toBe(200);
    expect(second.json.entries).toEqual([]);
    expect(second.json.cursor).toBeUndefined();
  });

  it("/versions and /download with versionAt find a decrypt job's long-name file whose rows sit under the split and the whole source path, with the source remote unreadable", async () => {
    const { subkeys } = await getAppKeys(env);
    const F = longName("Long report ", 140);
    const src = await s3Remote();
    const created = await api<{ id: string }>("POST", "/api/jobs", jobBody(src, s3Id, { dstPath: "ldec", transform: "decrypt", encryptNames: true, kind: "migrate" }));
    expect(created.status, created.text).toBe(201);
    const jobId = created.json.id;
    const job = await jobOf(jobId);
    // Nothing may load the source remote: its sealed config no longer opens.
    const donor = await s3Remote();
    await env.DB.prepare("UPDATE remotes SET config_sealed = (SELECT config_sealed FROM remotes WHERE id = ?) WHERE id = ?").bind(donor, src).run();
    const dst = `ldec/docs/${F}`;
    await putS3(dst, "the report now");
    await putS3(`ldec/.ecs-versions/docs/${F}/${versionStamp(T1)}`, "split-era report");
    await putS3(`ldec/.ecs-versions/docs/${F}/${versionStamp(T2)}`, "whole-era report");
    await addVersions(job, [
      { path: await encryptPath(subkeys, `docs/${F}`, { splitOver: 255 }), dstPath: dst, at: T1, size: 16 },
      { path: await encryptPath(subkeys, `docs/${F}`), dstPath: dst, at: T2, size: 16 },
    ]);

    const listed = await versionsOfFile({ jobId, path: dst });
    expect(listed.status, listed.text).toBe(200);
    expect(listed.json).toEqual({
      name: F,
      versions: [
        { at: T2, stamp: versionStamp(T2), size: 16, reason: "replaced", state: "present" },
        { at: T1, stamp: versionStamp(T1), size: 16, reason: "replaced", state: "present" },
      ],
    });
    const asked = await requestDownload({ jobId, path: dst, versionAt: T1 });
    expect(asked.status, asked.text).toBe(200);
    expect(asked.json).toMatchObject({ name: versionedName(F, versionStamp(T1)), size: 16, decrypted: false });
    const res = await fetchDownload(asked.json.ticket);
    expect(res.status).toBe(200);
    expect(new TextDecoder().decode(await res.arrayBuffer())).toBe("split-era report");
  });

  it("/versions/all: a row whose dstPath holds a group has one display segment for it, with the decrypted name; /list shows the file by its real name", async () => {
    const { subkeys } = await getAppKeys(env);
    const F = longName("Long notes ", 140);
    const src = await s3Remote();
    const created = await api<{ id: string }>("POST", "/api/jobs", jobBody(src, s3Id, { dstPath: "lall", transform: "encrypt", encryptNames: true, kind: "backup" }));
    expect(created.status, created.text).toBe(201);
    const jobId = created.json.id;
    const job = await jobOf(jobId);
    const [docs, piece, last] = (await encryptPath(subkeys, `docs/${F}`, { splitOver: 255 })).split("/") as [string, string, string];
    const dstPath = `lall/${docs}/${piece}/${last}`;
    await addVersions(job, [{ path: `docs/${F}`, dstPath, at: T1, size: 9 }]);
    const all = await allVersions({ jobId });
    expect(all.status, all.text).toBe(200);
    expect(all.json.versions).toEqual([
      {
        segments: [
          { stored: docs, name: "docs", decrypted: true },
          { stored: `${piece}/${last}`, name: F, decrypted: true },
        ],
        path: dstPath,
        at: T1,
        size: 9,
        reason: "replaced",
      },
    ]);

    await putS3(dstPath, await ecs1(new TextEncoder().encode("notes")));
    const folder = await list({ jobId, path: `lall/${docs}` });
    expect(folder.status, folder.text).toBe(200);
    expect(folder.json.entries.map((e) => [e.name, e.storedName, e.path, e.nameDecrypted])).toEqual([[F, `${piece}/${last}`, dstPath, true]]);
    // Inside the piece folder: the breadcrumb shows the job's root as stored, the folder decrypted, the piece as stored.
    const inside = await list({ jobId, path: `lall/${docs}/${piece}` });
    expect(inside.status, inside.text).toBe(200);
    expect(inside.json.segments).toEqual([
      { stored: "lall", name: "lall", decrypted: false },
      { stored: docs, name: "docs", decrypted: true },
      { stored: piece, name: piece, decrypted: false },
    ]);
    expect(inside.json.entries.map((e) => [e.name, e.storedName, e.path])).toEqual([[F, `${piece}/${last}`, dstPath]]);
  });
});
