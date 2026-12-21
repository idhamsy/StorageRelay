/**
 * /api/runs: run progress (`?kind=transfer|verify` to list one kind), the files of a run
 * (optionally filtered by `status` and `action`), and cancellation. Runs are started by
 * `POST /api/jobs/:id/run` and `POST /api/jobs/:id/verify` (and the scheduler) through `startRun`.
 * The items of a verify run are its findings (`verify_findings`), in the same shape as a transfer
 * run's items: `action: "verify"`, `status` "failed" (damaged) or "skipped" (not verified), the
 * fixed sentence of its code as `error`, and `versionAt`.
 *
 * `GET /:id` also answers `itemsTrimmed` (history trim, 2026-11-28): true on a finished transfer
 * run older than its job's newest KEEP_FULL_RUNS transfer runs, whose skipped and unreached items
 * the retention cleanup drops (db/retention.ts); its figures still count them. Only `GET /:id`
 * carries it (one small query; none while the run is active): the run list and the cancel answer
 * do not.
 *
 * Unchanged files are never listed by `GET /:id/items`, on any run (plan 2026-12-02 "fewer D1
 * writes"): the scan counts a file it finds unchanged on the run (`filesUnchanged`, also in
 * `filesSkipped`) and stores no item for it. A run scanned before that change still lists its
 * unchanged files (action `skip`) while it is one of the job's newest KEEP_FULL_RUNS. Every run
 * view answers `filesUnchanged`; the scan's sentinel mirror state is answered as null (`view`).
 */
import { Hono } from "hono";
import { START_FAILED } from "../../shared/run-errors.js";
import { ITEM_ACTIONS, ITEM_STATUSES, listItemsPage, type ItemAction, type ItemStatus, type RunItem } from "../db/items.js";
import { itemsTrimmed } from "../db/retention.js";
import {
  MIRROR_SETTLED,
  RUN_KINDS,
  cancelRun,
  createRun,
  getRun,
  listRuns,
  percentOf,
  setStatus,
  setWorkflowInstance,
  workflowEnded,
  type Run,
  type RunKind,
  type TriggeredBy,
  type VerifyMode,
} from "../db/runs.js";
import { listFindings, type Finding } from "../db/verify.js";
import { FINDING_TEXT, NOT_VERIFIED, type FindingCode } from "../engine/verify.js";
import type { AppEnv, Env } from "../env.js";
import { ApiError } from "../http/errors.js";

/** Most items one `GET /:id/items` page returns. */
export const ITEMS_PAGE_SIZE = 200;
const DEFAULT_RUNS_LIMIT = 50;
const MAX_RUNS_LIMIT = 200;

/**
 * Starts a run of `jobId`: inserts the `queued` run (409 run_active if the job already has an
 * active one, in which case no Workflow is created), then creates its Workflow instance, whose
 * id is the run id. If the Workflow cannot be created the run is marked failed and the call
 * throws ApiError(500, "run_start_failed"). `opts.allowLargeDelete` (Run now only, never the
 * scheduler), with `opts.approvedCount` (the count the user confirmed), approves that count when
 * the job's latest finished run skipped exactly that many deletions as too many (else 409
 * nothing_to_approve, before any Workflow is created): the run's mirror phase may then exceed
 * the deletion threshold by at most that many deletions. `opts.verify` starts a verify run
 * (Plan 3D) of that depth instead, with or without the previous versions.
 */
export async function startRun(
  env: Env,
  jobId: string,
  actor: string,
  triggeredBy: TriggeredBy = "manual",
  opts: { allowLargeDelete?: boolean; approvedCount?: number; verify?: { mode: VerifyMode; versions: boolean } } = {},
): Promise<Run> {
  const run = await createRun(env.DB, jobId, actor, triggeredBy, opts);
  let instanceId: string;
  try {
    const instance = await env.TRANSFER_RUN.create({ id: run.id, params: { runId: run.id } });
    instanceId = instance.id;
  } catch (err) {
    // The class only: the message is the runtime's and may carry internal details.
    console.error(`run ${run.id}: workflow create failed:`, err instanceof Error ? err.name : typeof err);
    await setStatus(env.DB, run.id, "failed", START_FAILED);
    throw new ApiError(500, "run_start_failed", `${START_FAILED} — try again`);
  }
  await setWorkflowInstance(env.DB, run.id, instanceId);
  return { ...run, workflowInstanceId: instanceId };
}

/**
 * A run as the API shows it: never its verify position (`verifyState`); the scan's sentinel
 * mirror state (MIRROR_SETTLED: no decision made yet) as null, so the web reads it as before.
 */
const view = (run: Run) => {
  const { verifyState: _verifyState, ...shown } = run;
  return { ...shown, mirrorState: run.mirrorState === MIRROR_SETTLED ? null : run.mirrorState, percent: percentOf(run) };
};

/** One item as the API shows it: no validator, upload session or in-flight part. */
const itemView = (i: RunItem) => ({
  path: i.path,
  size: i.size,
  mtime: i.mtime,
  action: i.action,
  status: i.status,
  dstPath: i.dstPath,
  partsTotal: i.partsTotal,
  partsDone: i.partsDone,
  error: i.error,
  attempts: i.attempts,
});

function limitParam(raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n < 1 || n > max) {
    throw new ApiError(400, "invalid_limit", `limit must be an integer from 1 to ${max}`);
  }
  return n;
}

const invalidCursor = () => new ApiError(400, "invalid_cursor", "cursor is not valid");

/** The action of a verify run's items (its findings); never stored in `run_items`. */
const VERIFY_ACTION = "verify";
const ACTIONS: readonly string[] = [...ITEM_ACTIONS, VERIFY_ACTION];

/** One finding as an item: the transfer item's shape, its code as the fixed sentence (never a path of the storage). */
function findingView(f: Finding) {
  const known = Object.hasOwn(FINDING_TEXT, f.code);
  const notVerified = NOT_VERIFIED.includes(f.code as FindingCode);
  return {
    path: f.path,
    size: f.size,
    mtime: null,
    action: VERIFY_ACTION,
    status: notVerified ? ("skipped" as const) : ("failed" as const),
    dstPath: null,
    partsTotal: 0,
    partsDone: 0,
    error: known ? FINDING_TEXT[f.code as FindingCode] : "a problem was found",
    attempts: 0,
    versionAt: f.versionAt,
  };
}

/** Whether `rowId` is a finding of `runId` (a findings cursor must name a row of its own run). */
async function isFindingOf(db: D1Database, runId: string, rowId: number): Promise<boolean> {
  const row = await db.prepare("SELECT 1 AS one FROM verify_findings WHERE rowid = ? AND run_id = ?").bind(rowId, runId).first();
  return row !== null;
}

type ItemsBody = { items: (ReturnType<typeof itemView> | ReturnType<typeof findingView>)[]; cursor?: string };

/**
 * A verify run's page of findings, by `verify_findings` row id. `status` failed → the damaged
 * ones, skipped → the not verified ones, any other status, or an action other than verify → none.
 */
async function findingsPage(
  db: D1Database,
  runId: string,
  q: { status: ItemStatus | undefined; action: string | undefined; afterId: number | undefined; limit: number },
): Promise<ItemsBody> {
  if (q.afterId !== undefined && !(await isFindingOf(db, runId, q.afterId))) throw invalidCursor();
  if (q.action !== undefined && q.action !== VERIFY_ACTION) return { items: [] };
  if (q.status !== undefined && q.status !== "failed" && q.status !== "skipped") return { items: [] };
  const page = await listFindings(db, runId, {
    limit: q.limit,
    ...(q.status === undefined ? {} : { notVerified: q.status === "skipped" }),
    ...(q.afterId === undefined ? {} : { afterId: q.afterId }),
  });
  const body: ItemsBody = { items: page.items.map(findingView) };
  if (page.nextId !== undefined) body.cursor = String(page.nextId);
  return body;
}

/**
 * An item cursor is the row id of the previous page's last item, in 1 to 16 decimal digits (no
 * path ever travels in the URL, decision 19); absent or empty → the first page.
 */
function parseCursor(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (!/^[0-9]{1,16}$/.test(raw)) throw invalidCursor();
  const id = Number(raw);
  if (!Number.isSafeInteger(id)) throw invalidCursor();
  return id;
}

async function mustGetRun(db: D1Database, id: string): Promise<Run> {
  const run = await getRun(db, id);
  if (run === null) throw new ApiError(404, "not_found", "run not found");
  return run;
}

export const runs = new Hono<AppEnv>()
  .get("/", async (c) => {
    const jobId = c.req.query("jobId");
    const limit = limitParam(c.req.query("limit"), DEFAULT_RUNS_LIMIT, MAX_RUNS_LIMIT);
    const rawKind = c.req.query("kind");
    let kind: RunKind | undefined;
    if (rawKind !== undefined && rawKind !== "") {
      if (!(RUN_KINDS as readonly string[]).includes(rawKind)) {
        throw new ApiError(400, "invalid_kind", `kind must be one of ${RUN_KINDS.join(", ")}`);
      }
      kind = rawKind as RunKind;
    }
    const list = await listRuns(c.env.DB, jobId === undefined || jobId === "" ? null : jobId, limit, kind);
    return c.json(list.map(view));
  })

  // `itemsTrimmed` costs no query while the run is active, so the run page's 2 s polling is unchanged.
  .get("/:id", async (c) => {
    const run = await mustGetRun(c.env.DB, c.req.param("id"));
    return c.json({ ...view(run), itemsTrimmed: await itemsTrimmed(c.env.DB, run) });
  })

  /*
   * On a run with `itemsTrimmed`, items with status `pending`, and `skipped` items of action
   * `skip`, are no longer listed; a cursor that names such a dropped row answers 400
   * invalid_cursor, as for any row that is gone.
   */
  .get("/:id/items", async (c) => {
    const id = c.req.param("id");
    const rawStatus = c.req.query("status");
    let status: ItemStatus | undefined;
    if (rawStatus !== undefined && rawStatus !== "") {
      if (!(ITEM_STATUSES as readonly string[]).includes(rawStatus)) {
        throw new ApiError(400, "invalid_status", `status must be one of ${ITEM_STATUSES.join(", ")}`);
      }
      status = rawStatus as ItemStatus;
    }
    const rawAction = c.req.query("action");
    let action: string | undefined;
    if (rawAction !== undefined && rawAction !== "") {
      if (!ACTIONS.includes(rawAction)) {
        throw new ApiError(400, "invalid_action", `action must be one of ${ACTIONS.join(", ")}`);
      }
      action = rawAction;
    }
    const afterId = parseCursor(c.req.query("cursor"));
    const limit = limitParam(c.req.query("limit"), ITEMS_PAGE_SIZE, ITEMS_PAGE_SIZE);
    const run = await mustGetRun(c.env.DB, id);
    // The table follows the run's kind; both cursors are row ids of that table, of this run.
    if (run.kind === "verify") return c.json(await findingsPage(c.env.DB, id, { status, action, afterId, limit }));
    const page = await listItemsPage(c.env.DB, id, {
      limit,
      ...(status === undefined ? {} : { status }),
      ...(action === undefined || action === VERIFY_ACTION ? {} : { action: action as ItemAction }),
      ...(afterId === undefined ? {} : { afterId }),
    });
    // The row is not in this run (another run's cursor, a pruned row, an old path cursor).
    if (page === null) throw invalidCursor();
    // A transfer run has no verify items (its cursor was still checked above).
    if (action === VERIFY_ACTION) return c.json({ items: [] } satisfies ItemsBody);
    const body: ItemsBody = { items: page.items.map(itemView) };
    if (page.nextId !== undefined) body.cursor = String(page.nextId);
    return c.json(body);
  })

  .post("/:id/cancel", async (c) => {
    const run = await cancelRun(c.env.DB, c.req.param("id"), c.var.actor, (r) => workflowEnded(c.env.TRANSFER_RUN, r));
    return c.json(view(run));
  });
