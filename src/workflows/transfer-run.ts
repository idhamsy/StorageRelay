/**
 * The Workflow that executes one run: scan → plan → transfer → finalize, one Workflow step per
 * unit of work, all state in D1.
 *
 * Steps, in order (every one with STEP_CONFIG):
 * - `start` (queued → scanning; a continuation instance runs `resume` instead and picks up the
 *   phase the run is in), then on the first instance `janitor` (best effort: cleans up after the
 *   job's earlier runs that ended without their engine, see `cleanUpDeadRuns`; only a connect
 *   failure no retry can fix ends the run there), `scan:<i>` until
 *   the scan is done (a file the plan's rule finds unchanged gets no item: the scan marks its
 *   index entry and counts it, `settleFor`; on a job whose names can clash only when its entry
 *   stores its clash key and no other entry shares it; plan 2026-12-02 "fewer D1 writes"), `plan-start` (→ planning, which also credits those files' bytes),
 *   `plan:<i>` until every item is planned (each plans up to PLAN_PAGES_PER_STEP pages of 500
 *   items while its pages ask the destination nothing per file, `planPages`), `dst-check` (the
 *   run's access check, `checkDestination`: one `checkAccess` of the destination when the plan
 *   left nothing to copy (mirror deletions are planned after it), so a refused access is reported by a run with nothing to
 *   do too; a refusal ends the run "destination refused access — reconnect the remote", anything
 *   else lets it go on), `transfer-start` (→ transferring; then, on a destination with
 *   `refusesOverwrite` (WebDAV) and a run with a whole-file copy left to make, the probe in the
 *   job's destination folder: its answer `moveF` lets this instance's batch steps move a new
 *   file with Overwrite: F and without asking for its target first, `moveRefusesExisting`; plan
 *   2026-12-18, S3. A result without `moveF`, one persisted by an older build included, is false.
 *   The probe never fails the step. A continuation instance runs `transfer-start`, and so the
 *   probe, again);
 * - `batch:<i>`: each attempt draws a claim (8 random hex) and claims (status `active`, `claim`
 *   its own) up to 50 pending whole-file copy items, or fewer adding up to at most 1 GiB (always
 *   at least one), never two with the same temp name nor (with atomic moves) a file and a file
 *   under a folder of the same path, and runs `transferWhole` on them under its claim. A step's
 *   first try (the Workflow's attempt 1 and the platform's `ctx.attempt` 1) that took no item over
 *   is wide (`smallWidthFor`): its files of at most 4 MiB (SMALL_FILE_BYTES) run first, up to the
 *   smaller of the source's `smallReads` and the destination's `smallWrites` (1..6) at once, each
 *   read whole into memory before it is written; then the larger files, `job.concurrency` at a
 *   time, streamed. A job with `concurrency` 1, and a first try in an instance turned narrow
 *   (below), runs all its files `job.concurrency` at a time, streamed, as before. A retry of
 *   either kind, and an attempt that took items over, runs them one at a time, streamed
 *   (`fileWidthFor`: the attempt before it may still be running and holding memory); once
 *   RETRY_START_MIN (30) minutes of the step are gone it starts no further file and ends, and the
 *   next batch step takes the rest over. A batch step that needed a retry of either kind (a
 *   `batch:<i>~2` ran, or the platform retried the step's first try after it died: that
 *   attempt's result says `late`) counts as retried, except a slow try's
 *   retry (`StepTooSlow`, "A file alone in its attempt" below: the step stopped the file
 *   itself; `countsAsRetried`); once 2 of an instance's last 10 batch steps were retried its
 *   later batch steps are narrow too, until 10 batch steps in a row were clean (`narrowAfter`,
 *   plan R21 revision 4). The flags come from step results
 *   only (`attempts`' `onRetry`), so a replay decides the same (a result persisted without `late`
 *   counts as before), and a continuation instance starts with none. Items a failed attempt left
 *   `active` are taken over by the retry before anything new is claimed: the temp of the claim
 *   the row holds is deleted, then the claim moves to the retry where the row still holds the
 *   claim read. Only the items whose claim or takeover changed their row are transferred by the
 *   attempt (see "The batch fence");
 * - per multipart item (an item over the job's part size on a destination with multipart, or
 *   any item that already has an upload session): `parts-next:<j>` picks it (by path, an item
 *   with a session first) and returns its `hash` (first 12 hex of SHA-256 of its path) and
 *   restart generation g, then `parts-begin:<hash>:g<g>`, `part:<hash>:g<g>:<k>` for every
 *   k, `parts-finish:<hash>:g<g>`. A part that answers "restarted" (the file started over under
 *   a fresh plan) starts generation g+1, recorded in `run_items.attempts` so a continuation
 *   resumes the count. The item's restart cap (`restartCap`) is MAX_RESTARTS_NO_RESEAL (10) when
 *   its snapshot has a validator that may not be sealed again (a source without an atomic
 *   conditional read, or a validator that is not a content MD5: every retried part restarts it),
 *   MAX_RESTARTS (3) otherwise; `parts-next` and `parts-begin` return it, and the part step
 *   decides it from the row it read. Generation cap is the last: there a restart instead fails
 *   the item UPLOAD_KEPT_RESTARTING, aborting its upload without beginning another;
 * - the mirror phase, still under the status `transferring` (`runs.status` has no value of its
 *   own for it): `mirror-check` → `{ next }` (the guards of src/engine/mirror.ts; "none" ends
 *   the phase, "delete" resumes a decision already `go`), `mirror-plan:<i>` until done (the
 *   cursor is the index row id the previous step returned; a page not done whose cursor did not
 *   grow fails the run, so the decision never sees part of the plan), `mirror-decide` → `{ go }`,
 *   `mirror-delete:<i>` until done (20 deletions a step). Every one is a core step: a run that
 *   cannot say what it deleted stops (`failed`);
 * - `sweep:<i>` (→ finalizing): deletes, best effort, the temp name every failed or still-active
 *   copy item may have left on a destination with atomic moves, named by the claim the row holds
 *   (a failed item keeps its claim; the run-id name for an item without one);
 * - `prune-mark` → `{ pending }` (versions past the job's limits marked expired), then
 *   `prune:<i>` while the previous step answered `more` (the cursor is the version row id it
 *   returned; never restarted from the first row within an instance, since rows pruning keeps
 *   stay expired). Best effort, like the sweep: a failure ends pruning for this run, the rows
 *   wait for the next run; only a connect failure no retry can fix (a changed host key, a
 *   refused login) fails the run, as in every other phase;
 * - `finalize`: anything still unfinished fails (an item that still holds an upload session
 *   through `failItem`: its upload aborted, best effort; its session dropped, or kept for the
 *   next run's janitor when the abort could not reach the storage), `scan_queue` rows are deleted,
 *   and the run ends `succeeded`, or with failed items `failed` (strict job) /
 *   `succeeded_with_errors`. Timed like `scan:<i>`, `plan:<i>` and `batch:<i>`
 *   (src/engine/timing.ts): its result carries `t`, with the rows it wrote (`d1.written`).
 *
 * A verify run (`runs.kind = 'verify'`, Plan 3D) takes a second flow, chosen by the `kind` the
 * `start` (or `resume`) step answers: `start` (queued → transferring), `verify-start`,
 * `verify:<i>` until done, `verify-finish` (→ finalizing → succeeded, or succeeded_with_errors
 * when an object was damaged or not verified). Its steps build the destination's provider only
 * (`enterVerify`: `providerFor`, tracked, `sided`, `readOnly()`), never the source's, and write
 * nothing to storage: no janitor, scan, plan, batch, mirror, sweep, cancel-sweep or pruning. A
 * cancel, a continuation and the run's failure change its status only (src/engine/verify.ts and
 * src/db/verify.ts keep its position and its findings).
 *
 * Determinism: Workflows replay `run()` on resume, so every decision taken here comes from a
 * step's return value (all small: counts, flags, a 12-hex hash, a status, a row id), never from
 * D1 or a provider directly. Progress is counted only by the engine functions, in D1; the
 * Workflow never adds counts from return values.
 *
 * Every step first reads the run: a `cancelling` run is cancelled there (every multipart upload in
 * progress is aborted, the temps of claimed items, named by their stored claims, are deleted and
 * the items go back to pending with no claim, `scan_queue` is emptied, run `cancelled`, then the
 * temps of failed items are swept by their claims), and a run that ended elsewhere or disappeared
 * is left alone. Either way the instance stops. The run's final status is only written while no
 * cancel is pending: a cancel always wins.
 *
 * A file alone in its attempt (plan sftp-big, Q8): a batch attempt that holds one item gives it
 * WHOLE_STEP_BUDGET_MIN (50) minutes from the attempt's start; a slow try is retried as
 * `{ retry: "StepTooSlow" }`, and the item fails `wholeFileTooSlow` after 2 in a run, or after
 * one on the step's last try (src/engine/transfer-whole.ts, SLOW_TRIES).
 *
 * A part that crawls (plan 2026-11-29-pcloud-api, 10.7, R26): a part step reads its clock first
 * (`wholeStepClock`, before the run is loaded), and the engine's part watch stops a part whose
 * bytes cannot arrive before the earlier of the destination's own upload deadline and the step's
 * start + PART_STEP_BUDGET_MIN (src/engine/streams.ts `partWatch`): the step answers
 * `{ retry: "SourceTooSlow" }` or `{ retry: "DestinationTooSlow" }` and is retried as any other.
 * `multipart` counts those results for its item (`onRetryCode`, from step results only); once
 * SLOW_PART_TRIES − 1 were counted, the next part try (not a step's last) passes `slowFails`, and
 * a verdict on it fails the item `partTooSlow(side)` with its upload aborted (that try's step
 * deadline is PART_STEP_BUDGET_FAIL_MIN). A slow try that is a step's last ends `{ exhausted }`
 * with its code, which `persistedItemError` reads as the same text.
 *
 * The batch fence (audit C2 M-1, plan rulings R15–R17). A step attempt that times out may keep
 * running while its retry runs the same items (the platform does not say it stops the callback).
 * So every batch attempt holds its items by its claim (`run_items.claim`, migration 0013), the
 * temp name of a whole-file upload carries the claim, and an attempt that finds an item lost (the
 * row not `active` with its claim: taken over, failed by batch-fail, put back by a cancel) stops
 * it, deletes its own temp and records nothing (src/engine/transfer-whole.ts). What this
 * guarantees: two attempts never write one temp file, so no copy mixes the bytes of two
 * attempts, and only the attempt that holds an item records anything about it. What it does not
 * (R17): the last claim check and the move are two requests, and S3, Drive and OneDrive write in
 * place, so a stale attempt can still put its own complete, authentic copy at the target after
 * the holder recorded its own, and run `keepReplaced` (versions.ts, not fenced) before it; on an
 * SFTP server without posix-rename one that dies inside the rename-aside sequence can leave the
 * target missing while the item is recorded done (a full verify finds it); and a temp whose
 * writer was superseded and died after the takeover's or a cancel's delete is named by no row and
 * reached by no sweep. Of the same class: a takeover deletes the temps of every item it read
 * before its compare-and-set moves the claim, so a stale callback that enters `batch()` late can
 * delete the temp of the attempt that holds the item; that holder's move then fails, and while it
 * still holds the claim it records a visible item failure (retried by the next run), never mixed
 * bytes. Multipart items need no claim (R16): every part and every recording is fenced by its own
 * compare-and-set.
 *
 * Failures. A step body never throws (workerd reports every rejected step callback as an uncaught
 * exception), it answers with what went wrong:
 * - `{ retry }`: a retryable provider error (Transient, RateLimited) or a D1 failure. The step
 *   runs again as `<name>~<a>` (a = 2…6) after the sleep `<name>~wait<a-1>`: 5 retries,
 *   exponential from 10 s, or the server's Retry-After when longer (capped at 10 minutes). Still
 *   failing: a batch or part step fails its unfinished items with `persistedItemError(<code>)`
 *   (engine/provider-errors.ts: LOCKED_AT_STORAGE for a lock code, `notVisibleYet` for
 *   PutNotVisibleYet / MoveNotVisibleYet, else `stillFailing`; all say the next run tries
 *   again), counted once, uploads aborted, and the run goes on; any other step
 *   ends the run `failed`.
 * - `{ fatal }`: an error no retry can fix (a missing source folder, refused credentials, a remote
 *   that no longer opens, a connect failure of `isConnectFatal` such as a changed SFTP host key,
 *   which the engine rethrows instead of failing items). The run ends `failed` at once with a
 *   fixed, actionable message (HOST_KEY_CHANGED for a changed host key; LINK_LOOP for a scan that
 *   found the source folder holding itself through a link; "source refused access …"
 *   or "destination …", naming the remote the step's result says raised it); no item fails for
 *   it. After a connect failure at the destination the run does not abort its multipart uploads
 *   (that would dial again): they stay on their items, and the next run's janitor aborts them;
 *   after one at the source they are aborted at once.
 * - `{ bug }`: anything else (TypeError, RangeError, TransferMisuse…) is a bug: never retried,
 *   logged with the run id, the step name and the error class only, and the step's items fail
 *   `internal error (<class>)` (core steps: the run fails).
 * STEP_CONFIG's own retries (the same policy) cover what a body cannot catch: a timeout, a crash.
 * Step results and stored messages carry codes or fixed texts only: never a path or key material.
 * Every step body runs in a provider scope (src/providers/scope.ts): the providers its context
 * built are closed when it settles, so no connection outlives its step.
 *
 * Continuation: after STEPS_PER_INSTANCE steps, or once the estimated subrequests (D1 and provider
 * calls, counted per step attempt from fixed conservative costs) reach SUBREQUESTS_PER_INSTANCE,
 * the instance creates `<runId>-c<n>` (creating it again is harmless), records it as the run's
 * Workflow instance and returns; the new instance resumes from D1 at the run's phase. A resumed
 * instance walks the earlier steps of its phase again (in `transferring`: `transfer-start`, a
 * batch and `parts-next` that find nothing left, then `mirror-check`), and every one of them is
 * safe to repeat. An instance continues only once it has made progress — a step that changed
 * something the next instance will not redo (scan, plan, a batch, a part sent, a mirror deletion
 * page) — so a run always moves forward, however small the budget. The mirror plan, the sweep
 * and pruning are not progress (a fresh instance starts them over from their first page): an
 * instance that resumed into one of them runs it to its end.
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NAMES_NOT_ENCRYPTED, NONE_ENCRYPTED_BY_THIS_KEY, PCLOUD_FOLDER_TOO_LARGE } from "../../shared/item-messages.js";
import { HOST_KEY_CHANGED, SOURCE_FOLDER_NOT_FOUND, VERIFY_ACCESS_REFUSED, VERIFY_NOTHING_READ, refusedAccess } from "../../shared/run-errors.js";
import { WHOLE_STEP_BUDGET_MIN } from "../../shared/whole-file-limits.js";
import { CLASH_LOOKUP_PATHS, selectItems, type RunItem } from "../db/items.js";
import { getJob, type Job } from "../db/jobs.js";
import { providerFor, typedProviderFor } from "../db/remotes.js";
import {
  TERMINAL_STATUSES,
  getRun,
  isTerminal,
  setStatus,
  setStatusStmt,
  recordWorkflowInstance,
  setWorkflowInstance,
  type Run,
  type RunKind,
  type RunStatus,
} from "../db/runs.js";
import { VERIFY_MAX_FINDINGS, parseVerifyState } from "../db/verify.js";
import {
  MIRROR_DELETE_PAGE,
  MIRROR_PLAN_PAGE,
  NOT_DELETED_SKIPPED,
  mirrorCheck,
  mirrorDecide,
  mirrorDeleteStep,
  mirrorPlanStep,
} from "../engine/mirror.js";
import { UnmappableName, clashCheckApplies, clashKeyFor, pathMapper, type PathMapper } from "../engine/paths.js";
import { DstView, PLAN_LIST_PAGES } from "../engine/dst-view.js";
import { planStep, settleEnv, settleLocally } from "../engine/plan.js";
import { persistedItemError } from "../engine/provider-errors.js";
import { LINK_LOOP, LINK_LOOP_CODE, scanStep, waveSize, type ScanSettle } from "../engine/scan.js";
import {
  DESTINATION_TOO_SLOW_CODE,
  SOURCE_TOO_SLOW_CODE,
  STEP_TOO_SLOW_CODE,
  tempPathFor,
  type PartWatchTimers,
} from "../engine/streams.js";
import {
  AUTO_PART_MAX_MIB,
  DbError,
  abortParts,
  beginParts,
  failItem,
  finishParts,
  itemPartMib,
  partThresholdBytes,
  recordedUpload,
  resealable,
  transferPart,
  type TransferPartOptions,
} from "../engine/transfer-parts.js";
import { compactTiming, currentTimer, timedDb, timedFetch, timedProvider, withStepTiming } from "../engine/timing.js";
import { UNFINISHED, transferWhole, type TransferCtx } from "../engine/transfer-whole.js";
import {
  TOO_MANY_FINDINGS,
  VERIFY_KEPT_FAILING,
  VERIFY_OBJECT_COST,
  VERIFY_QUICK_PAGE,
  isRunLevel,
  verifyStart,
  verifyStep,
  type VerifyCtx,
  type VerifyLimits,
} from "../engine/verify.js";
import { PRUNE_PAGE, markVersions, pruneVersions } from "../engine/versions.js";
import type { Env, TransferRunParams } from "../env.js";
import { ApiError } from "../http/errors.js";
import { readOnly } from "../providers/read-only.js";
import { track, withProviderScope } from "../providers/scope.js";
import { sideOf, sided } from "../providers/side.js";
import { AuthExpired, CONNECT_FATAL_CODES, ProviderError, isConnectFatal, type Capabilities, type Provider } from "../providers/types.js";
import { getAppKeys } from "../secrets.js";

const MiB = 1024 * 1024;

export const STEP_CONFIG: WorkflowStepConfig = {
  retries: { limit: 5, delay: "10 seconds", backoff: "exponential" },
  timeout: "1 hour",
};

/** Steps one instance runs before the run continues in a fresh one (the platform allows 25,000). */
export const STEPS_PER_INSTANCE = 9000;
/**
 * Estimated subrequests one instance makes before the run continues in a fresh one. Subrequests
 * (D1 calls included) are limited per Workflow instance; wrangler.jsonc raises it to 10,000,000.
 */
export const SUBREQUESTS_PER_INSTANCE = 8_000_000;
/** Restarts a multipart file may take; at the next one the item fails. */
export const MAX_RESTARTS = 3;
/**
 * The same for an item whose snapshot has a validator that may not be sealed again (a source
 * without an atomic conditional read, or a validator that is not a content MD5): every retried part
 * restarts it, so it gets more restarts (the owner's ruling, 2026-11-15).
 */
export const MAX_RESTARTS_NO_RESEAL = 10;
/** The last generation of `item` read from a source with `caps`. */
export function restartCap(caps: Capabilities, item: Pick<RunItem, "validator">): number {
  return item.validator !== null && !resealable(caps, item.validator) ? MAX_RESTARTS_NO_RESEAL : MAX_RESTARTS;
}
/**
 * The restart cap a `parts-next` or `parts-begin` result carries, or `fallback` for a result
 * persisted by a version that did not return one (replayed across an upgrade).
 */
export function capOf(result: { [key: string]: unknown }, fallback: number): number {
  return typeof result.cap === "number" ? result.cap : fallback;
}
export const UPLOAD_KEPT_RESTARTING = "upload kept restarting (source changed, or a part retry could not be proven safe)";
/**
 * Slow tries of one multipart item in a run (a part the watch stopped, `SourceTooSlow` or
 * `DestinationTooSlow`; plan 2026-11-29-pcloud-api, 10.7, R26, the owner's OQ-8): the last of
 * them fails the item `partTooSlow(side)` (`slowFails`). Counted from step results, across the
 * item's parts and generations, as its restart cap is.
 */
export const SLOW_PART_TRIES = 3;
/** The run's error for a host key that is not the pinned one: shared with the web UI, which explains it. */
export { HOST_KEY_CHANGED };
/** The other fixed run errors this module stores (shared/run-errors.ts, which the failure email reads too). */
export { SOURCE_FOLDER_NOT_FOUND, VERIFY_ACCESS_REFUSED, VERIFY_NOTHING_READ };
/** Error of an item still unfinished when the run finalizes (should not happen). */
const NOT_TRANSFERRED = "not transferred";

/** Retries of a step whose body failed (the brief's STEP_CONFIG policy: 5, exponential from 10 s). */
export const RETRIES = 5;
const RETRY_BASE_MS = 10_000;
const MAX_RETRY_AFTER_MS = 10 * 60_000;

const SCAN_BUDGET = { maxEntries: 2000 };
const PLAN_BUDGET = { maxItems: 500 };
const BATCH_FILES = 50;
const BATCH_BYTES = 1024 * MiB;
/**
 * Minutes from its start after which a batch attempt that copies one file at a time because it is
 * a retry or a takeover starts no further file (v0.1.1): half of STEP_CONFIG's hour. It then ends
 * as a finished step; the files it left stay `active` and the next `batch:<i>` takes them over.
 */
const RETRY_START_MIN = 30;
const SWEEP_PAGE = 200;
const SWEEP_CONCURRENCY = 4;
const ABORT_PAGE = 50;
/** Items of earlier, dead runs one `janitor` read fetches. */
const JANITOR_PAGE = 50;
/** Items of earlier, dead runs one `janitor` step examines at most; the rest wait for the next run. */
const JANITOR_ATTEMPTS = 200;
/**
 * Wall-clock time one `janitor` step may spend before it starts no further item; the rest wait for
 * the next run. A destination that is down makes every abort go through the provider's retries
 * (seconds each, up to 30 s per Retry-After), so JANITOR_ATTEMPTS alone could hold up the run's
 * start for many minutes.
 */
const JANITOR_BUDGET_MS = 60_000;
const TERMINAL_SQL = TERMINAL_STATUSES.map((s) => `'${s}'`).join(", ");

/**
 * Conservative subrequests per step attempt. Every step reads the run, the job and both remotes;
 * a cancel inside a step ends the instance, so its extra calls never add up.
 */
export const BASE_COST = 12;
export const COST = {
  /**
   * A scan step reports the calls it made (`subrequests`), which is what counts when it answers.
   * This is for an attempt that did not answer (it failed): about 4 calls per folder listed one at
   * a time, with at least one entry per folder. It still bounds an attempt that lists several
   * folders at once: a wave shares its pick, existence lookups and batches between its folders
   * (fewer calls per folder, one list call each), and asks for no more folders than entries are
   * left in the budget, so what its last pages list past the budget costs far less than the 4
   * calls per entry of the folders under it.
   */
  scan: BASE_COST + 4 * SCAN_BUDGET.maxEntries,
  /**
   * One page of a plan step: at most a destination stat per item, plus the index and clash
   * lookups and the batch, and one clash group read per item (`clashGroup`, src/db/items.ts: a
   * twin whose winner is too long reads its group to find the next name that fits; Decision 6),
   * counted for every item at worst. A plan step plans up to PLAN_PAGES_PER_STEP pages and
   * reports `subrequests` for the pages it planned (`planPages`); an attempt that did not answer
   * counts all of them. The step's listings of the destination (src/engine/dst-view.ts): the
   * root's, at most PLAN_LIST_PAGES requests once per step, fits in the 10 a page counts besides
   * its items; a folder below the root is listed only within the view's request bound (its list
   * pages no more than the lookups that made no `stat`), so those pages stand in for stats counted
   * here, and pass them by at most PLAN_LIST_PAGES plus one per lookup in flight when a listing
   * starts (dst-view.ts, "Requests"; speed plan 2026-12-18, Task 4). A step that answers reports
   * what it made (`subrequests`).
   * An S3 stat refused with a code-less 403 or 400 makes one more request (the 1-byte GET,
   * src/providers/s3.ts `refusalOf`); a rare case, inside the margin. A decrypt job's stray whose
   * stored path is not of encrypted-name shape makes one source read in place of the stat it
   * never makes (src/engine/plan.ts `startsLikeEcs1`, audit 2 C L-2), counted by the view too.
   */
  plan:
    BASE_COST +
    2 * PLAN_BUDGET.maxItems +
    10 +
    Math.ceil(PLAN_BUDGET.maxItems / CLASH_LOOKUP_PATHS) +
    PLAN_BUDGET.maxItems,
  /**
   * Per file: status read, stat, read, folder creation (a few MKCOLs), write, the claim check
   * before the move (one D1 read, destinations with atomic moves; C2 M-1), move, stat, cleanup,
   * batch; on a versions job also the version list, 1–2 stats, the copy or move and its batch. A
   * retry's takeover adds a temp delete per item in place of the cleanup it repeats. An S3 stat
   * refused with a code-less 403 or 400 adds one 1-byte GET (`refusalOf`), inside the 49.
   */
  /*
   * 49 per file (48 before the claim check) also covers a small file to Drive or OneDrive: the
   * token row, the path resolves of both sides (≤ ~10 with cached folders), OneDrive's name-case
   * check, the session open, its
   * fragments (≤ 1 for a file up to 8 MiB; larger whole files are rare inside one batch's 1 GiB),
   * the D20 re-list and the batch. These figures are estimates, not exact counts: copy-monitor
   * polls, the second files.list of a Drive lookup of a name ending in an export extension and
   * a scan's export-size lookups, and the `seen_at` UPDATE a read of an export size may add (at
   * most once in 7 days per document, src/db/oauth.ts) are not counted (final review B M-4;
   * harmless at the limits).
   */
  batch: BASE_COST + 49 * BATCH_FILES,
  /**
   * The page query, the size and folder-placeholder lookups (≤ 6 for 500 rows), the folder-link
   * lookups (98 ancestor folders a query; a few for a page), one batch.
   */
  mirrorPlan: BASE_COST + 14,
  /** Per deletion: entry, stat, version list, copy or move, row, delete, batch. */
  mirrorDelete: BASE_COST + 8 * MIRROR_DELETE_PAGE,
  sweep: BASE_COST + SWEEP_PAGE + 5,
  /** A stat or delete per row, the page read and the rows' batch. */
  prune: BASE_COST + PRUNE_PAGE + 4,
  /** Per item: an abort or a delete, and its update; plus the page reads. */
  janitor: BASE_COST + 3 * JANITOR_ATTEMPTS + 8,
  /**
   * A verify step attempt that did not answer (decision 12): 10 per object of a quick page (a stat
   * and a header read each resolve the path on Google Drive; a OneDrive read follows a redirect),
   * plus the state and the findings. A step that answers reports its own `subrequests`.
   */
  verify: BASE_COST + VERIFY_OBJECT_COST * VERIFY_QUICK_PAGE + 8,
  other: BASE_COST + 20,
} as const;

/**
 * The subrequests a `transfer-start` that probed reports (plan 2026-12-18, Task 3): the status
 * update and the item read (2), the probe's 2 PUTs, 1 MKCOL, 2 MOVEs, 3 PROPFINDs and 3 DELETEs
 * (11), up to 6 MOVEs sent again after a 404, and 2 per level of the job's destination folder
 * (`mkdirs`: an MKCOL, and a PROPFIND when the MKCOL is not answered 2xx or 405). An estimate, not
 * an exact count: a request `withRetry` sends again after a 5xx is not in it, as in every COST
 * figure. `do` counts BASE_COST on top, as for every step that reports its own.
 */
function probeSubrequests(dstPath: string): number {
  const levels = dstPath === "" ? 0 : dstPath.split("/").length;
  return 2 + 11 + 6 + 2 * levels;
}

/** Bytes one resumable-session request carries at most (Drive: 32 × 256 KiB = 8 MiB). */
const FRAGMENT_BYTES = 32 * 256 * 1024;
/**
 * The largest part a file may have, for a step result persisted before it carried the part size:
 * the automatic part size's ceiling itself (transfer-parts.ts), so the two never drift.
 */
const MAX_PART_MIB = AUTO_PART_MAX_MIB;

/**
 * Subrequests of one multipart step (parts-begin, part, parts-finish), from the item's part size
 * (D21; transfer-parts.ts `itemPartMib`: the job's, or the larger one goal 6 picks for the file):
 * the fixed share (BASE_COST + 30: the run, job, remotes, item reads and writes, a source
 * read), two requests per 8 MiB fragment (each may be sent once more after a failure), and 12 for
 * the session status query, the token row and the path resolves of both sides. A 256 MiB part
 * costs BASE_COST + 106. Applied to every destination: the small over-count for S3, WebDAV and
 * SFTP keeps one formula.
 */
export function partCost(job: Pick<Job, "partSizeMib">): number {
  return BASE_COST + 30 + 2 * Math.ceil((job.partSizeMib * MiB) / FRAGMENT_BYTES) + 12;
}

/**
 * Folders a scan step lists at once: the source's `scanConcurrency` on the step's first try of
 * both kinds (`attempt`: the Workflow's own, 1 for `scan:<i>`; `platformAttempt`: `step.do`'s
 * `ctx.attempt`, 1 for the first), else 1. A later try of either kind lists one folder at a time:
 * a failure that listing several at once caused (a rate limit, the isolate's memory) is retried
 * the way that always worked. Fail closed (plan R9): an absent or unusable platform attempt (no
 * step context, not a number, 0) lists one folder at a time too. Clamped by scanStep's own
 * `waveSize` (1..MAX_SCAN_CONCURRENCY, 1 when `caps` or its `scanConcurrency` is missing or not a
 * positive integer).
 */
export function scanConcurrencyFor(caps: Capabilities | undefined, attempt: number, platformAttempt: number | undefined): number {
  if (attempt !== 1 || platformAttempt !== 1) return 1;
  return waveSize(caps?.scanConcurrency);
}

/**
 * `out` with the step's timing string `t` (`compactTiming`, src/engine/timing.ts: counts and
 * milliseconds only, with `d1.written`, the meter of plan 2026-12-02 "fewer D1 writes", Task 1),
 * when the step is timed; else `out` as it is. Called last in a step body, after its D1 calls.
 * Nothing reads it back: it is for `wrangler workflows instances describe --step-output`.
 */
function withTiming(out: Out): Out {
  const t = currentTimer();
  return t === null ? out : { ...out, t: compactTiming(t) };
}

/** Pages of PLAN_BUDGET.maxItems one plan step plans while its pages ask the destination nothing per file (plan R12). */
export const PLAN_PAGES_PER_STEP = 10;

/** Subrequests one plan page counts (COST.plan without the step's fixed share). */
const PLAN_PAGE_COST = COST.plan - BASE_COST;

/**
 * The body of a `plan:<i>` step (plan R12): one DstView for the step, and `planStep` page after
 * page on it until a page answers `done`, PLAN_PAGES_PER_STEP pages are planned, or the view has
 * made more than PLAN_LIST_PAGES requests (the pages asked the destination per file: the next
 * pages go one a step, as before). Answers the last page's result and `subrequests` for the pages
 * planned. Every page records its own decisions in its own batch, so an attempt that fails after
 * some pages leaves those planned and the retry plans the rest (it never plans an item twice:
 * `planStep` only reads and changes unplanned items). `idle` when the run had no unplanned item
 * when the step began: the step changed nothing but the finishing warning (idempotent), so it is
 * no progress for the continuation rule (`plan`).
 */
async function planPages(ctx: TransferCtx): Promise<Out> {
  const view = new DstView(ctx.dst, ctx.job.dstPath);
  const page = __testing.planStep ?? planStep;
  // One seek of run_items_status (run_id, status, action); not in `subrequests` (BASE_COST covers it).
  const unplanned = await ctx.db
    .prepare("SELECT 1 AS one FROM run_items WHERE run_id = ? AND status = 'pending' AND action = 'pending' LIMIT 1")
    .bind(ctx.run.id)
    .first();
  for (let pages = 1; ; pages++) {
    const r = await page(ctx.db, ctx.run, ctx.job, ctx.mapper, ctx.dst, PLAN_BUDGET, ctx.subkeys, ctx.dstType, view, ctx.src);
    if (r.done || pages >= PLAN_PAGES_PER_STEP || view.requests > PLAN_LIST_PAGES) {
      const out: Out = { done: r.done, subrequests: pages * PLAN_PAGE_COST };
      if (r.noneOurs === true) out.noneOurs = true;
      if (r.plainNames === true) out.plainNames = true;
      if (unplanned === null && r.done) out.idle = true;
      return withTiming(out);
    }
  }
}

/** A whole file of at most this many source bytes takes the small lane (plan R1). */
export const SMALL_FILE_BYTES = 4 * MiB;
/** Most small files a batch step transfers at once (a Worker's connections). */
export const MAX_SMALL_CONCURRENCY = 6;
/** Batch steps R21 looks back over (plan R21, revision 4). */
export const RETRY_WINDOW = 10;
/** Retried batch steps within RETRY_WINDOW that make the instance narrow (plan R21). */
export const WIDE_RETRIES_ALLOWED = 2;
/** Clean batch steps in a row after which a narrow instance is wide again (plan R21, revision 4). */
export const CLEAN_STEPS_TO_WIDEN = 10;

/**
 * Whether the next batch step of an instance is narrow, from the batch steps it has finished so
 * far, in order (`true`: the step was retried, by either kind of retry; a platform retry of a
 * step that was narrow anyway is not `late` and counts clean). Folded from the start:
 * the instance starts wide; while wide it turns narrow once WIDE_RETRIES_ALLOWED of its last
 * RETRY_WINDOW steps were retried; while narrow it turns wide once its last CLEAN_STEPS_TO_WIDEN
 * steps were all clean (a retried step while narrow starts that count again). Pure: the same list
 * gives the same answer, and nothing but the list is read (plan R21, revision 4).
 */
export function narrowAfter(retried: readonly boolean[]): boolean {
  let narrow = false;
  for (let n = 1; n <= retried.length; n++) {
    // `retried[0..n)` are the flags appended so far.
    if (!narrow) {
      let count = 0;
      for (let k = Math.max(0, n - RETRY_WINDOW); k < n; k++) if (retried[k] === true) count++;
      if (count >= WIDE_RETRIES_ALLOWED) narrow = true;
    } else if (n >= CLEAN_STEPS_TO_WIDEN) {
      let clean = true;
      for (let k = n - CLEAN_STEPS_TO_WIDEN; k < n; k++) if (retried[k] === true) clean = false;
      if (clean) narrow = false;
    }
  }
  return narrow;
}

/**
 * Whether a step's first attempt counts as retried for `narrowAfter` (plan R21): it answered
 * `{ retry }` or says `late`. Not a slow try (plan sftp-big, Q8): the step stopped the file
 * itself and left no writer behind. Pure, from the step's result only.
 */
export function countsAsRetried(r: { retry?: unknown; late?: unknown }): boolean {
  return (typeof r.retry === "string" && r.retry !== STEP_TOO_SLOW_CODE) || r.late === true;
}

/** A capability width the small lane may use: a positive integer. */
const isWidth = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0;

/**
 * Files a batch attempt transfers at once outside the small lane: `job.concurrency`, or 1 for a
 * retry of either kind (`attempt` or `platformAttempt` past 1) and for an attempt that took items
 * over (v0.1.1): the attempt before it may still be running in this isolate, and the two hold
 * their buffers together (the memory comment in `batch`). An absent `platformAttempt` alone is
 * not a retry: one that finds items left behind is a takeover anyway.
 */
export function fileWidthFor(
  job: Pick<Job, "concurrency">,
  attempt: number,
  platformAttempt: number | undefined,
  tookOver: boolean,
): number {
  return isAgain(attempt, platformAttempt, tookOver) ? 1 : job.concurrency;
}

/** Whether a batch attempt is a retry of either kind or took items over (see `fileWidthFor`). */
const isAgain = (attempt: number, platformAttempt: number | undefined, tookOver: boolean): boolean =>
  attempt !== 1 || (platformAttempt ?? 1) !== 1 || tookOver;

/**
 * Small files a batch attempt transfers at once. `fileWidthFor` (1 on a retry or a takeover, else
 * `job.concurrency`) when `narrow` is true, when the attempt is not the first of both kinds
 * (`attempt` !== 1, or `platformAttempt` !== 1, absent included), when it took items over, when
 * `job.concurrency` is 1, or when either capability is missing or not a positive integer; else
 * the larger of `job.concurrency` and min(src.smallReads, dst.smallWrites, MAX_SMALL_CONCURRENCY)
 * (plan R2–R4, R21).
 */
export function smallWidthFor(
  job: Pick<Job, "concurrency">,
  src: Capabilities | undefined,
  dst: Capabilities | undefined,
  attempt: number,
  platformAttempt: number | undefined,
  tookOver: boolean,
  narrow: boolean,
): number {
  const today = fileWidthFor(job, attempt, platformAttempt, tookOver);
  if (narrow || tookOver || attempt !== 1 || platformAttempt !== 1 || today === 1) return today;
  const reads = src?.smallReads;
  const writes = dst?.smallWrites;
  if (!isWidth(reads) || !isWidth(writes)) return today;
  return Math.max(today, Math.min(reads, writes, MAX_SMALL_CONCURRENCY));
}

/**
 * Test seams; production never changes them. `stepsPerInstance` and `subrequestsPerInstance`
 * lower the continuation thresholds, `wrapProviders` wraps the providers every step builds,
 * `transferPart` replaces the part transfer, `onSleep` sees every retry sleep,
 * `mirrorPlanPage` is the mirror plan's page size and `mirrorPlanStep` replaces its step,
 * `planStep` replaces each page of a plan step (it gets the same arguments, the step's DstView
 * last),
 * `janitorClock` replaces `Date.now` for the janitor's time budget, `wholeStepClock` replaces it
 * for the time budget of a file alone in its batch attempt (plan sftp-big, Q8) and for a part
 * step's start and its part watch's clock (plan 2026-11-29-pcloud-api, 10.7), `partWatchTimers`
 * replaces the part watch's timers, `onStepCost`
 * sees the subrequests counted for every step attempt (and what the attempt answered),
 * `wrapVerifyDst` wraps the destination provider a verify step builds (after it is tracked,
 * before it is made read-only), `verifyLimits` lowers the verify step budgets and `stepBody`
 * replaces what a step attempt answers: it gets the step's name and the promise of its body, which
 * keeps running whatever the hook answers (a timed-out attempt the platform retries while its
 * callback goes on).
 */
export interface TestHooks {
  stepsPerInstance: number;
  subrequestsPerInstance: number;
  wrapProviders:
    | ((p: { src: Provider; dst: Provider }, runId: string) => { src: Provider; dst: Provider } | Promise<{ src: Provider; dst: Provider }>)
    | null;
  transferPart: typeof transferPart | null;
  onSleep: ((name: string, ms: number) => void) | null;
  continuationWorkflow: ((w: ContinuationWorkflow) => ContinuationWorkflow) | null;
  mirrorPlanPage: number;
  mirrorPlanStep: ((ctx: TransferCtx, afterId: number, limit: number) => Promise<Out>) | null;
  planStep: typeof planStep | null;
  janitorClock: (() => number) | null;
  wholeStepClock: (() => number) | null;
  partWatchTimers: PartWatchTimers | null;
  onStepCost: ((name: string, cost: number, result: Readonly<Out>) => void) | null;
  wrapVerifyDst: ((dst: Provider, runId: string) => Provider | Promise<Provider>) | null;
  verifyLimits: Partial<VerifyLimits> | null;
  stepBody: ((name: string, body: Promise<Out>) => Promise<Out>) | null;
  reset(): void;
}

/**
 * True only in the test build (vitest.worker.config.ts defines it). wrangler.jsonc defines it
 * false, so a deployed Worker's `__testing` is the frozen production values: nothing in the
 * isolate can set a hook (the unminified bundle keeps the unreachable test branch).
 */
declare const __STORAGERELAY_TEST_SEAMS__: boolean;

const PRODUCTION_HOOKS: TestHooks = Object.freeze({
  stepsPerInstance: STEPS_PER_INSTANCE,
  subrequestsPerInstance: SUBREQUESTS_PER_INSTANCE,
  wrapProviders: null,
  transferPart: null,
  onSleep: null,
  continuationWorkflow: null,
  mirrorPlanPage: MIRROR_PLAN_PAGE,
  mirrorPlanStep: null,
  planStep: null,
  janitorClock: null,
  wholeStepClock: null,
  partWatchTimers: null,
  onStepCost: null,
  wrapVerifyDst: null,
  verifyLimits: null,
  stepBody: null,
  reset() {},
});

export const __testing: TestHooks = !__STORAGERELAY_TEST_SEAMS__ ? PRODUCTION_HOOKS : {
  stepsPerInstance: STEPS_PER_INSTANCE,
  subrequestsPerInstance: SUBREQUESTS_PER_INSTANCE,
  wrapProviders: null,
  transferPart: null,
  onSleep: null,
  continuationWorkflow: null,
  mirrorPlanPage: MIRROR_PLAN_PAGE,
  mirrorPlanStep: null,
  planStep: null,
  janitorClock: null,
  wholeStepClock: null,
  partWatchTimers: null,
  onStepCost: null,
  wrapVerifyDst: null,
  verifyLimits: null,
  stepBody: null,
  reset() {
    this.stepsPerInstance = STEPS_PER_INSTANCE;
    this.subrequestsPerInstance = SUBREQUESTS_PER_INSTANCE;
    this.wrapProviders = null;
    this.transferPart = null;
    this.onSleep = null;
    this.continuationWorkflow = null;
    this.mirrorPlanPage = MIRROR_PLAN_PAGE;
    this.mirrorPlanStep = null;
    this.planStep = null;
    this.janitorClock = null;
    this.wholeStepClock = null;
    this.partWatchTimers = null;
    this.onStepCost = null;
    this.wrapVerifyDst = null;
    this.verifyLimits = null;
    this.stepBody = null;
  },
};

/** What a step returns: a few scalars (Workflows persist it; keep it far below 1 KiB). */
type Out = { [key: string]: string | number | boolean };
/**
 * The run is not ours to work on any more (cancelled here or elsewhere, finished, gone). `kind`
 * is the run's kind (a missing run: the kind of the flow that looked), so a halted verify run
 * runs no cancel-sweep. A result persisted before halts carried it has none: it is read through
 * `kindOf` (transfer), so such a run still gets its cancel-sweep.
 */
type Halt = { halt: RunStatus; kind: RunKind };
/**
 * An error no retry can fix: the run fails. `kind` is the error class, for the message; `side`
 * ("source" or "destination", see src/providers/side.ts) is the remote that raised it, when known.
 * `objects`: a verify page whose every object was refused with a 403 about the objects, not the
 * account (VERIFY_ACCESS_REFUSED, not the reconnect message).
 */
type Fatal = { fatal: string; kind: string; side?: string; objects?: boolean };

const isHalt = (o: object): o is Halt => "halt" in o;
const isFatal = (o: object): o is Fatal => "fatal" in o;
const halt = (status: RunStatus, kind: RunKind): Halt => ({ halt: status, kind });
/** The run kind a step result carries (`kind` of a halt or of `start`/`resume`); transfer when absent. */
const kindOf = (o: Out): RunKind => (o.kind === "verify" ? "verify" : "transfer");

/** Ends `run()`'s flow with the run in `status`; `kind` is the run's kind (a verify run has no cancel-sweep). */
class Stop {
  constructor(
    readonly status: RunStatus,
    readonly kind: RunKind,
  ) {}
}

/** Ends `run()`'s flow: the run continues in instance `id`. */
class Continued {
  constructor(
    readonly phase: RunStatus,
    readonly id: string,
  ) {}
}

/**
 * A code that may leave a step or reach a text: a word of letters, digits, _ and - that starts with
 * a letter. No "." (a host or a file name has one; no code the adapters set does), as CODE in
 * src/engine/provider-errors.ts and shared/item-messages.ts.
 */
const CODE = /^[A-Za-z][\w-]{0,63}$/;
const safeCode = (s: unknown): string | null => (typeof s === "string" && CODE.test(s) ? s : null);

/** A D1 failure that did not go through the engine's DbError wrapper (scan, plan, the workflow). */
const isD1Error = (e: unknown) => e instanceof Error && /^D1_/.test(e.message);

/**
 * A D1 error that is the statement's fault, not the database's: a bad bind type
 * (`D1_TYPE_ERROR`), a missing column (`D1_COLUMN_NOTFOUND`), an `exec` error (`D1_EXEC_ERROR`),
 * or SQLite rejecting the statement (`D1_ERROR: … : SQLITE_ERROR` for syntax and schema errors,
 * `SQLITE_CONSTRAINT`, `SQLITE_MISMATCH`). Retrying cannot help: these are bugs.
 */
const isD1Bug = (e: unknown) =>
  isD1Error(e) &&
  (/^D1_(TYPE_ERROR|COLUMN_NOTFOUND|EXEC_ERROR)\b/.test((e as Error).message) ||
    /\bSQLITE_(ERROR|CONSTRAINT|MISMATCH)\b/.test((e as Error).message));

/**
 * `D1_<KIND>`, with the SQLite code when there is one, joined by "_" (`D1_ERROR_SQLITE_BUSY`): a
 * code word with no "." passes `safeCode` here and the texts' own guard (`stillFailing`).
 */
function d1Code(e: Error): string {
  const kind = /^D1_[A-Z_]+/.exec(e.message)?.[0] ?? "D1_ERROR";
  const sqlite = /\bSQLITE_[A-Z_]+/.exec(e.message)?.[0];
  return sqlite === undefined ? kind : `${kind}_${sqlite}`;
}

/**
 * The Workflows API failed to create or find a continuation instance (a control-plane blip, the
 * per-second creation limit): retryable.
 */
export class WorkflowApiError extends Error {
  constructor(cause: unknown) {
    super("workflow instance could not be created", { cause });
    this.name = "WorkflowApiError";
  }
}

/** What `createContinuation` needs of the Workflow binding. */
export type ContinuationWorkflow = Pick<Workflow<TransferRunParams>, "create" | "get">;

/**
 * A short, path-free code for an error: the provider's or API's code, else the class name. A
 * connect-failure code (CONNECT_FATAL_CODES) counts only on an error `connectFatal()` made: a
 * server that sends one as its own error code (an S3 `<Code>`) gets the class name instead, so
 * it can never read as a changed host key.
 */
function codeOf(e: unknown): string {
  if (e instanceof ProviderError) {
    const code = safeCode(e.code);
    const borrowed = code !== null && (CONNECT_FATAL_CODES as readonly string[]).includes(code) && !isConnectFatal(e);
    return (borrowed ? null : code) ?? safeCode(e.name) ?? "ProviderError";
  }
  if (e instanceof ApiError) return safeCode(e.code) ?? "ApiError";
  if (isD1Error(e)) return safeCode(d1Code(e as Error)) ?? "D1Error";
  if (e instanceof DbError && isD1Error(e.cause)) return safeCode(d1Code(e.cause as Error)) ?? "DbError";
  if (e instanceof Error) return safeCode(e.name) ?? "Error";
  return "unknown";
}

/** The code of an error that escaped a step's body (a timeout, a crash) after its retries. */
const exhaustedCode = (e: unknown): string =>
  e instanceof Error ? (safeCode(e.name) ?? "Error") : "unknown";

/** The server's requested delay before a retry, in ms (0: none). */
const retryAfterOf = (e: unknown): number =>
  e instanceof ProviderError && e.retryAfterMs !== null ? e.retryAfterMs : 0;

/** Errors no retry can fix: provider refusals and broken configuration. */
const unfixable = (e: unknown) => e instanceof ApiError || (e instanceof ProviderError && !e.retryable);

/** Errors a retry may fix: retryable provider errors and D1 failures. Anything else is a bug. */
const retryable = (e: unknown) =>
  (e instanceof ProviderError && e.retryable) ||
  e instanceof WorkflowApiError ||
  (e instanceof DbError && !isD1Bug(e.cause)) ||
  (isD1Error(e) && !isD1Bug(e));

/**
 * The run's error for an error no retry fixed: fixed and actionable where it can be. The remote
 * it names is the side the step's result carries (both are in use while transferring); a result
 * without one (an error from neither provider, a step persisted before sides were recorded) falls
 * back to the phase: the scan reads the source, every other phase writes the destination.
 */
function fatalMessage(phase: string, r: Fatal): string {
  // Compared by the literal names the error classes set (bundlers may rename the classes).
  if (r.kind === "NotFound" && phase === "scan") return SOURCE_FOLDER_NOT_FOUND;
  if (r.objects === true) return VERIFY_ACCESS_REFUSED;
  if (r.kind === "AuthExpired") {
    const side = r.side === "source" || r.side === "destination" ? r.side : phase === "scan" ? "source" : "destination";
    return refusedAccess(side);
  }
  if (r.fatal === "HostKeyMismatch") return HOST_KEY_CHANGED;
  // The scan's own Fatal for a link loop (src/engine/scan.ts): its catalogue text.
  if (r.fatal === LINK_LOOP_CODE && r.kind === "Fatal" && phase === "scan") return LINK_LOOP;
  // A pCloud source folder over the listing cap (only src/providers/pcloud.ts sets the code: an S3
  // or WebDAV server's own code of that name is dropped, src/providers/http.ts ADAPTER_CODES; 10.16).
  if (r.fatal === "folder_too_large" && r.kind === "Fatal" && phase === "scan") return PCLOUD_FOLDER_TOO_LARGE;
  return `the run stopped: the ${phase} step failed (${r.fatal})`;
}

/**
 * A connect failure no retry can fix (a code of CONNECT_FATAL_CODES, which `codeOf` reports only
 * for an error `connectFatal()` made): the remote cannot even be reached with its settings.
 */
const isConnectFatalResult = (r: Fatal) => (CONNECT_FATAL_CODES as readonly string[]).includes(r.fatal);

/**
 * Whether the run's failure may abort the multipart uploads on the destination: not after a
 * connect failure there (or one whose side is not known), since reaching for it again would dial,
 * and with a refused login log in, once more; the uploads stay on their items and the next run's
 * janitor aborts them. A connect failure on the SOURCE leaves the destination reachable: its
 * uploads are aborted at once, as for any other failure.
 */
const mayAbortAfter = (r: Fatal) => !isConnectFatalResult(r) || r.side === "source";

/**
 * A verify page whose every object was refused with a 403 about the objects, not the account
 * (`isRunLevel` false: an ACL, a policy on a prefix), rethrown by the page rule: a fatal result
 * that ends the run VERIFY_ACCESS_REFUSED instead of "reconnect the remote". null for any other error.
 */
function objectsRefused(e: unknown): Out | null {
  if (!(e instanceof AuthExpired) || isRunLevel(e)) return null;
  return { fatal: codeOf(e), kind: e.name, side: sideOf(e) ?? "destination", objects: true };
}

const internalError = (code: string) => `internal error (${code})`;

/**
 * The run's access check (owner decision 2026-11-30, after Gate A step 7 of the Dropbox plan: a
 * run with nothing to copy sent no request to a destination whose access had been revoked, and
 * succeeded). Run once after the plan, as the step `dst-check`:
 * - When the plan left an item to copy or to delete (unfinished), nothing is sent: that work
 *   reaches the destination itself (its batch, part or deletion steps), and a refusal there
 *   ends the run the same way (Gate A step 7, part 2). Answers `{ needed: false }`.
 * - Otherwise one `dst.checkAccess()`, the destination's cheapest request that needs its
 *   credentials (the start of its remote Test: Dropbox `users/get_current_account`, S3 a
 *   one-key ListObjectsV2, WebDAV a depth-0 PROPFIND, SFTP the login and a REALPATH, Drive
 *   `about`, OneDrive the drive's id). It reads no file and changes nothing, so a step retried or
 *   replayed may send it again; it counts no file and changes no figure of the run.
 *   - Resolves → `{ checked: true }`.
 *   - A refusal of the account (`isRunLevel`: an AuthExpired that is not a 403 about objects, an
 *     account-wide 403 code, a connect failure no retry can fix such as a refused OAuth refresh,
 *     a wrong SFTP password or a changed host key) is thrown: the step's fatal result ends the run
 *     with `fatalMessage` ("destination refused access — reconnect the remote", HOST_KEY_CHANGED,
 *     …). An OAuth remote's refused refresh has already flagged it "Reconnect needed" (the token
 *     source, src/oauth/tokens.ts), which brings the banner and the reconnect email.
 *   - A retryable error (5xx, 429, a network error) is thrown: retried like any step's.
 *   - Any other error no retry fixes (a 403 about the bucket's policy, the remote's folder not
 *     found, an answer that is not WebDAV): `{ checked: false }`, the run goes on; it says nothing
 *     about the credentials, and the run would not have met it otherwise.
 * Exported for the tests.
 */
export async function checkDestination(ctx: TransferCtx): Promise<Out> {
  const work = await ctx.db
    .prepare(`SELECT 1 AS one FROM run_items WHERE run_id = ? AND action IN ('copy', 'delete') AND ${UNFINISHED} LIMIT 1`)
    .bind(ctx.run.id)
    .first();
  if (work !== null) return { needed: false };
  try {
    await ctx.dst.checkAccess();
    return { checked: true };
  } catch (e) {
    if (e instanceof ProviderError && !e.retryable && !isRunLevel(e)) return { checked: false };
    throw e;
  }
}

/** First 12 hex of SHA-256 of an item path: names its multipart steps without naming it. */
export async function pathHash(path: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(path)));
  let hex = "";
  for (const b of d.subarray(0, 6)) hex += b.toString(16).padStart(2, "0");
  return hex;
}

/** Releases an RPC stub now rather than at garbage collection (Symbol.dispose: not in the ES2024 lib). */
function release(stub: unknown): void {
  const dispose = (Symbol as unknown as { dispose?: symbol }).dispose;
  if (dispose !== undefined && typeof stub === "object" && stub !== null) {
    (stub as Record<symbol, (() => void) | undefined>)[dispose]?.();
  }
}

/**
 * Creates instance `id`; one that already exists (a retried step created it) counts as created.
 * Any other failure is a WorkflowApiError (retryable).
 */
export async function createContinuation(
  workflow: ContinuationWorkflow,
  id: string,
  params: TransferRunParams,
): Promise<void> {
  try {
    release(await workflow.create({ id, params }));
  } catch (err) {
    try {
      release(await workflow.get(id));
    } catch {
      throw new WorkflowApiError(err);
    }
  }
}

/**
 * `fn` over `items`, `limit` at a time; the first error is thrown once all have settled. `stop`,
 * asked before each item but the first with the number not started yet: true starts no more.
 */
async function forEachLimit<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<unknown>,
  stop?: (left: number) => boolean,
): Promise<void> {
  let next = 0;
  let first: { err: unknown } | null = null;
  const worker = async () => {
    while (next < items.length) {
      if (next > 0 && stop?.(items.length - next) === true) return;
      const item = items[next++]!;
      try {
        await fn(item);
      } catch (err) {
        first ??= { err };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  if (first !== null) throw (first as { err: unknown }).err;
}

/** A batch attempt's claim: 8 lower-case hex (32 random bits: a clash needs two attempts of one item to draw the same). */
function newClaim(): string {
  let hex = "";
  for (const b of crypto.getRandomValues(new Uint8Array(4))) hex += b.toString(16).padStart(2, "0");
  return hex;
}

/**
 * Runs one statement per item in one batch and keeps the items whose statement changed exactly
 * one row (another attempt took the others meanwhile; this attempt does not transfer them).
 */
async function changedOne(
  db: D1Database,
  items: readonly RunItem[],
  stmt: (item: RunItem) => D1PreparedStatement,
): Promise<RunItem[]> {
  if (items.length === 0) return [];
  const results = await db.batch(items.map(stmt));
  return items.filter((_, i) => results[i]?.meta.changes === 1);
}

// ---------------------------------------------------------------------------------- context

/**
 * Bytes above which an item goes up in parts (never, without multipart at the destination): the
 * same threshold as `usesMultipart` (transfer-parts.ts `partThresholdBytes`, the job's part size
 * capped at one request), so the SQL that splits the plan and the engine cannot disagree.
 */
const partBytesOf = (ctx: TransferCtx) => partThresholdBytes(ctx.job, ctx.dst.capabilities);

/**
 * `mapper` with each path's mapping made once and remembered (its answer or its error), for one
 * scan step: `foldsFor` and `settleFor` then share one name mapping per file (plan 2026-12-02
 * "fewer D1 writes", Task 8; an encrypted name is a decryption).
 */
function mappingOnce(mapper: PathMapper): PathMapper {
  const known = new Map<string, Promise<string>>();
  return {
    toDst: (srcRel) => {
      let rel = known.get(srcRel);
      if (rel === undefined) {
        rel = mapper.toDst(srcRel);
        known.set(srcRel, rel);
      }
      return rel;
    },
    expectedDstSize: (srcSize) => mapper.expectedDstSize(srcSize),
  };
}

/**
 * The scan's clash keys (goal 8a), or undefined when the job's destination names cannot clash
 * (`clashCheckApplies`: encrypted destination names, or plain ones on a destination that keeps
 * names apart, except a decrypt job with encrypted names, whose source may hold one long name in
 * both stored forms, plan 2026-12-04 Ruling 17): a file's key is `clashKeyFor` of its
 * destination-relative path (the exact path on a destination that keeps names apart); a decrypt
 * job's stray name (NotEncryptedName, an UnmappableName) has none, its plan skips it. `toDst` is
 * the identity for a job whose names are not transformed. `mapper`: the step's (`mappingOnce`).
 */
function foldsFor(ctx: TransferCtx, mapper: PathMapper): ((rel: string) => Promise<string | null>) | undefined {
  if (!clashCheckApplies(ctx.job, ctx.dst.capabilities)) return undefined;
  const keyOf = clashKeyFor(ctx.job, ctx.dst.capabilities);
  return async (rel) => {
    try {
      return keyOf(await mapper.toDst(rel));
    } catch (err) {
      if (err instanceof UnmappableName) return null;
      throw err;
    }
  };
}

/**
 * What lets the scan settle unchanged files (plan 2026-12-02 "fewer D1 writes", Tasks 7 and 8): a
 * file is settled when the plan's own rule (`settleLocally`, the checks that need no destination
 * request, in the plan's order) finds it unchanged; on a job whose names can clash the scan adds
 * rule 4 (its entry stores its clash key, which no other entry of the job stores). `mapper`: the
 * step's (`mappingOnce`), shared with `foldsFor`, so a file's name is mapped once.
 */
function settleFor(ctx: TransferCtx, mapper: PathMapper): ScanSettle {
  const env = settleEnv(ctx.job, mapper, ctx.dst, ctx.subkeys);
  return {
    jobId: ctx.job.id,
    decide: async (file, entry) => (await settleLocally(file, entry, env)).kind === "unchanged",
  };
}

async function contextFor(env: Env, run: Run): Promise<TransferCtx> {
  const job = await getJob(env.DB, run.jobId);
  if (job === null) throw new ApiError(404, "not_found", "job not found");
  const keys = await getAppKeys(env);
  // In a timed step (`scan:`, `plan:`, `batch:`, `finalize`; src/engine/timing.ts) the providers send
  // through a timed fetch, are timed per method, and the step's D1 calls are timed: counts and
  // milliseconds only, for the step's one timing line. Elsewhere nothing is wrapped.
  const t = currentTimer();
  // Read again at every step: a reconnect between steps is picked up by the next one. OAuth
  // remotes get their token store (src/oauth/store.ts) through providerFor.
  // The destination's type comes with it (the item message of a too-large file names WebDAV's limit).
  const [srcBuilt, dstBuilt] = await Promise.allSettled([
    t === null ? providerFor(env.DB, keys, job.srcRemoteId) : providerFor(env.DB, keys, job.srcRemoteId, { fetch: timedFetch("src", t) }),
    t === null
      ? typedProviderFor(env.DB, keys, job.dstRemoteId)
      : typedProviderFor(env.DB, keys, job.dstRemoteId, { fetch: timedFetch("dst", t) }),
  ]);
  // Closed when the step ends, also when it fails (every step body runs in a provider scope);
  // one side built while the other failed is tracked too.
  track(
    ...(srcBuilt.status === "fulfilled" ? [srcBuilt.value] : []),
    ...(dstBuilt.status === "fulfilled" ? [dstBuilt.value.provider] : []),
  );
  if (srcBuilt.status === "rejected") throw srcBuilt.reason;
  if (dstBuilt.status === "rejected") throw dstBuilt.reason;
  const src = srcBuilt.value;
  const dst = dstBuilt.value.provider;
  let providers = { src, dst };
  if (__testing.wrapProviders !== null) providers = await __testing.wrapProviders(providers, run.id);
  return {
    db: t === null ? env.DB : timedDb(env.DB, t),
    run,
    job,
    // Their errors carry the side they came from, for the run's message (fatalMessage). The
    // timing wrapper sits inside `sided`, so errors are marked as they are without it.
    src: sided(t === null ? providers.src : timedProvider(providers.src, "src", t), "source"),
    dst: sided(t === null ? providers.dst : timedProvider(providers.dst, "dst", t), "destination"),
    subkeys: keys.subkeys,
    sessionKey: keys.sessionKey,
    // The destination's limits decide which encrypted names are split (plan 2026-12-04 Ruling 1).
    mapper: await pathMapper(job, keys.subkeys, providers.dst.capabilities),
    dstType: dstBuilt.value.type,
  };
}

/**
 * The context of a verify step (Plan 3D): the destination only, read-only. The source remote is
 * never opened. The provider comes from `providerFor` (an OAuth destination needs its token store)
 * and is tracked at once, so the step's scope closes it; the test hook may wrap it; then `sided`
 * (a fatal error names the destination) and last `readOnly()`, before any other code sees it.
 */
async function verifyContextFor(env: Env, run: Run): Promise<VerifyCtx> {
  if (run.kind !== "verify") throw new TypeError("verifyContextFor: not a verify run");
  const job = await getJob(env.DB, run.jobId);
  if (job === null) throw new ApiError(404, "not_found", "job not found");
  const keys = await getAppKeys(env);
  let dst = await providerFor(env.DB, keys, job.dstRemoteId);
  track(dst);
  if (__testing.wrapVerifyDst !== null) dst = await __testing.wrapVerifyDst(dst, run.id);
  return { db: env.DB, run, job, dst: readOnly(sided(dst, "destination")), subkeys: keys.subkeys };
}

/** Aborts the upload of every unfinished item that has one (retryable abort errors propagate). */
async function abortAllParts(ctx: TransferCtx): Promise<void> {
  let after = "";
  for (;;) {
    const page = await selectItems(ctx.db, ctx.run.id, {
      where: `${UNFINISHED} AND session_sealed IS NOT NULL AND path > ?`,
      binds: [after],
      limit: ABORT_PAGE,
    });
    for (const item of page) await abortParts(ctx, item);
    if (page.length < ABORT_PAGE) return;
    after = page[page.length - 1]!.path;
  }
}

/**
 * Fails every unfinished item that still holds an upload session (`failItem`: its upload
 * aborted, best effort; its session dropped, or kept for the next run's janitor when the abort
 * could not reach the storage; counted once).
 */
async function failLeftoverParts(ctx: TransferCtx, error: string): Promise<void> {
  let after = "";
  for (;;) {
    const page = await selectItems(ctx.db, ctx.run.id, {
      where: `${UNFINISHED} AND session_sealed IS NOT NULL AND path > ?`,
      binds: [after],
      limit: ABORT_PAGE,
    });
    for (const item of page) await failItem(ctx, item, error);
    if (page.length < ABORT_PAGE) return;
    after = page[page.length - 1]!.path;
  }
}

interface DeadItem {
  run_id: string;
  path: string;
  status: string;
  dst_path: string | null;
  session_sealed: string | null;
  /** The claim of the batch attempt that held it (names its temp), or null (the run-id name). */
  claim: string | null;
}

/**
 * Cleans up after the job's earlier runs that ended without their engine finishing them (a run
 * the scheduler or a cancel found dead, an engine whose last abort ran out of retries, a finalize
 * from before this fix). It reads, JANITOR_PAGE at a time in (run, path) order, the items of the
 * job's finished runs that still hold an upload session or were claimed (`active`) when their
 * engine stopped, and examines at most JANITOR_ATTEMPTS of them, starting none once JANITOR_BUDGET_MS
 * has passed since the step began:
 * - the upload the session's clear handle names is aborted, only when the handle is for the
 *   item's own destination (`recordedUpload`);
 * - a claimed item's temp name is deleted on a destination with atomic moves (WebDAV, SFTP): the
 *   name of the claim the row holds, or the run-id name when it holds none;
 * - the session is dropped (with its unsent bytes, `unsent_sealed`), and a claimed item goes back
 *   to `pending` with no claim, as a cancel leaves it.
 * An item whose abort or delete answers a retryable error is passed over (the cursor only moves
 * forward, so the items after it are still reached) and tried again by the next run; any other
 * error is swallowed (that remote cannot clean it up). A remote that is down fails every item
 * (all of a job's dead items live on its one destination), each after the provider's retries;
 * JANITOR_ATTEMPTS and JANITOR_BUDGET_MS bound that case. An
 * item is changed only while it still holds what was read and its run is finished; a finished
 * run's counters never change. Nothing is logged (paths). Retention (db/retention.ts) trims the
 * items of finished runs older than a job's newest KEEP_FULL_RUNS (2) transfer runs, but keeps
 * the rows this function reads (`active`, and any holding a session) until it has cleared them,
 * and deletes every item only once a run is older than the newest KEEP_RUNS (5); a dead run's
 * items are cleaned at the job's very next run, long before. Exported for the tests.
 */
export async function cleanUpDeadRuns(ctx: TransferCtx): Promise<Out> {
  const { db, run, job, dst } = ctx;
  const finished = `r.job_id = ?1 AND r.id <> ?2 AND r.status IN (${TERMINAL_SQL})`;
  const columns = "i.run_id, i.path, i.status, i.dst_path, i.session_sealed, i.claim";
  const select = db.prepare(
    `SELECT run_id, path, status, dst_path, session_sealed, claim FROM (
       SELECT ${columns} FROM runs r JOIN run_items i ON i.run_id = r.id
         WHERE ${finished} AND i.session_sealed IS NOT NULL
       UNION
       SELECT ${columns} FROM runs r JOIN run_items i ON i.run_id = r.id
         WHERE ${finished} AND i.status = 'active')
     WHERE (run_id, path) > (?3, ?4) ORDER BY run_id, path LIMIT ?5`,
  );
  const clock = __testing.janitorClock ?? Date.now;
  const started = clock();
  const outOfTime = () => clock() - started >= JANITOR_BUDGET_MS;
  let cleaned = 0;
  let examined = 0;
  let after = { runId: "", path: "" };
  while (examined < JANITOR_ATTEMPTS && !outOfTime()) {
    const limit = Math.min(JANITOR_PAGE, JANITOR_ATTEMPTS - examined);
    const { results } = await select.bind(job.id, run.id, after.runId, after.path, limit).all<DeadItem>();
    for (const item of results) {
      if (outOfTime()) return { cleaned };
      examined++;
      try {
        const upload = item.session_sealed === null ? null : recordedUpload(item.session_sealed, item.dst_path);
        if (upload !== null) await dst.abortUpload(upload);
        if (item.status === "active" && item.dst_path !== null && dst.capabilities.atomicMove) {
          await dst.delete(await tempPathFor(item.dst_path, item.run_id, item.claim));
        }
      } catch (e) {
        if (e instanceof ProviderError && e.retryable) continue;
        // Keeps the session (and the dead run's upload or temp) for a later run: dropping it here
        // would orphan an SFTP temp file. The janitor is best effort; the run meets the same
        // failure at its next destination call and ends there.
        if (isConnectFatal(e)) throw e;
      }
      const res = await db
        .prepare(
          `UPDATE run_items SET session_sealed = NULL, unsent_sealed = NULL, part_in_flight = NULL,
             status = CASE WHEN status = 'active' THEN 'pending' ELSE status END,
             claim = CASE WHEN status = 'active' THEN NULL ELSE claim END
           WHERE run_id = ?1 AND path = ?2 AND status = ?3 AND session_sealed IS ?4
             AND EXISTS (SELECT 1 FROM runs WHERE id = ?1 AND status IN (${TERMINAL_SQL}))`,
        )
        .bind(item.run_id, item.path, item.status, item.session_sealed)
        .run();
      cleaned += res.meta.changes;
    }
    if (results.length < limit) break;
    const last = results[results.length - 1]!;
    after = { runId: last.run_id, path: last.path };
  }
  return { cleaned };
}

const clearScanQueue = (db: D1Database, runId: string) =>
  db.prepare("DELETE FROM scan_queue WHERE run_id = ?").bind(runId).run();

/**
 * Deletes the temp names items may have left (best effort: errors swallowed, never logged): the
 * temp of `dstPath` under the claim the item's row holds (the run-id name for `claim` null).
 */
async function deleteTemps(ctx: TransferCtx, temps: readonly { dstPath: string; claim: string | null }[]): Promise<void> {
  if (!ctx.dst.capabilities.atomicMove) return;
  await forEachLimit(temps, SWEEP_CONCURRENCY, async ({ dstPath, claim }) => {
    await ctx.dst.delete(await tempPathFor(dstPath, ctx.run.id, claim)).catch(() => {});
  });
}

/**
 * Finishes a `cancelling` run: every multipart upload aborted, the temps of the items a batch had
 * claimed deleted (named by their stored claims), then in one batch those items back to `pending`
 * with no claim (an attempt still running then finds them lost) and the run `cancelled`;
 * `scan_queue` emptied. (The temps of failed items are swept afterwards, see `cancel-sweep`.)
 * A verify run has nothing to clean up: only its status changes, and no provider is built.
 */
async function cancelNow(env: Env, run: Run): Promise<Halt> {
  const db = env.DB;
  if (run.kind === "verify") {
    if (await setStatus(db, run.id, "cancelled")) return halt("cancelled", "verify");
    return halt((await getRun(db, run.id))?.status ?? "cancelled", "verify");
  }
  let ctx: TransferCtx | null = null;
  try {
    ctx = await contextFor(env, run);
  } catch (e) {
    if (!(e instanceof ApiError)) throw e; // remotes that cannot load have nothing we could clean up
  }
  if (ctx !== null) {
    await abortAllParts(ctx);
    const { results: claimed } = await db
      .prepare(
        `SELECT dst_path, claim FROM run_items WHERE run_id = ? AND status = 'active' AND dst_path IS NOT NULL
         ORDER BY path LIMIT ?`,
      )
      .bind(run.id, BATCH_FILES)
      .all<{ dst_path: string; claim: string | null }>();
    await deleteTemps(ctx, claimed.map((r) => ({ dstPath: r.dst_path, claim: r.claim })));
  }
  await clearScanQueue(db, run.id);
  const [, res] = await db.batch([
    db
      .prepare(
        `UPDATE run_items SET status = 'pending', claim = NULL WHERE run_id = ?1 AND status = 'active'
           AND EXISTS (SELECT 1 FROM runs WHERE id = ?1 AND status = 'cancelling')`,
      )
      .bind(run.id),
    setStatusStmt(db, run.id, "cancelled"),
  ]);
  if (res!.meta.changes === 1) return halt("cancelled", "transfer");
  return halt((await getRun(db, run.id))?.status ?? "cancelled", "transfer");
}

/**
 * The start of every step of a transfer run: the run as it is now and the context to work on it,
 * or why not — a cancelling run is cancelled here; a finished or missing run halts the instance.
 */
async function enter(env: Env, runId: string): Promise<TransferCtx | Halt> {
  const run = await getRun(env.DB, runId);
  if (run === null) return halt("cancelled", "transfer");
  if (isTerminal(run.status)) return halt(run.status, run.kind);
  if (run.status === "cancelling") return cancelNow(env, run);
  return contextFor(env, run);
}

/**
 * `enter` for a verify run: a finished or missing run halts, a cancelling one is cancelled by its
 * status alone (`cancelNow`), otherwise the destination's read-only context (`verifyContextFor`).
 * Every step of a verify run enters through it: the verify steps, `resume`, `continue:<n>`.
 */
async function enterVerify(env: Env, runId: string): Promise<VerifyCtx | Halt> {
  const run = await getRun(env.DB, runId);
  if (run === null) return halt("cancelled", "verify");
  if (isTerminal(run.status)) return halt(run.status, run.kind);
  if (run.status === "cancelling") return cancelNow(env, run);
  return verifyContextFor(env, run);
}

/** A status change the run refused: cancel it if a cancel is pending, else halt. `kind`: the flow's, for a missing run. */
async function refused(env: Env, runId: string, kind: RunKind): Promise<Halt> {
  const run = await getRun(env.DB, runId);
  if (run === null) return halt("cancelled", kind);
  if (run.status === "cancelling") return cancelNow(env, run);
  return halt(run.status, run.kind);
}

/** The unfinished multipart item next in line (one with a session first), if its hash is `hash`. */
async function multipartItem(ctx: TransferCtx, hash?: string): Promise<RunItem | null> {
  const [item] = await selectItems(ctx.db, ctx.run.id, {
    where: `action = 'copy' AND ${UNFINISHED} AND (session_sealed IS NOT NULL OR size > ?)`,
    binds: [partBytesOf(ctx)],
    orderBy: "session_sealed IS NULL, path",
    limit: 1,
  });
  if (item === undefined) return null;
  if (hash !== undefined && (await pathHash(item.path)) !== hash) return null;
  return item;
}

// ---------------------------------------------------------------------------------- workflow

export class TransferRun extends WorkflowEntrypoint<Env, TransferRunParams> {
  async run(event: Readonly<WorkflowEvent<TransferRunParams>>, step: WorkflowStep): Promise<{ status: RunStatus; continuedAs?: string }> {
    return new Flow(this.env, step, event.payload.runId, event.payload.continuation ?? 0, event.instanceId).execute();
  }
}

const PHASES: readonly RunStatus[] = ["scanning", "planning", "transferring", "finalizing"];

class Flow {
  /** Steps this instance has run (replayed ones included: they count toward the limit too). */
  private count = 0;
  /** Estimated subrequests this instance has made (from fixed costs per step attempt). */
  private subrequests = 0;
  /** This instance made progress a fresh one would not redo (see the header); until then it never continues. */
  private worked = false;
  /** The run's kind, from the result of `start` or `resume` (so a replay decides the same way). */
  private kind: RunKind = "transfer";

  constructor(
    private readonly env: Env,
    private readonly step: WorkflowStep,
    private readonly runId: string,
    private readonly continuation: number,
    private readonly instanceId: string,
  ) {}

  async execute(): Promise<{ status: RunStatus; continuedAs?: string }> {
    try {
      let at: number;
      if (this.continuation === 0) {
        const s = await this.core("start", "start", COST.other, () => this.start());
        this.kind = kindOf(s);
        if (this.kind === "verify") return { status: await this.verify() };
        await this.janitor();
        at = 0;
      } else {
        // The run's kind is read before any context is built: a verify run opens its destination
        // only (enterVerify), never the source.
        const r = await this.core("resume", "start", COST.other, async () => {
          const run = await getRun(this.env.DB, this.runId);
          if (run === null) return halt("cancelled", "transfer");
          const c = run.kind === "verify" ? await enterVerify(this.env, this.runId) : await enter(this.env, this.runId);
          return isHalt(c) ? c : { phase: c.run.status, kind: c.run.kind };
        });
        this.kind = kindOf(r);
        if (this.kind === "verify") return { status: await this.verify() };
        at = Math.max(0, PHASES.indexOf(r.phase as RunStatus));
      }
      if (at <= 0) await this.scan();
      if (at <= 1) await this.plan();
      if (at <= 2) {
        await this.transfer();
        await this.mirror();
      }
      return { status: await this.finalize() };
    } catch (e) {
      if (e instanceof Stop) {
        // A verify run wrote nothing, so there is nothing to sweep (and no provider to open).
        if (e.status === "cancelled" && e.kind === "transfer" && this.kind === "transfer") {
          await this.sweep("cancel-sweep", false);
        }
        return { status: e.status };
      }
      if (e instanceof Continued) return { status: e.phase, continuedAs: e.id };
      throw e;
    }
  }

  // ------------------------------------------------------------------------------ step kinds

  /**
   * One step attempt. Its body never throws: it answers `{ fatal, kind }`, `{ retry, after }` or
   * `{ bug }` (see the header; a bug is logged here, with the run id, step name and error class
   * only). STEP_CONFIG's retries still cover what the body cannot catch (a timeout, a crash);
   * when those run out, the error becomes `{ exhausted: code }` here. `fn` gets the platform's
   * attempt number (`ctx.attempt` of `step.do`'s callback: 1 on the first try, 2 on the first of
   * those retries), or undefined when the runtime passes none (a scan step then lists one folder
   * at a time: `scanConcurrencyFor` fails closed).
   */
  private async do(name: string, cost: number, fn: (platformAttempt: number | undefined) => Promise<Out>): Promise<Out> {
    this.count++;
    const r = await this.attempt(name, fn);
    // A step that reports its calls counts those; any other attempt counts its fixed estimate.
    const counted = typeof r.subrequests === "number" ? BASE_COST + r.subrequests : cost;
    this.subrequests += counted;
    __testing.onStepCost?.(name, counted, r);
    return r;
  }

  private async attempt(name: string, fn: (platformAttempt: number | undefined) => Promise<Out>): Promise<Out> {
    try {
      // The providers the body builds are closed when it settles (src/providers/scope.ts).
      return await this.step.do<Out>(name, STEP_CONFIG, (ctx) => {
        // Read defensively (plan R9): a missing context or attempt is undefined (not the first try).
        const p: unknown = (ctx as { attempt?: unknown } | undefined)?.attempt;
        const platformAttempt = typeof p === "number" ? p : undefined;
        // A `scan:`, `plan:`, `batch:` or `finalize` step logs one timing line when its body
        // settles (counts and milliseconds only; src/engine/timing.ts), before its providers are
        // closed.
        const body = withProviderScope<Out>(() => withStepTiming<Out>(this.runId, name, async () => {
          try {
            return await fn(platformAttempt);
          } catch (e) {
            // Only a code leaves the step: never a message (it could name a path).
            // A timed step's failure keeps the counts of what it did first (`t`; plan 2026-12-02).
            if (unfixable(e)) {
              const fatal: Out = { fatal: codeOf(e), kind: e instanceof ProviderError ? e.name : "ApiError" };
              const side = sideOf(e);
              if (side !== null) fatal.side = side; // which remote, for the run's message
              return withTiming(fatal);
            }
            if (retryable(e)) return withTiming({ retry: codeOf(e), after: retryAfterOf(e) });
            console.error(`run ${this.runId}: step ${name} failed: unexpected ${codeOf(e)}`);
            return withTiming({ bug: codeOf(e) });
          }
        }));
        return __testing.stepBody === null ? body : __testing.stepBody(name, body);
      });
    } catch (e) {
      return { exhausted: exhaustedCode(e) };
    }
  }

  /**
   * `do`, run again up to RETRIES times while it answers `{ retry }`: attempt a > 1 is the step
   * `<name>~<a>`, after the sleep `<name>~wait<a-1>` of 10 s · 2^(a-2), or the server's
   * Retry-After when longer (capped). Out of retries → `{ exhausted: code }`. `fn` gets the
   * attempt number, and the platform's attempt number of that step (see `do`). `onRetry` is
   * called at most once for the step, after its first attempt, when that attempt's result is
   * `{ retry }` or says `late: true` (the platform retried it; a batch step's own report): from
   * step results only, so a replay calls it at the same points (plan R21). A result without
   * `late` (persisted by an earlier version too) counts only by `retry`. A slow try's
   * `{ retry: "StepTooSlow" }` (a file alone in its attempt that ran out of the step's time,
   * plan sftp-big, Q8) does not count (`countsAsRetried`). `onRetryCode` is called with the code
   * of every `{ retry }` result, the last one's too (a part step's slow tries are counted by it;
   * plan 2026-11-29-pcloud-api, 10.7): from step results only, as `onRetry`.
   */
  private async attempts(
    name: string,
    cost: number,
    fn: (attempt: number, platformAttempt?: number) => Promise<Out>,
    onRetry?: () => void,
    onRetryCode?: (code: string) => void,
  ): Promise<Out> {
    for (let a = 1; ; a++) {
      const r = await this.do(a === 1 ? name : `${name}~${a}`, cost, (p) => fn(a, p));
      if (a === 1 && countsAsRetried(r)) onRetry?.();
      if (typeof r.retry !== "string") return r;
      onRetryCode?.(r.retry);
      if (a > RETRIES) return { exhausted: r.retry };
      const after = Math.min(typeof r.after === "number" ? r.after : 0, MAX_RETRY_AFTER_MS);
      const sleep = Math.max(RETRY_BASE_MS * 2 ** (a - 1), after);
      const sleepName = `${name}~wait${a}`;
      __testing.onSleep?.(sleepName, sleep);
      this.count++;
      await this.step.sleep(sleepName, sleep);
    }
  }

  /** A step that must succeed: when it keeps failing, cannot succeed, or hits a bug, the run fails. */
  private async core(
    name: string,
    phase: string,
    cost: number,
    fn: (attempt: number, platformAttempt?: number) => Promise<Out>,
  ): Promise<Out> {
    const r = await this.attempts(name, cost, fn);
    if (isHalt(r)) throw new Stop(r.halt, kindOf(r));
    if (isFatal(r)) return this.failFatal(phase, r);
    if (typeof r.bug === "string") return this.failRun(`the run stopped: ${internalError(r.bug)}`);
    if (typeof r.exhausted === "string") return this.failRun(`the run stopped: the ${phase} step kept failing (${r.exhausted})`);
    return r;
  }

  /**
   * A step for some items: when it keeps failing it answers `{ exhausted: code }`, on a bug
   * `{ bug: code }`, and the caller fails its items. An error no retry can fix fails the run.
   * `fn`, `onRetry` and `onRetryCode` as in `attempts`.
   */
  private async perItem(
    name: string,
    cost: number,
    fn: (attempt: number, platformAttempt?: number) => Promise<Out>,
    onRetry?: () => void,
    onRetryCode?: (code: string) => void,
  ): Promise<Out> {
    const r = await this.attempts(name, cost, fn, onRetry, onRetryCode);
    if (isHalt(r)) throw new Stop(r.halt, kindOf(r));
    if (isFatal(r)) return this.failFatal("transfer", r);
    return r;
  }

  /**
   * The item error for a `perItem` result that gave up, or null when it did not: a bug's
   * `internal error (<class>)`, or for a temporary error that outlasted the retries the catalogue
   * text of its code (`persistedItemError`: says the next run tries again).
   */
  private static itemError(r: Out): string | null {
    if (typeof r.bug === "string") return internalError(r.bug);
    if (typeof r.exhausted === "string") return persistedItemError(r.exhausted);
    return null;
  }

  /** Ends the run for a step's error no retry can fix (`fatalMessage`; aborts per `mayAbortAfter`). */
  private failFatal(phase: string, r: Fatal): Promise<never> {
    return this.failRun(fatalMessage(phase, r), { abort: mayAbortAfter(r) });
  }

  /**
   * Ends the run `failed` with `error` (fixed text or codes only) unless a cancel is pending (then
   * the cancel wins). Multipart uploads are aborted first, unless `abort` is false (a connect
   * failure no retry can fix at the destination: it is not reached again, and the uploads stay on
   * their items for the next run's janitor); a retryable abort error retries the step up to
   * RETRIES times, after which the run fails anyway. A verify run only has its status set: it
   * holds no upload and no scan queue, and no provider is built for it here.
   */
  private async failRun(error: string, opts: { abort: boolean } = { abort: true }): Promise<never> {
    const r = await this.attempts("fail-run", COST.other, async (attempt) => {
      const run = await getRun(this.env.DB, this.runId);
      if (run === null || isTerminal(run.status)) return { status: run?.status ?? "failed", kind: run?.kind ?? this.kind };
      if (run.status === "cancelling") return { status: (await cancelNow(this.env, run)).halt, kind: run.kind };
      if (run.kind === "verify") {
        if (!(await setStatus(this.env.DB, this.runId, "failed", error, { unlessCancelling: true }))) {
          return { status: (await refused(this.env, this.runId, "verify")).halt, kind: "verify" };
        }
        return { status: "failed", kind: "verify" };
      }
      let ctx: TransferCtx | null = null;
      if (opts.abort) {
        try {
          ctx = await contextFor(this.env, run);
        } catch (e) {
          if (!(e instanceof ApiError)) throw e;
        }
      }
      if (ctx !== null) {
        try {
          await abortAllParts(ctx);
        } catch (e) {
          if (retryable(e) && attempt <= RETRIES) throw e;
          // Out of retries, or not retryable: the run fails with the upload left behind.
        }
      }
      await clearScanQueue(this.env.DB, this.runId);
      if (!(await setStatus(this.env.DB, this.runId, "failed", error, { unlessCancelling: true }))) {
        return { status: (await refused(this.env, this.runId, "transfer")).halt, kind: "transfer" };
      }
      return { status: "failed", kind: "transfer" };
    });
    // Not even the failure could be recorded (D1 down): the instance errors; cancelling the run
    // later finds its Workflow ended and finishes it.
    if (typeof r.status !== "string") throw new Error(`run ${this.runId}: the failure could not be recorded`);
    throw new Stop(r.status as RunStatus, kindOf(r));
  }

  /**
   * Before each step of a loop: past the step budget or the subrequest budget, the run continues
   * in a fresh instance (never before this one made progress, see `worked`: a fresh instance
   * walks its phase's earlier steps again, and must get past them).
   */
  private async budget(phase: RunStatus): Promise<void> {
    // Loops that do not count as progress run to their end in a resumed instance. Bounds, rows
    // per step before the platform's 25,000 steps: mirror plan 500 → 12.5M index entries, sweep
    // 200 → 5M failed items, prune 90 → 2.25M expired versions; each stays under the 10M
    // subrequest limit too (COST.mirrorPlan 26, COST.sweep 217, COST.prune 106 per step).
    if (!this.worked) return;
    const steps = this.count >= __testing.stepsPerInstance - 1;
    const subrequests = this.subrequests >= __testing.subrequestsPerInstance;
    if (!steps && !subrequests) return;
    const n = this.continuation + 1;
    const id = `${this.runId}-c${n}`;
    await this.core(`continue:${n}`, "continuation", COST.other, async () => {
      const c = this.kind === "verify" ? await enterVerify(this.env, this.runId) : await enter(this.env, this.runId);
      if (isHalt(c)) return c;
      const workflow = __testing.continuationWorkflow?.(this.env.TRANSFER_RUN) ?? this.env.TRANSFER_RUN;
      await createContinuation(workflow, id, { runId: this.runId, continuation: n });
      await setWorkflowInstance(this.env.DB, this.runId, id);
      return { id };
    });
    throw new Continued(phase, id);
  }

  // ------------------------------------------------------------------------------ phases

  /**
   * queued → scanning (a transfer run) or → transferring (a verify run, which neither scans nor
   * plans); answers the run's `kind`, which picks the flow. Builds no provider (a cancelling verify
   * run is cancelled by its status alone).
   */
  private async start(): Promise<Out> {
    const run = await getRun(this.env.DB, this.runId);
    if (run === null) return halt("cancelled", "transfer");
    if (isTerminal(run.status)) return halt(run.status, run.kind);
    // startRun may have failed to record the instance after creating it: without an id the run
    // could not be probed for a dead engine (cancel, scheduler), so the instance records itself.
    if (run.workflowInstanceId === null) await recordWorkflowInstance(this.env.DB, this.runId, this.instanceId);
    if (run.status === "cancelling") return cancelNow(this.env, run);
    const phase: RunStatus = run.kind === "verify" ? "transferring" : "scanning";
    // Refused: cancelled or finished elsewhere meanwhile. Do no work.
    if (!(await setStatus(this.env.DB, this.runId, phase))) return refused(this.env, this.runId, run.kind);
    return { phase, kind: run.kind };
  }

  /**
   * Best effort (`cleanUpDeadRuns`): whatever it answers, the run goes on, unless it halts or met a
   * connect failure no retry can fix (a changed host key, a refused login). That one ends the run
   * here, as in every other phase: the scan would only meet it again (a second dial, and with a
   * wrong password a second refused login, on every run).
   */
  private async janitor(): Promise<void> {
    const r = await this.do("janitor", COST.janitor, this.guarded((ctx) => cleanUpDeadRuns(ctx)));
    if (isHalt(r)) throw new Stop(r.halt, kindOf(r));
    if (isFatal(r) && isConnectFatalResult(r)) return this.failFatal("janitor", r);
  }

  /** A guarded step body: runs `fn` on the run's context unless the run halts. */
  private guarded(fn: (ctx: TransferCtx) => Promise<Out>): () => Promise<Out> {
    return async () => {
      const c = await enter(this.env, this.runId);
      return isHalt(c) ? c : fn(c);
    };
  }

  /** Moves the run to `status` inside a step (a refusal halts or cancels). */
  private toStatus(status: RunStatus): () => Promise<Out> {
    return this.guarded(async () =>
      (await setStatus(this.env.DB, this.runId, status)) ? { ok: true } : refused(this.env, this.runId, "transfer"),
    );
  }

  /**
   * `scan:<i>` until done. A step's first try lists the source's `scanConcurrency` folders at once;
   * any later try, the Workflow's (`scan:<i>~<a>`) or the platform's, one at a time
   * (`scanConcurrencyFor`; plan R8).
   */
  private async scan(): Promise<void> {
    for (let i = 0; ; i++) {
      await this.budget("scanning");
      const r = await this.core(`scan:${i}`, "scan", COST.scan, (a, p) =>
        this.guarded(async (ctx) => {
          const mapper = mappingOnce(ctx.mapper);
          return withTiming(
            await scanStep(
              ctx.db,
              ctx.run,
              ctx.job,
              ctx.src,
              { ...SCAN_BUDGET, concurrency: scanConcurrencyFor(ctx.src.capabilities, a, p) },
              foldsFor(ctx, mapper),
              settleFor(ctx, mapper),
            ),
          );
        })(),
      );
      // A step that found no folder left to list changed nothing: no progress (as in `plan`).
      if (r.idle !== true) this.worked = true;
      if (r.done === true) return;
    }
  }

  private async plan(): Promise<void> {
    await this.budget("planning");
    await this.core("plan-start", "plan", COST.other, this.toStatus("planning"));
    for (let i = 0; ; i++) {
      await this.budget("planning");
      // An attempt that did not answer counts every page it may have planned.
      const r = await this.core(`plan:${i}`, "plan", BASE_COST + PLAN_PAGES_PER_STEP * PLAN_PAGE_COST, this.guarded(planPages));
      // A plan step that found nothing to plan is no progress: an instance that resumed in the plan
      // phase with every item planned (or every file settled by the scan) must reach transfer-start
      // before it may continue, or each new instance would resume in planning and do the same again
      // (a livelock whenever the step limit falls between plan:0 and transfer-start). A batch step
      // with nothing to send was already no progress. A result persisted without `idle` counts.
      if (r.idle !== true) this.worked = true;
      if (r.done === true) {
        // A decrypt run whose files were none of them encrypted by this app with this key (§5.3.14);
        // when one of them starts like ECS1, most likely a backup made without encrypted names (C L-2).
        if (r.noneOurs === true) return this.failRun(r.plainNames === true ? NAMES_NOT_ENCRYPTED : NONE_ENCRYPTED_BY_THIS_KEY);
        return this.accessCheck();
      }
    }
  }

  /**
   * `dst-check` (`checkDestination`), once the plan is done. Best effort like the janitor, except
   * that a refused access (its fatal result) ends the run: a retryable error is retried as in
   * every step (`attempts`), and one that keeps failing, or a bug, lets the run go on (the run
   * had nothing to send; the next run checks again).
   */
  private async accessCheck(): Promise<void> {
    const r = await this.attempts("dst-check", COST.other, this.guarded(checkDestination));
    if (isHalt(r)) throw new Stop(r.halt, kindOf(r));
    if (isFatal(r)) return this.failFatal("destination check", r);
  }

  private async transfer(): Promise<void> {
    await this.budget("transferring");
    const started = await this.core("transfer-start", "transfer", COST.other, this.guarded((ctx) => this.transferStart(ctx)));
    // This instance's probe said yes (a result without `moveF`, persisted by an older build too: no).
    const moveF = started.moveF === true;
    // One flag per batch step of this instance, in order (plan R21, revision 4): true when the
    // step needed a retry of either kind (a `batch:<i>~2` ran, or the platform retried the first
    // try: its result says `late`; a platform retry of a step that was narrow anyway is not `late`
    // and counts clean; a slow try's `{ retry: "StepTooSlow" }` counts clean too, `countsAsRetried`,
    // plan sftp-big, Q8). A step that ends `{ exhausted }` or `{ bug }` on its first attempt without
    // a `{ retry }` before it (a bug; a step whose platform retries ran out) is pushed as clean; an
    // exhausted step that did answer `{ retry }` first was already counted by that. Pushed once the
    // step answered, whatever it answered; rebuilt on every replay from the same persisted results
    // (`attempts` calls `onRetry` from them), and empty in a continuation instance. Nothing else
    // reads or writes it (not D1, not a clock). `narrowAfter` decides from it whether the next
    // batch step is narrow.
    const retried: boolean[] = [];
    for (let i = 0; ; i++) {
      await this.budget("transferring");
      let again = false;
      const r = await this.perItem(
        `batch:${i}`,
        COST.batch,
        (a, p) => this.guarded((ctx) => this.batch(ctx, a, p, narrowAfter(retried), moveF))(),
        () => {
          again = true;
        },
      );
      retried.push(again);
      const error = Flow.itemError(r);
      if (error !== null) {
        const f = await this.core(
          `batch-fail:${i}`,
          "transfer",
          COST.other + 10 * BATCH_FILES,
          this.guarded(async (ctx) => {
            let failed = 0;
            for (const item of await selectItems(ctx.db, this.runId, { where: "status = 'active'", limit: BATCH_FILES })) {
              if (await failItem(ctx, item, error)) failed++;
            }
            return { failed };
          }),
        );
        // Nothing was claimed when the step gave up (selection or setup failing): the next batch
        // would only fail the same way, forever.
        if (f.failed === 0) {
          const why = typeof r.bug === "string" ? internalError(r.bug) : `the transfer step kept failing (${String(r.exhausted)})`;
          return this.failRun(`the run stopped: ${why}`);
        }
        this.worked = true;
        continue;
      }
      if (r.done === true) break;
      this.worked = true;
    }
    const givenUp = new Set<string>();
    for (let j = 0; ; j++) {
      await this.budget("transferring");
      const r = await this.core(
        `parts-next:${j}`,
        "transfer",
        COST.other,
        this.guarded(async (ctx) => {
          const item = await multipartItem(ctx);
          return item === null
            ? { done: true }
            : {
                hash: await pathHash(item.path),
                gen: item.attempts,
                partMib: await itemPartMib(ctx, item),
                cap: restartCap(ctx.src.capabilities, item),
              };
        }),
      );
      if (r.done === true) return;
      const hash = r.hash as string;
      // An item handed back after it was given up on did not fail: something is broken.
      if (givenUp.has(hash)) return this.failRun("the run stopped: the transfer step kept failing (multipart)");
      // A result persisted before it carried the part size counts the largest part.
      const cost = partCost({ partSizeMib: typeof r.partMib === "number" ? r.partMib : MAX_PART_MIB });
      // A result persisted by the previous version carries no cap: the old one.
      const givenUpNow = await this.multipart(hash, r.gen as number, cost, capOf(r, MAX_RESTARTS));
      this.worked = true;
      if (givenUpNow) givenUp.add(hash);
    }
  }

  /**
   * `transfer-start`: the run → transferring (a refusal halts or cancels), then the probe (see the
   * header): only on a destination with `refusesOverwrite` and a run with a whole-file copy left
   * (one `LIMIT 1` read). A probed result is `{ ok, moveF, subrequests }`, the last an estimate
   * (`probeSubrequests`); an unprobed one `{ ok: true }`, counted at COST.other as before.
   */
  private async transferStart(ctx: TransferCtx): Promise<Out> {
    if (!(await setStatus(this.env.DB, this.runId, "transferring"))) return refused(this.env, this.runId, "transfer");
    if (typeof ctx.dst.refusesOverwrite !== "function") return { ok: true };
    const left = await ctx.db
      .prepare(
        "SELECT 1 AS one FROM run_items WHERE run_id = ? AND action = 'copy' AND status IN ('pending', 'active') AND session_sealed IS NULL LIMIT 1",
      )
      .bind(this.runId)
      .first();
    if (left === null) return { ok: true };
    let moveF = false;
    try {
      moveF = (await ctx.dst.refusesOverwrite(ctx.job.dstPath)) === true;
    } catch {
      moveF = false; // never thrown by the adapter; a wrapper's error must not fail the step either
    }
    return { ok: true, moveF, subrequests: probeSubrequests(ctx.job.dstPath) };
  }

  /**
   * One whole-file batch (see the header). `attempt`: the Workflow's own attempt of the step (1
   * for `batch:<i>`); `platformAttempt`: `step.do`'s `ctx.attempt`; `narrow`: this instance has
   * turned the small lane off (plan R21). Only these, the takeover and the job decide the widths
   * (`fileWidthFor`, `smallWidthFor`). `moveF`: this instance's `transfer-start` probe said
   * yes (S3), so a new file's MOVE may go with Overwrite: F (`moveRefusesExisting`).
   */
  private async batch(
    ctx: TransferCtx,
    attempt: number,
    platformAttempt: number | undefined,
    narrow: boolean,
    moveF: boolean,
  ): Promise<Out> {
    // The step's clock for a file alone in its attempt (plan sftp-big, Q8); a seam in tests only.
    const clock = __testing.wholeStepClock ?? Date.now;
    const stepStarted = clock();
    const { db } = ctx;
    // This attempt's claim (C2 M-1): it holds every item it transfers by it, and names its temps.
    const claim = newClaim();
    // Items a failed attempt of this step claimed come first; nothing new until they are handled.
    let items = await selectItems(db, this.runId, { where: "status = 'active'", limit: BATCH_FILES });
    // An attempt that takes items over is never wide (plan R4).
    const tookOver = items.length > 0;
    if (items.length > 0) {
      // Taken over: the temp of the claim each row holds is deleted first (the row names it until
      // it is gone), then the claim moves to this attempt where the row still holds the one read.
      const { results } = await db
        .prepare("SELECT path, claim FROM run_items WHERE run_id = ? AND status = 'active' ORDER BY path LIMIT ?")
        .bind(this.runId, BATCH_FILES)
        .all<{ path: string; claim: string | null }>();
      const stored = new Map(results.map((r) => [r.path, r.claim]));
      const known = items.filter((item) => stored.has(item.path));
      const was = (item: RunItem) => stored.get(item.path) ?? null;
      await deleteTemps(
        ctx,
        known.flatMap((item) => (item.dstPath === null ? [] : [{ dstPath: item.dstPath, claim: was(item) }])),
      );
      const take = db.prepare(
        "UPDATE run_items SET claim = ? WHERE run_id = ? AND path = ? AND status = 'active' AND claim IS ?",
      );
      items = await changedOne(db, known, (item) => take.bind(claim, this.runId, item.path, was(item)));
    } else {
      const candidates = await selectItems(db, this.runId, {
        where: "action = 'copy' AND status = 'pending' AND session_sealed IS NULL AND size <= ?",
        binds: [partBytesOf(ctx)],
        limit: BATCH_FILES,
      });
      if (candidates.length === 0) return withTiming({ done: true });
      const picked: RunItem[] = [];
      const tempNames = new Set<string>();
      let bytes = 0;
      for (const item of candidates) {
        if (picked.length > 0 && bytes + item.size > BATCH_BYTES) break;
        if (ctx.dst.capabilities.atomicMove && item.dstPath !== null) {
          // Two items with one temp name must never upload at once: a later batch takes this one.
          // (Every name of this attempt carries its claim: the path hashes are what differ.)
          const temp = await tempPathFor(item.dstPath, this.runId, claim);
          if (tempNames.has(temp)) continue;
          // Nor a file `a` and a file under `a/` (an S3 source has both): a MOVE onto `a` with
          // Overwrite: T would delete a folder `a/` the other item just filled (M5).
          const path = item.dstPath;
          if (picked.some((p) => p.dstPath !== null && (path.startsWith(`${p.dstPath}/`) || p.dstPath.startsWith(`${path}/`)))) {
            continue;
          }
          tempNames.add(temp);
        }
        picked.push(item);
        bytes += item.size;
      }
      const take = db.prepare(
        "UPDATE run_items SET status = 'active', claim = ? WHERE run_id = ? AND path = ? AND status = 'pending'",
      );
      const taken = await changedOne(db, picked, (item) => take.bind(claim, this.runId, item.path));
      items = taken.map((item) => ({ ...item, status: "active" as const }));
    }
    // The lanes (plan R1–R5). On a wide attempt (`smallWidthFor` above `job.concurrency`: a first
    // try of both kinds that took nothing over, in an instance that has not turned the width off)
    // the files of at most SMALL_FILE_BYTES run first, `width` at a time, each read whole into
    // memory before the destination is called (`bufferUpTo`: one request in flight per file,
    // plan R6); when every one of them has settled, the larger files run `job.concurrency` at a
    // time, streamed. The lanes never overlap (R5), and a small lane that throws starts no large
    // one: the retry takes its items over. Any other attempt is one pass over all items,
    // streamed, `fileWidthFor` at a time: `job.concurrency` on a first try, 1 on a retry or a
    // takeover (v0.1.1).
    //
    // Memory (plan "Memory"). Per small file in flight: the source buffer B (≤ 4 MiB), the
    // pipeline P (encrypt chunk 1 MiB + tag, the piece holdBack withholds, one queued piece:
    // ≤ 3 MiB), what the destination adapter holds D (WebDAV, S3 ≤ 1 MiB; SFTP ≤ 2 MiB; OneDrive
    // and Drive a simple upload or one fragment plus the request's copy, ≤ 8.1 MiB) and what the
    // source adapter holds S (a response chunk ≤ 1 MiB; an SFTP source's READs in flight,
    // SFTP_WINDOW × 32 KiB = 2 MiB; a Drive export ≤ 4 MiB). The sum is the upper estimate, for a
    // file that is streamed:
    //   WebDAV, S3 destination, width 6: 6 × (4 + 3 + 1 + 1)   = 54 MiB
    //   SFTP destination, width 4:       4 × (4 + 3 + 2 + 1)   = 40 MiB
    //   OneDrive, width 4:               4 × (4 + 3 + 8.1 + 1) = 64.4 MiB
    //   Google Drive (either side), 3:   3 × (4 + 3 + 8.1 + 4) = 57.3 MiB
    // A file read whole into memory (`bufferUpTo`) is read to its end before `bodyOf` and `place`
    // start (`copy` awaits `buffered()` first), so S is never held beside P and D: such a file
    // peaks at max(B + S, B + P + D). Every small-lane file of an SFTP source is read whole (SFTP
    // has no entry whose size is settled only when read), and it reads 6 (speed plan 2026-12-18,
    // Task 5; S = 2 MiB):
    //   to S3, WebDAV or pCloud (a streamed request body, D ≤ 1 MiB), width 6:
    //                                    6 × max(4 + 2, 4 + 3 + 1)   = 48 MiB
    //   to SFTP, width 4:                4 × max(4 + 2, 4 + 3 + 2)   = 36 MiB
    //   to OneDrive, width 4:            4 × max(4 + 2, 4 + 3 + 8.1) = 60.4 MiB
    //   to Google Drive, width 3:        3 × max(4 + 2, 4 + 3 + 8.1) = 45.3 MiB
    // (Summed, SFTP to OneDrive would be 4 × 17.1 = 68.4 MiB: the max rule is what keeps it inside.)
    // A Google document scanned at 4 MiB or less whose export size is adopted larger at transfer
    // time (Plan 3C D19) stays in the small lane but is streamed, not read into memory (`bufferUpTo`
    // compares the size adopted); at Drive's width 3 that is today's concurrency-3 case (exports
    // held within MAX_HELD_EXPORT_BYTES), the large lane's arithmetic below.
    // The large lane starts only after every small file settled. Per file in flight, streamed (no
    // B): P ≤ 3; D as above, but OneDrive and Drive hold a whole fragment (10 MiB on Graph, 8 on
    // Drive) plus the request's copy, 20 and 16 MiB, and Dropbox a simple upload's body and its
    // copy, 8 (≤ 4 MiB each); S ≤ 1, an SFTP source 2, a Drive export ≤ 10 (its pieces are let go
    // as the fragment fills, so on the way to OneDrive or Drive it is not added to D). At
    // job.concurrency 3: OneDrive 3 × (3 + 20 + 1) = 72 MiB (75 from SFTP), Drive 3 × (3 + 16 + 1)
    // = 60 (63 from SFTP), Dropbox 3 × (3 + 8 + 1) = 36 (39 from SFTP); with documents from Drive,
    // SFTP 45, and WebDAV, S3, pCloud and Dropbox 42. (Plan 3C Task 10's "about 63 MiB" for three
    // documents to Graph left the pipeline P out.)
    //
    // A stale attempt that goes on beside its retry (the fence's case): the retry copies one file
    // at a time (`fileWidthFor`, v0.1.1), streamed, so beside a first try at its worst (the larger
    // of its two lanes, never both) the two hold, in MiB, from an ordinary source / from SFTP:
    //   to WebDAV, S3, pCloud:  54 + (3 + 1 + 1) = 59     / 48 + 6 = 54
    //   to SFTP:                40 + (3 + 2 + 1) = 46     / 36 + 7 = 43
    //   to Dropbox:             36 + (3 + 8 + 1) = 48     / 39 + 13 = 52
    //   to Google Drive:        60 + (3 + 16 + 1) = 80    / 63 + 21 = 84
    //   to OneDrive:            72 + (3 + 20 + 1) = 96    / 75 + 25 = 100
    // From Google Drive, a document one at a time adds S = 10 to a destination that streams:
    // to WebDAV, S3, pCloud, Dropbox 42 + 14 = 56, SFTP 45 + 15 = 60, Drive and OneDrive as above.
    // All under the isolate's limit (128 MB); with a retry at job.concurrency 3 the last row
    // would be 72 + 72 = 144 / 150.
    // Not counted: the isolate's own baseline and buffers the collector has not released yet; a
    // second stale attempt (one more file each); a stale attempt that still runs when a later
    // step's first try starts (two first tries side by side, as before v0.1.1); and documents a
    // Drive source exported for a stat that then refused them (changed since the scan), which stay
    // held, unread, until the instance's budget needs the room (MAX_HELD_EXPORT_BYTES, 30 MiB per
    // provider instance: at most that much more in each attempt). Parts run one at a time elsewhere.
    // Also outside this sum: the Worker's own script holds the web UI, about 0.6 MB of source in
    // every isolate and up to about 2 MB once served (estimates; gate G1 of the plan
    // 2026-12-22-ctx-access measures them).
    // An item this attempt loses meanwhile answers "lost" and records nothing; answers are ignored.
    // `smallUpTo`: the step's timing counts files of at most SMALL_FILE_BYTES apart from larger
    // ones (`file.small`, `file.large`), wide or narrow; it changes nothing else.
    // A file alone in its attempt gets the step's time budget, and fails at once on the step's last try.
    // A retry that takes over one item of a former batch gets it too: harmless (such a file is at
    // most BATCH_BYTES, 1 GiB, and the budget is below the step's 1-hour timeout).
    const mine: TransferCtx = {
      ...ctx,
      claim,
      smallUpTo: SMALL_FILE_BYTES,
      ...(moveF ? { moveRefusesExisting: true } : {}),
      ...(items.length === 1
        ? { deadline: { at: stepStarted + WHOLE_STEP_BUDGET_MIN * 60_000, now: clock }, lastTry: attempt > RETRIES }
        : {}),
    };
    const width = smallWidthFor(ctx.job, ctx.src.capabilities, ctx.dst.capabilities, attempt, platformAttempt, tookOver, narrow);
    const most = fileWidthFor(ctx.job, attempt, platformAttempt, tookOver);
    const wide = width > most;
    // The Workflow's first try, retried by the platform (the attempt before it died: a timeout, a
    // crash, the isolate's memory), that would otherwise have been wide: it runs one file at a
    // time and says so in its result (`late`), and R21 counts it as a retried step (`attempts`'
    // `onRetry`).
    const late =
      attempt === 1 &&
      platformAttempt !== 1 &&
      smallWidthFor(ctx.job, ctx.src.capabilities, ctx.dst.capabilities, 1, 1, false, narrow) > ctx.job.concurrency;
    const small = wide ? items.filter((item) => item.size <= SMALL_FILE_BYTES) : [];
    const large = wide ? items.filter((item) => item.size > SMALL_FILE_BYTES) : items;
    const buffering: TransferCtx = { ...mine, bufferUpTo: SMALL_FILE_BYTES };
    // The step's timing line (src/engine/timing.ts): the files it transfers, how many took the
    // small lane, the width the attempt ran at, and each `transferWhole` call as `file`; and,
    // counted by `transferWhole` for each copy it made and recorded (Task 5c), the source and
    // destination bytes (`src.bytes`, `dst.bytes`) and each such file's time and source bytes by
    // its size class (`file.small` / `small.bytes`, `file.large` / `large.bytes`).
    const t = currentTimer();
    const each = (c: TransferCtx) =>
      t === null
        ? (item: RunItem) => transferWhole(c, item)
        : async (item: RunItem) => {
            const started = Date.now();
            try {
              return await transferWhole(c, item);
            } finally {
              t.add("file", Date.now() - started);
            }
          };
    if (t !== null) {
      t.count("files", items.length);
      t.count("small", small.length);
      t.count("wide", width);
    }
    if (wide) await forEachLimit(small, width, each(buffering));
    // A retry or a takeover, one file at a time, could need more than the step's hour where
    // several at once would not: past RETRY_START_MIN it starts no further file and the step ends
    // clean. What it left is still `active` with its claim, so the next batch step takes it over
    // (one at a time again, with an hour of its own). Every such step starts at least one file.
    // When one file keeps failing and every retry also hits this stop, batch-fail can
    // mark files the last attempts never reached; the next run tries them again.
    const again = isAgain(attempt, platformAttempt, tookOver);
    const stop = (left: number) => {
      if (clock() - stepStarted < RETRY_START_MIN * 60_000) return false;
      t?.count("files", -left); // the line counts the files the attempt started
      return true;
    };
    await forEachLimit(large, most, each(mine), again ? stop : undefined);
    const out: Out = { done: false };
    if (late) out.late = true;
    // The same counts in the step's own result (`t`, a short string), readable with `wrangler
    // workflows instances describe`; nothing reads it back.
    if (t !== null) out.t = compactTiming(t);
    return out;
  }

  /** The parts of one multipart item, generation by generation (see the header). True: given up. */
  private async multipart(hash: string, firstGen: number, firstCost: number, firstCap: number): Promise<boolean> {
    let g = firstGen;
    // The cost of one of the item's part steps, from its part size: `parts-next`'s, then each
    // `parts-begin`'s (the size its session was made with; a restart may have changed it).
    let partCostOfItem = firstCost;
    // The item's last generation, from step results only (determinism): `parts-next`'s, then each
    // `parts-begin`'s (a restart refreshes the snapshot's validator).
    let cap = firstCap;
    // The item's slow tries in this instance (plan 2026-11-29-pcloud-api, 10.7, R26): part step
    // results that answered retry with a slow code, across its parts and generations. From step
    // results only (determinism), as `cap`: a replay counts the same; a fresh instance starts at 0.
    let slowTries = 0;
    const countSlow = (code: string) => {
      if (code === SOURCE_TOO_SLOW_CODE || code === DESTINATION_TOO_SLOW_CODE) slowTries++;
    };
    const giveUp = async (error: string): Promise<true> => {
      await this.core(
        `parts-fail:${hash}:g${g}`,
        "transfer",
        COST.other,
        this.guarded(async (ctx) => {
          const item = await multipartItem(ctx, hash);
          if (item !== null) await failItem(ctx, item, error);
          return { ok: true };
        }),
      );
      return true;
    };

    for (;;) {
      // Reached only when a restart got past the last generation (a lost result); normally the
      // last generation fails the item itself (`noRestart`).
      if (g > cap) return giveUp(UPLOAD_KEPT_RESTARTING);
      await this.budget("transferring");
      const gen = g;
      const b = await this.perItem(
        `parts-begin:${hash}:g${gen}`,
        partCostOfItem,
        this.guarded(async (ctx) => {
          const item = await multipartItem(ctx, hash);
          if (item === null) return { gone: true };
          await beginParts(ctx, item);
          const now = await multipartItem(ctx, hash);
          return now === null
            ? { gone: true }
            : {
                total: now.partsTotal,
                done: now.partsDone,
                cap: restartCap(ctx.src.capabilities, now),
                partMib: await itemPartMib(ctx, now),
              };
        }),
      );
      const beginError = Flow.itemError(b);
      if (beginError !== null) return giveUp(beginError);
      if (b.gone === true) return false;
      // A result persisted by the previous version carries no cap: keep the one we have.
      cap = capOf(b, cap);
      // Nor a part size: keep the cost we have.
      if (typeof b.partMib === "number") partCostOfItem = partCost({ partSizeMib: b.partMib });

      let restarted = false;
      for (let k = b.done as number; k < (b.total as number); k++) {
        await this.budget("transferring");
        const r = await this.perItem(
          `part:${hash}:g${gen}:${k}`,
          partCostOfItem,
          (a) => {
            // The step's start, first, before the run is loaded and the providers are built
            // (`guarded`, `enter`): the part watch's deadline counts from it (10.7, m5).
            const stepStartedAt = (__testing.wholeStepClock ?? Date.now)();
            // The item's last slow try fails it on a verdict (I2). Never on the step's last try:
            // the retries' cap ends the item there with the same text (`persistedItemError`).
            const slowFails = slowTries >= SLOW_PART_TRIES - 1 && a <= RETRIES;
            return this.guarded(async (ctx) => {
              const item = await multipartItem(ctx, hash);
              if (item === null) return { gone: true };
              let res: Awaited<ReturnType<typeof transferPart>>;
              // Fewer parts done than this one's number: the file started over since (a restart
              // inside an attempt whose result was lost).
              if (item.partsDone < k) res = "restarted";
              else {
                const opts: TransferPartOptions = {
                  stepStartedAt,
                  now: __testing.wholeStepClock ?? Date.now,
                  ...(__testing.partWatchTimers === null ? {} : { timers: __testing.partWatchTimers }),
                  ...(slowFails ? { slowFails: true } : {}),
                  ...(gen >= restartCap(ctx.src.capabilities, item) ? { noRestart: UPLOAD_KEPT_RESTARTING } : {}),
                };
                res = await (__testing.transferPart ?? transferPart)(ctx, item, k, opts);
              }
              if (res === "ok") return { ok: true };
              if (res === "restarted") {
                await ctx.db
                  .prepare("UPDATE run_items SET attempts = MAX(attempts, ?) WHERE run_id = ? AND path = ?")
                  .bind(gen + 1, this.runId, item.path)
                  .run();
                return { restarted: true };
              }
              return { gone: true }; // failed, and recorded by the engine
            })();
          },
          undefined,
          countSlow,
        );
        const partError = Flow.itemError(r);
        if (partError !== null) return giveUp(partError);
        if (r.gone === true) return false;
        // A part sent is progress a fresh instance does not redo (parts-begin is redone).
        if (r.ok === true) this.worked = true;
        if (r.restarted === true) {
          restarted = true;
          break;
        }
      }
      if (restarted) {
        g++;
        continue;
      }

      await this.budget("transferring");
      const f = await this.perItem(
        `parts-finish:${hash}:g${gen}`,
        partCostOfItem,
        this.guarded(async (ctx) => {
          const item = await multipartItem(ctx, hash);
          if (item !== null) await finishParts(ctx, item);
          return { ok: true };
        }),
      );
      const finishError = Flow.itemError(f);
      if (finishError !== null) return giveUp(finishError);
      return false;
    }
  }

  /**
   * The mirror phase (see the header and src/engine/mirror.ts), under the status `transferring`.
   * Every step is a core step: an error no retry can fix, a bug, or D1 failing through every
   * retry ends the run `failed` — a run that cannot say what it deleted must stop. Every step is
   * safe to repeat, so a continuation resumes here cleanly: `mirror-check` answers from the
   * stored decision, the plan inserts nothing twice, a delete step takes only pending items and
   * counts each once. A delete step's last attempt fails the items a retryable error still holds
   * instead of rethrowing (`lastAttempt`).
   */
  private async mirror(): Promise<void> {
    await this.budget("transferring");
    const c = await this.core("mirror-check", "mirror", COST.other, this.guarded((ctx) => mirrorCheck(ctx)));
    if (c.next === "plan") {
      let after = 0;
      for (let i = 0; ; i++) {
        await this.budget("transferring");
        const cursor = after;
        const r = await this.core(
          `mirror-plan:${i}`,
          "mirror",
          COST.mirrorPlan,
          this.guarded((ctx) => (__testing.mirrorPlanStep ?? mirrorPlanStep)(ctx, cursor, __testing.mirrorPlanPage)),
        );
        if (r.done === true) break;
        // Fails closed (review C-1): only a complete plan may reach mirror-decide, or the size
        // limit would be measured on part of the candidates. A page that is not done must move
        // the cursor forward; anything else stops the run with nothing deleted.
        if (r.done !== false || typeof r.after !== "number" || r.after <= cursor) {
          return this.failRun("the run stopped: the mirror step failed (plan)");
        }
        after = r.after;
      }
      await this.budget("transferring");
      const d = await this.core("mirror-decide", "mirror", COST.other, this.guarded((ctx) => mirrorDecide(ctx)));
      if (d.go !== true) return;
    } else if (c.next !== "delete") {
      return;
    }
    for (let i = 0; ; i++) {
      await this.budget("transferring");
      const r = await this.core(`mirror-delete:${i}`, "mirror", COST.mirrorDelete, (attempt) =>
        this.guarded((ctx) => mirrorDeleteStep(ctx, { lastAttempt: attempt > RETRIES }))(),
      );
      if (r.done !== false) return;
      this.worked = true;
    }
  }

  /**
   * Deletes the temp name of every failed or still-active copy item, a page at a time by path
   * (the cursor between steps is the last row's id), on a destination with atomic moves. Best
   * effort: delete errors are swallowed and never logged, and a sweep step that fails in any way
   * ends the sweep. At finalize the steps are guarded and the first moves the run to
   * `finalizing`; after a cancel (`guard` false) they run on the cancelled run.
   */
  private async sweep(prefix: string, guard: boolean): Promise<void> {
    let after = 0;
    for (let i = 0; ; i++) {
      if (guard) await this.budget("finalizing");
      const first = i === 0;
      const cursor = after;
      const body = async (ctx: TransferCtx): Promise<Out> => {
        if (guard && first && !(await setStatus(ctx.db, this.runId, "finalizing"))) return refused(this.env, this.runId, "transfer");
        if (!ctx.dst.capabilities.atomicMove) return { more: false };
        const { results } = await ctx.db
          .prepare(
            `SELECT rowid AS id, dst_path, claim FROM run_items
             WHERE run_id = ?1 AND action = 'copy' AND status IN ('failed', 'active') AND dst_path IS NOT NULL
               AND path > COALESCE((SELECT path FROM run_items WHERE rowid = ?2 AND run_id = ?1), '')
             ORDER BY path LIMIT ?3`,
          )
          .bind(this.runId, cursor, SWEEP_PAGE)
          .all<{ id: number; dst_path: string; claim: string | null }>();
        await deleteTemps(ctx, results.map((r) => ({ dstPath: r.dst_path, claim: r.claim })));
        const last = results[results.length - 1];
        return results.length === SWEEP_PAGE && last !== undefined ? { more: true, after: last.id } : { more: false };
      };
      const fn = guard
        ? this.guarded(body)
        : async (): Promise<Out> => {
            const run = await getRun(this.env.DB, this.runId);
            if (run === null) return { more: false };
            let ctx: TransferCtx;
            try {
              ctx = await contextFor(this.env, run);
            } catch (e) {
              if (e instanceof ApiError) return { more: false };
              throw e;
            }
            return body(ctx);
          };
      const r = await this.do(`${prefix}:${i}`, COST.sweep, fn);
      if (isHalt(r)) throw new Stop(r.halt, kindOf(r));
      if (r.more !== true || typeof r.after !== "number") return;
      after = r.after;
    }
  }

  /**
   * Prunes the job's previous versions past its limits (see the header). Best effort, like the
   * sweep: a halt stops the instance; a connect failure no retry can fix (a code of
   * CONNECT_FATAL_CODES, which `codeOf` reports only for an error `connectFatal()` made: a changed
   * host key, a refused login) fails the run as it does in every other phase; any other failure
   * ends pruning for this run and the run still finalizes. The loop follows `more`/`after` and never goes back to the first row: rows
   * pruning keeps (a delete that failed, a path outside the versions folder) stay expired, so
   * "something is pending" alone would never end.
   */
  private async prune(): Promise<void> {
    await this.budget("finalizing");
    const m = await this.do("prune-mark", COST.other, this.guarded((ctx) => markVersions(ctx, Date.now())));
    if (isHalt(m)) throw new Stop(m.halt, kindOf(m));
    if (m.pending !== true) return;
    let after = 0;
    for (let i = 0; ; i++) {
      await this.budget("finalizing");
      const cursor = after;
      const r = await this.do(`prune:${i}`, COST.prune, this.guarded((ctx) => pruneVersions(ctx, cursor)));
      if (isHalt(r)) throw new Stop(r.halt, kindOf(r));
      if (isFatal(r)) {
        // A connect failure no retry can fix ends the run, as in every other phase; any other
        // error no retry fixes ends pruning only (best effort).
        if (isConnectFatalResult(r)) return this.failFatal("prune", r);
        return;
      }
      // Ending here is safe (best effort, unlike the mirror plan): expiredVersions pages by id, so
      // `after` only grows; one that does not ends pruning, and the rows wait for the next run.
      if (r.more !== true || typeof r.after !== "number" || r.after <= cursor) return;
      after = r.after;
    }
  }

  private async finalize(): Promise<RunStatus> {
    await this.sweep("sweep", true);
    await this.prune();
    await this.budget("finalizing");
    const r = await this.core(
      "finalize",
      "finalize",
      COST.other,
      this.guarded(async (ctx) => {
        const { db } = ctx;
        // Nothing should be left unfinished here; if anything is, it fails rather than vanish (its
        // size leaving bytes_total, as every failed transfer item's does).
        // An item still holding an upload session has its upload aborted and its session dropped.
        // A delete item still pending (the job's mirror switched off between the plan and the
        // decision) deleted nothing: it is skipped, counted nowhere (review M-7; Deviations 7:
        // only a failed deletion counts, in files_failed and files_total together).
        await failLeftoverParts(ctx, NOT_TRANSFERRED);
        await db.batch([
          db
            .prepare(
              `UPDATE runs SET files_failed = files_failed +
                 (SELECT COUNT(*) FROM run_items WHERE run_id = ?1 AND action <> 'delete' AND ${UNFINISHED}),
                 bytes_total = MAX(0, bytes_total -
                   (SELECT COALESCE(SUM(size), 0) FROM run_items WHERE run_id = ?1 AND action <> 'delete' AND ${UNFINISHED}))
               WHERE id = ?1`,
            )
            .bind(this.runId),
          db
            .prepare(`UPDATE run_items SET status = 'failed', error = ? WHERE run_id = ? AND action <> 'delete' AND ${UNFINISHED}`)
            .bind(NOT_TRANSFERRED, this.runId),
          db
            .prepare(`UPDATE run_items SET status = 'skipped', error = ? WHERE run_id = ? AND action = 'delete' AND ${UNFINISHED}`)
            .bind(NOT_DELETED_SKIPPED, this.runId),
        ]);
        await clearScanQueue(db, this.runId);
        const run = await getRun(db, this.runId);
        // Every return of this timed step carries its counts (the batch above has committed).
        if (run === null) return withTiming(halt("cancelled", "transfer"));
        const failed = run.filesFailed;
        const status: RunStatus = failed === 0 ? "succeeded" : ctx.job.strict ? "failed" : "succeeded_with_errors";
        const error = status === "failed" ? `${failed} file${failed === 1 ? "" : "s"} failed (strict job)` : undefined;
        // A cancel that landed during this step wins.
        if (!(await setStatus(db, this.runId, status, error, { unlessCancelling: true }))) {
          return withTiming(await refused(this.env, this.runId, "transfer"));
        }
        // A timed step (plan 2026-12-02 "fewer D1 writes", Task 1): its rows written, with the
        // scan queue's delete, are in `t`.
        return withTiming({ final: status });
      }),
    );
    return r.final as RunStatus;
  }

  // ------------------------------------------------------------------------------ verify runs

  /** A verify step body: runs `fn` on the run's read-only context unless the run halts (`enterVerify`). */
  private verifyGuarded(fn: (ctx: VerifyCtx) => Promise<Out>): () => Promise<Out> {
    return async () => {
      const c = await enterVerify(this.env, this.runId);
      return isHalt(c) ? c : fn(c);
    };
  }

  /**
   * The verify flow (Plan 3D decisions 10–15), after `start` (or `resume`): `verify-start` (the
   * totals), `verify:<i>` until done, `verify-finish`. Every one is a core step entered through
   * `enterVerify` (the destination only, read-only; the source is never opened), so a verify run
   * never runs the janitor, a scan, a plan, a batch, a mirror step, a sweep or pruning. A step
   * that advanced the run's position is progress for the continuation rule; its last attempt
   * records what it could not read instead of rethrowing (`lastAttempt`, as `mirror-delete`).
   * An answer `failed` (two exhausted pages in a row) ends the run VERIFY_KEPT_FAILING.
   */
  private async verify(): Promise<RunStatus> {
    await this.core("verify-start", "verify", COST.verify, this.verifyGuarded((ctx) => verifyStart(ctx)));
    for (let i = 0; ; i++) {
      await this.budget("transferring");
      const r = await this.core(`verify:${i}`, "verify", COST.verify, (attempt) =>
        this.verifyGuarded(async (ctx) => {
          try {
            const a = await verifyStep(ctx, { lastAttempt: attempt > RETRIES }, __testing.verifyLimits ?? {});
            return a.failed === true
              ? { done: false, failed: true, subrequests: a.subrequests }
              : { done: a.done, subrequests: a.subrequests };
          } catch (e) {
            const refusedObjects = objectsRefused(e);
            if (refusedObjects !== null) return refusedObjects;
            throw e;
          }
        })(),
      );
      if (r.failed === true) return this.failRun(VERIFY_KEPT_FAILING);
      if (r.done === true) break;
      this.worked = true; // the run's position moved on: a fresh instance does not redo this page
    }
    await this.budget("transferring");
    const f = await this.core("verify-finish", "verify", COST.verify, this.verifyGuarded((ctx) => this.finishVerify(ctx)));
    if (f.incomplete === true) return this.failRun("the run stopped: the verify step failed (incomplete)");
    if (f.unread === true) return this.failRun(VERIFY_NOTHING_READ);
    return f.final as RunStatus;
  }

  /**
   * → finalizing, then `succeeded` when nothing was damaged or left unverified, else
   * `succeeded_with_errors`, with TOO_MANY_FINDINGS when more problems were found than stored.
   * Guarded on the run's state: only a run whose position reached `done` finishes (a step that
   * answered done because the run ended elsewhere halts in `enterVerify`, never here). A run that
   * read nothing — a page exhausted its attempts (`exhausted` ≥ 1) and no object was verified or
   * found damaged — answers `unread` and fails VERIFY_NOTHING_READ (controller ruling): an
   * unreachable destination is not a successful verify. One object with its own permanent error
   * never counts as exhausted, so such a run still ends succeeded_with_errors.
   */
  private async finishVerify(ctx: VerifyCtx): Promise<Out> {
    const { db } = ctx;
    const state = parseVerifyState(ctx.run.verifyState);
    if (state.phase !== "done") return { incomplete: true };
    if (state.exhausted >= 1 && ctx.run.filesDone + ctx.run.filesFailed === 0) return { unread: true };
    if (!(await setStatus(db, this.runId, "finalizing"))) return refused(this.env, this.runId, "verify");
    const run = await getRun(db, this.runId);
    if (run === null) return halt("cancelled", "verify");
    const problems = run.filesFailed + run.filesSkipped;
    const status: RunStatus = problems === 0 ? "succeeded" : "succeeded_with_errors";
    const stmts = [setStatusStmt(db, this.runId, status, undefined, { unlessCancelling: true })];
    if (problems > VERIFY_MAX_FINDINGS) {
      // Lands with the status (a cancel that won leaves the run as the cancel left it).
      stmts.push(db.prepare("UPDATE runs SET warning = ?2 WHERE id = ?1 AND status = ?3").bind(this.runId, TOO_MANY_FINDINGS, status));
    }
    const [res] = await db.batch(stmts);
    // A cancel that landed during this step wins.
    if (res!.meta.changes !== 1) return refused(this.env, this.runId, "verify");
    return { final: status };
  }
}
