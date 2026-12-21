/**
 * /api/browse (Plan 3D): look inside any remote, or a job's backup, with names decrypted.
 *
 * Every route is a POST with a JSON object body (the CSRF guard requires JSON); paths travel in
 * the body only, never in the URL, and a path in the query string is ignored. An unknown or
 * wrong-typed field → 400 invalid_request; a path goes through `normalizeRelPath` (400
 * invalid_path). The client always sends stored paths (decision 2).
 *
 * - `POST /list` `{ remoteId | jobId, path, cursor? }` → `{ root, segments, entries, cursor?,
 *   unsupported? }`, BROWSE_PAGE_SIZE entries a page. With `jobId` the remote is the job's
 *   destination, `root` its `dstPath`, `path` must be that folder or inside it (compared exactly:
 *   nothing folds case, decision 25), and the previous-versions folder directly under it is left
 *   out. `segments` is the breadcrumb of `path` from the remote's root (`displayPath`): one
 *   segment per stored segment of `root`, then one per name below it, a long encrypted name stored
 *   as nested folders (docs/FORMAT.md 6.6) being one segment whose `stored` is its segments joined
 *   with "/". Each entry's `storedName` is its last segment, or such a long name's whole group
 *   (its `path` then ends with "/" + storedName); a piece folder of the page is replaced by the
 *   long names it holds (`listFolder`: about 40 extra list requests a page for real data, 103 at
 *   most whatever the storage holds; a page may hold no entry and a cursor).
 * - `POST /inspect` `{ remoteId | jobId, path }` → the Inspection plus `downloadable` and `reason`;
 *   404 not_found when nothing is there; the remote's root ("") is 400 invalid_path. A folder
 *   that exists only as a prefix (S3) inspects as a folder too (`inspectPath`). With the `jobId`
 *   of a job that encrypts, a file that is neither ECS1 nor exported has the problem
 *   "not_encrypted" (`inEncryptingJob`, final-wave ruling A-I2): `downloadable: false, reason:
 *   "problem"`. Remote scope shows such a file as it is (decision 1).
 * - `POST /download` `{ remoteId | jobId, path, asStored? }` (a file) or `{ jobId, path, versionAt,
 *   asStored? }` (a previous version of the file at `path`: the server computes
 *   `versionPathFor(job, path, versionAt)`, always inside the job's own versions folder; no
 *   client-supplied version path exists) → `{ ticket, name, size, decrypted, exported }`
 *   (decision 4): the object is inspected (`offerDownload`) and a sealed, actor-bound, 120-second
 *   ticket handed out; audited `browse.download` with the remote id as target, never the path.
 *   `asStored: true` asks for the stored bytes, never decrypted: the one way to get a file whose
 *   inspection reports a problem (409 not_decryptable without it), offered under its stored name.
 *   In a job that encrypts, that includes "not_encrypted", for a file and for a version alike.
 *   A version is offered under `<stem>.<stamp><ext>` (`versionedName`); restoring one is this
 *   download (decision 8). A folder (also one that is only a prefix) is 400 is_folder.
 * - `GET /download/:ticket` streams it: `Content-Disposition: attachment`, octet-stream, and
 *   `Content-Length` (a FixedLengthStream) unless the ticket says the size is not settled (`u`,
 *   an exported document: chunked, decision 24). Any other method, HEAD included (Hono hands HEAD
 *   to GET routes), is 405 before the ticket is opened. The ticket is the only thing in the URL:
 *   sealed, it names nothing in clear.
 * - `POST /versions` `{ jobId, path }` → `{ name, versions: VersionView[], incomplete? }`, newest
 *   first, at most 200 (`versionsOf`: the file's `file_versions` rows joined with one listing of
 *   its versions folder; `incomplete: true` when that listing stopped at its page budget, rows it
 *   did not reach being `unchecked`). A path the job could not have written (`indexPathsOf` gives
 *   no candidate) → 400 invalid_path; no remote but the job's destination is opened.
 * - `POST /versions/all` `{ jobId, cursor?, reason? }` → `{ versions, cursor? }`: a page of
 *   VERSIONS_PAGE_SIZE rows of the job's versions, newest first (by row id), each `{ segments,
 *   path, at, size, reason }`: `path` the stored destination path of the file (usable with
 *   `/download` and `/versions`), `segments` its display path inside the job's folder (one segment
 *   per name, a long name's group being one). `cursor` is the row id of the page's last row, in
 *   decimal digits. Rows only: no provider call.
 *
 * Every route gets its provider from `withRemote` / `openRemote` (src/api/remotes.ts): built by
 * providerFor, read-only, errors mapped by `listError`, closed before the handler returns; the
 * download GET closes it when its body ends, fails or is cancelled (`whenDone`), or at once when
 * anything fails before the response. Nothing here logs.
 *
 * Names (spec 2026-11-17 §5.2.3): a listing and a breadcrumb show each name through a `NameShow`:
 * a name shown as stored through the browsed remote's codec display, a decrypted name
 * (in a job that encrypts names) through the job's source remote's codec display. `storedName`,
 * `stored` and `path` stay standard. Download file names are unchanged.
 */
import { Hono, type Context } from "hono";
import { audit } from "../db/audit.js";
import { getJob, type Job } from "../db/jobs.js";
import { JOB_REMOTE_TYPE_UNKNOWN_MESSAGE, getRemoteRow, isUnreadable, loadRemote, refuseUnknownType } from "../db/remotes.js";
import { versionsAfter, type VersionReason } from "../db/versions.js";
import {
  BROWSE_PAGE_SIZE,
  MAX_DOWNLOAD_BYTES,
  TICKET_TTL_MS,
  contentDisposition,
  displayPath,
  downloadName,
  downloadVerdict,
  indexPathsOf,
  inEncryptingJob,
  inspectPath,
  listFolder,
  notAFileOfTheJob,
  offerDownload,
  openDownload,
  openTicket,
  sealTicket,
  storedShow,
  tooLargeToDownload,
  versionsOf,
  whenDone,
  type BrowseEntry,
  type DisplaySegment,
  type ListedUnsupported,
  type NameShow,
  type Ticket,
} from "../engine/browse.js";
import { isReservedVersionsName, versionPathFor } from "../engine/versions.js";
import type { AppEnv, Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { nameCodecOf, type RemoteConfig } from "../providers/registry.js";
import { PreconditionFailed } from "../providers/types.js";
import { getAppKeys } from "../secrets.js";
import { decodeCursor, encodeCursor, normalizeRelPath, openRemote, readStringFields, withRemote } from "./remotes.js";

/** What a browse request is about: the remote to open, the folder it is rooted at, and the path. */
interface Target {
  remoteId: string;
  /** "" for a remote; the job's dstPath for a job. */
  root: string;
  path: string;
  job: Job | null;
}

/** The target is a job whose transform is "encrypt": every file it wrote is ECS1 (ruling A-I2). */
const encryptingJob = (t: Target) => t.job !== null && t.job.transform === "encrypt";

type Show = (segment: string) => string;
const asIs: Show = (segment) => segment;

/**
 * The display function of `remoteId`'s name codec (registry.ts nameCodecOf); as it is when the
 * remote has none, is gone, or its config does not open. Called for a job's remotes only: one of a
 * type this build does not know answers 409 remote_type_unknown with the job's text, unopened.
 */
async function codecDisplay(env: Env, remoteId: string): Promise<Show> {
  let remote: RemoteConfig;
  try {
    remote = await loadRemote(env.DB, await getAppKeys(env), remoteId);
  } catch (err) {
    if (isUnreadable(err) || (err instanceof ApiError && err.status === 404)) return asIs;
    if (err instanceof ApiError && err.code === "remote_type_unknown") {
      throw new ApiError(409, "remote_type_unknown", JOB_REMOTE_TYPE_UNKNOWN_MESSAGE);
    }
    throw err;
  }
  const codec = nameCodecOf(remote);
  return codec === null ? asIs : (segment) => codec.display(segment);
}

/**
 * How a decrypted name is shown: in a job that encrypts names the plaintext is a standard name of
 * the job's source, so through the source remote's codec display; as it is otherwise (remote
 * scope, plain names, a decrypt job).
 */
async function decryptedShow(env: Env, job: Job | null): Promise<Show> {
  if (job === null || job.transform !== "encrypt" || !job.encryptNames) return asIs;
  return codecDisplay(env, job.srcRemoteId);
}

const insideFolder = (root: string, path: string) => root === "" || path === root || path.startsWith(`${root}/`);
const lastSegment = (path: string) => path.slice(path.lastIndexOf("/") + 1);

async function targetOf(
  c: Context<AppEnv>,
  body: { remoteId?: string; jobId?: string; path?: string },
): Promise<Target> {
  const { remoteId, jobId } = body;
  if ((remoteId === undefined) === (jobId === undefined)) {
    throw new ApiError(400, "invalid_request", "send exactly one of remoteId and jobId");
  }
  if (body.path === undefined) throw new ApiError(400, "invalid_request", "path is required");
  const path = normalizeRelPath(body.path);
  if (remoteId !== undefined) return { remoteId, root: "", path, job: null };
  const job = await getJob(c.env.DB, jobId!);
  if (job === null) throw new ApiError(404, "not_found", "job not found");
  if (!insideFolder(job.dstPath, path)) {
    throw new ApiError(400, "invalid_path", "path is not inside the job's destination folder");
  }
  // A destination of a type this build does not know: the job's text, before anything is opened.
  const dst = await getRemoteRow(c.env.DB, job.dstRemoteId);
  if (dst !== null) refuseUnknownType(dst, JOB_REMOTE_TYPE_UNKNOWN_MESSAGE);
  return { remoteId: job.dstRemoteId, root: job.dstPath, path, job };
}

type FieldKind = "string" | "boolean" | "integer";
type FieldValue<K extends FieldKind> = K extends "string" ? string : K extends "boolean" ? boolean : number;

/**
 * Like `readStringFields`, for bodies that also hold a boolean or a number: a JSON object holding
 * only the fields of `spec`, each of its kind ("integer": a safe integer). Anything else → 400
 * invalid_request.
 */
async function readFields<S extends Record<string, FieldKind>>(
  c: Context<AppEnv>,
  spec: S,
): Promise<{ [F in keyof S]?: FieldValue<S[F]> }> {
  const invalid = (message: string) => new ApiError(400, "invalid_request", message);
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    body = undefined;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw invalid("request body must be a JSON object");
  const kinds: Record<string, FieldKind> = spec;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    const kind = Object.hasOwn(kinds, k) ? kinds[k] : undefined;
    if (kind === undefined) throw invalid("request body has an unknown field");
    const ok = kind === "integer" ? typeof v === "number" && Number.isSafeInteger(v) : typeof v === kind;
    if (!ok) throw invalid(`${k} must be ${kind === "integer" ? "an" : "a"} ${kind}`);
    out[k] = v;
  }
  return out as { [F in keyof S]?: FieldValue<S[F]> };
}

function methodNotAllowed(c: Context<AppEnv>): Response {
  return c.json({ error: { code: "method_not_allowed", message: "use GET" } }, 405, { Allow: "GET" });
}

/** Keeps the Worker alive until `p` settles (no execution context in a bare `app.fetch`: nothing to do). */
function keepAlive(c: Context<AppEnv>, p: Promise<unknown>): void {
  try {
    c.executionCtx.waitUntil(p);
  } catch {
    // Without an execution context the response is consumed in the same invocation.
  }
}

/** The latest time a version stamp can name (9999-12-31T23:59:59.999Z): later ones are not 19 characters. */
const MAX_VERSION_AT = 253_402_300_799_999;
/** Rows per page of `POST /versions/all`. */
export const VERSIONS_PAGE_SIZE = 100;
const ROW_CURSOR = /^[1-9][0-9]{0,15}$/;
const REASONS: readonly VersionReason[] = ["replaced", "deleted"];

/** One row of `POST /versions/all`. */
interface VersionRow {
  segments: DisplaySegment[];
  path: string;
  at: number;
  size: number;
  reason: VersionReason;
}

/** `path` relative to the job's folder (a row of another destination folder: the whole path). */
function relToJob(job: Job, path: string): string {
  if (job.dstPath === "") return path;
  return path.startsWith(`${job.dstPath}/`) ? path.slice(job.dstPath.length + 1) : path;
}

/** The widest a number field of a ticket can be: a ticket this long is as long as one can get for its path. */
const WIDEST = Number.MAX_SAFE_INTEGER;

interface DownloadAnswer {
  ticket: string;
  /** The file name the GET will offer (display name). */
  name: string;
  /** Bytes the GET will send (an estimate when `exported`). */
  size: number;
  decrypted: boolean;
  exported: boolean;
}

interface ListAnswer {
  root: string;
  segments: DisplaySegment[];
  entries: BrowseEntry[];
  cursor?: string;
  unsupported?: ListedUnsupported[];
}

export const browse = new Hono<AppEnv>()
  .post("/list", async (c) => {
    const body = await readStringFields(c, ["remoteId", "jobId", "path", "cursor"] as const);
    const t = await targetOf(c, body);
    const cursor = decodeCursor(body.cursor);
    const { subkeys } = await getAppKeys(c.env);
    const decrypted = await decryptedShow(c.env, t.job);
    const { page, show } = await withRemote(c.env, t.remoteId, async (p) => {
      const names: NameShow = { stored: storedShow(p.names), decrypted };
      return { page: await listFolder(p, subkeys, t.path, cursor, BROWSE_PAGE_SIZE, names), show: names };
    });
    // A job's own versions folder (and any name a server may fold to it) sits at its root only.
    const atJobRoot = t.job !== null && t.path === t.root;
    const out: ListAnswer = {
      root: t.root,
      segments: await displayPath(subkeys, t.path, show, t.root),
      entries: atJobRoot ? page.entries.filter((e) => !e.reserved) : page.entries,
    };
    if (page.next !== undefined) out.cursor = encodeCursor(page.next);
    const unsupported = atJobRoot
      ? page.unsupported?.filter((u) => !isReservedVersionsName(lastSegment(u.path)))
      : page.unsupported;
    if (unsupported !== undefined && unsupported.length > 0) out.unsupported = unsupported;
    return c.json(out);
  })

  .post("/inspect", async (c) => {
    const body = await readStringFields(c, ["remoteId", "jobId", "path"] as const);
    const t = await targetOf(c, body);
    // The remote's root is no item: providers answer a stat of "" differently.
    if (t.path === "") throw new ApiError(400, "invalid_path", "path must name a file or folder");
    const { subkeys } = await getAppKeys(c.env);
    const found = await withRemote(c.env, t.remoteId, (p) => inspectPath(p, subkeys, t.path));
    if (found === null) throw new ApiError(404, "not_found", "not found on the remote");
    const seen = encryptingJob(t) ? inEncryptingJob(found) : found;
    return c.json({ ...seen, ...downloadVerdict(seen) });
  })

  .post("/download", async (c) => {
    const body = await readFields(c, {
      remoteId: "string",
      jobId: "string",
      path: "string",
      versionAt: "integer",
      asStored: "boolean",
    } as const);
    const t = await targetOf(c, body);
    if (t.path === "") throw new ApiError(400, "invalid_path", "path must name a file");
    const keys = await getAppKeys(c.env);
    let objectPath = t.path;
    let kind: Ticket["k"] = "file";
    if (body.versionAt !== undefined) {
      if (t.job === null) throw new ApiError(400, "invalid_request", "versionAt needs jobId");
      if (body.versionAt < 0 || body.versionAt > MAX_VERSION_AT) {
        throw new ApiError(400, "invalid_request", "versionAt is not a time a version can have");
      }
      // Only a file the job could have written has versions, and only in the job's own folder.
      if ((await indexPathsOf(t.job, keys.subkeys, t.path)).length === 0) throw notAFileOfTheJob();
      objectPath = versionPathFor(t.job, t.path, body.versionAt);
      kind = "version";
    }
    const bound = { r: t.remoteId, p: objectPath, k: kind, a: c.var.actor, e: Date.now() + TICKET_TTL_MS };
    const asStored = body.asStored === true;
    // A path too long for a ticket even with no validator is refused before the remote is opened;
    // one that only its validator pushes over is refused by the real seal below.
    await sealTicket(keys.sessionKey, { ...bound, s: WIDEST, v: null, d: false, ps: WIDEST, u: false, st: asStored });
    // The provider is closed before the answer: the GET builds its own.
    const offer = await withRemote(c.env, t.remoteId, (p) =>
      offerDownload(p, keys.subkeys, bound.p, { asStored, kind, encryptingJob: encryptingJob(t) }),
    );
    const ticket = await sealTicket(keys.sessionKey, { ...bound, ...offer });
    await audit(c.env.DB, c.var.actor, "browse.download", t.remoteId);
    const answer: DownloadAnswer = {
      ticket,
      name: await downloadName(keys.subkeys, { ...bound, st: offer.st }),
      size: offer.ps,
      decrypted: offer.d,
      exported: offer.u,
    };
    return c.json(answer);
  })

  .get("/download/:ticket", async (c) => {
    // Hono hands HEAD to GET routes: only a real GET opens a ticket, and nothing else is read.
    if (c.req.method !== "GET") return methodNotAllowed(c);
    const keys = await getAppKeys(c.env);
    // The parameter is the sealed ticket, never a path (it names nothing in clear).
    const t: Ticket = await openTicket(keys.sessionKey, c.req.param("ticket"), Date.now(), c.var.actor);
    // The ticket's own number, already checked when the ticket was made: nothing is stat-ed again
    // here (final review A, M-7). The limit still holds for what is sent: `openDownload` refuses a
    // body longer than `t.ps`, and an exported document is cut at MAX_DOWNLOAD_BYTES.
    if (t.ps > MAX_DOWNLOAD_BYTES) throw tooLargeToDownload(t.k);
    const name = await downloadName(keys.subkeys, t);
    const open = await openRemote(c.env, t.r);
    let stream: ReadableStream<Uint8Array>;
    try {
      stream = await openDownload(open.provider, keys.subkeys, t);
    } catch (err) {
      await open.close();
      if (err instanceof PreconditionFailed) {
        throw new ApiError(409, "changed", "the file changed since the download started — start it again");
      }
      throw open.fail(err);
    }
    let settled!: () => void;
    const closed = new Promise<void>((resolve) => (settled = resolve));
    const body = whenDone(stream, async () => {
      await open.close();
      settled();
    });
    keepAlive(c, closed);
    const headers = { "Content-Type": "application/octet-stream", "Content-Disposition": contentDisposition(name) };
    try {
      // An exported document's size is settled only as it is read: sent chunked (decision 24).
      if (t.u) return new Response(body, { status: 200, headers });
      // FixedLengthStream gives the body its known length and enforces it: a body that fails ends
      // short, so the browser reports a failed download (the pipe's rejection is that failure:
      // caught). The runtime attaches that length only when it serialises the response, so the
      // header is also set explicitly, with the same value, for whoever reads the Response
      // in-process (controller ruling, Task 6 fix round 2).
      const sized = new FixedLengthStream(t.ps);
      body.pipeTo(sized.writable).catch(() => undefined);
      return new Response(sized.readable, { status: 200, headers: { ...headers, "Content-Length": String(t.ps) } });
    } catch (err) {
      await body.cancel().catch(() => undefined);
      throw err;
    }
  })
  .all("/download/:ticket", (c) => methodNotAllowed(c))

  .post("/versions", async (c) => {
    const body = await readStringFields(c, ["jobId", "path"] as const);
    if (body.jobId === undefined) throw new ApiError(400, "invalid_request", "jobId is required");
    const t = await targetOf(c, body);
    const job = t.job!;
    const { subkeys } = await getAppKeys(c.env);
    // Refused before the remote is opened.
    if ((await indexPathsOf(job, subkeys, t.path)).length === 0) throw notAFileOfTheJob();
    const decrypted = await decryptedShow(c.env, job);
    const { found, show } = await withRemote(c.env, t.remoteId, async (p) => {
      const names: NameShow = { stored: storedShow(p.names), decrypted };
      return { found: await versionsOf(p, c.env.DB, job, subkeys, t.path), show: names };
    });
    // Grouped below the job's folder, as the job wrote its names: the last segment is the file's name.
    const segments = await displayPath(subkeys, t.path, show, t.root);
    return c.json({ name: segments.at(-1)!.name, versions: found.versions, ...(found.incomplete ? { incomplete: true } : {}) });
  })

  .post("/versions/all", async (c) => {
    const body = await readStringFields(c, ["jobId", "cursor", "reason"] as const);
    if (body.jobId === undefined) throw new ApiError(400, "invalid_request", "jobId is required");
    const reason = body.reason;
    if (reason !== undefined && !(REASONS as readonly string[]).includes(reason)) {
      throw new ApiError(400, "invalid_request", "reason must be deleted or replaced");
    }
    let after = 0;
    if (body.cursor !== undefined && body.cursor !== "") {
      if (!ROW_CURSOR.test(body.cursor) || !Number.isSafeInteger(Number(body.cursor))) {
        throw new ApiError(400, "invalid_cursor", "cursor is not valid");
      }
      after = Number(body.cursor);
    }
    const job = await getJob(c.env.DB, body.jobId);
    if (job === null) throw new ApiError(404, "not_found", "job not found");
    const { subkeys } = await getAppKeys(c.env);
    const rows = await versionsAfter(c.env.DB, job.id, after, VERSIONS_PAGE_SIZE + 1, {
      newestFirst: true,
      ...(reason === undefined ? {} : { reason: reason as VersionReason }),
    });
    const page = rows.slice(0, VERSIONS_PAGE_SIZE);
    // No provider is opened here: the destination's codec comes from its stored config.
    const show: NameShow =
      page.length === 0
        ? { stored: asIs, decrypted: asIs }
        : { stored: await codecDisplay(c.env, job.dstRemoteId), decrypted: await decryptedShow(c.env, job) };
    const versions: VersionRow[] = await Promise.all(
      page.map(async (r) => ({
        // Relative to the job's folder, root "": every long name in it is one segment.
        segments: await displayPath(subkeys, relToJob(job, r.dstPath), show),
        path: r.dstPath,
        at: r.createdAt,
        size: r.size,
        reason: r.reason,
      })),
    );
    const out: { versions: VersionRow[]; cursor?: string } = { versions };
    if (rows.length > VERSIONS_PAGE_SIZE) out.cursor = String(page.at(-1)!.id);
    return c.json(out);
  });
