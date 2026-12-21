/**
 * A run as `GET /api/runs/:id` returns it. Types only, with no DOM or fetch dependency, so the
 * workerd tests can use the UI's progress maths (progress.ts) on real API answers.
 */

export type RunStatus =
  | "queued"
  | "scanning"
  | "planning"
  | "transferring"
  | "finalizing"
  | "succeeded"
  | "succeeded_with_errors"
  | "failed"
  | "cancelling"
  | "cancelled";

/** What a run does: copy the job's files, or check the copies already at the destination (Plan 3D). */
export type RunKind = "transfer" | "verify";
/** A verify run's depth: stat and header (quick), or every byte (full). */
export type VerifyMode = "quick" | "full";

/**
 * A verify run reuses the statuses and counters: `transferring` is checking, `files_done` the
 * objects verified, `files_failed` the problems, `files_skipped` the objects not verified, and
 * `bytes_*` (full only) the stored bytes checked. Its position is never sent.
 */
export interface Run {
  id: string;
  jobId: string;
  kind: RunKind;
  /** The verify depth; null on a transfer run. */
  verifyMode: VerifyMode | null;
  workflowInstanceId: string | null;
  status: RunStatus;
  filesTotal: number;
  filesDone: number;
  filesSkipped: number;
  filesFailed: number;
  bytesTotal: number;
  bytesDone: number;
  /** Destination files the run deleted (mirror). A failed deletion counts in filesFailed and filesTotal instead. */
  filesDeleted: number;
  /** Files the scan found unchanged (counted in filesSkipped too); they are never listed as items. */
  filesUnchanged: number;
  /** A fixed, user-facing message (never a path or a credential). */
  error: string | null;
  /** A fixed note on a run that otherwise went fine, e.g. why mirror deletions were skipped. */
  warning: string | null;
  /** The mirror phase's outcome: null (not reached or nothing to delete), "go", or "skipped:<code>". */
  mirrorState: string | null;
  /**
   * On a run skipped as "skipped:too_many": the deletions it would have made. "Run now and allow
   * large deletions" approves exactly this many for the next run (else null).
   */
  mirrorPending: number | null;
  /** On a run started with the approval: the most deletions it may make (else null). */
  allowDeleteMax: number | null;
  triggeredBy: "manual" | "schedule";
  createdBy: string;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  percent: number;
  /** True on a finished copy run older than the job's newest whole ones: unchanged and unreached files are no longer listed. Only from GET /api/runs/:id. */
  itemsTrimmed?: boolean;
}
