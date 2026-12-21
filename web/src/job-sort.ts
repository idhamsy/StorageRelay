/**
 * The order of the jobs list (plan 2026-11-29-pcloud-api, 10.10). The API answers jobs by name as
 * written (`listJobs`, `src/db/jobs.ts`, case-sensitive), and the settings export keeps that order;
 * the pages sort for themselves:
 * - "newest" (the default): the job created last first, ties by id. By when the job was made, not
 *   by its last run (OQ-9), so the list stays still while runs come and go.
 * - "name": without regard to case and with numbers in number order ("job 2" before "job 10"),
 *   ties by the name as written and then by id.
 *
 * The Jobs page keeps its choice in `history.state` (`{ jobsSort }`, replaced, never pushed), so it
 * holds while the page is open and across a reload; the router carries no query and the web app
 * keeps nothing in `localStorage`. Browse's list of jobs uses the default.
 */
import type { Job } from "./api.js";

export type JobSort = "newest" | "name";

export const DEFAULT_JOB_SORT: JobSort = "newest";

/** The choices, in the order the Sort select shows them. */
export const JOB_SORTS: readonly { value: JobSort; label: string }[] = [
  { value: "newest", label: "Newest first" },
  { value: "name", label: "Name" },
];

const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

type Sortable = Pick<Job, "id" | "name" | "createdAt">;

/** A sorted copy of `jobs`; the input array is not changed. */
export function sortJobs<T extends Sortable>(jobs: readonly T[], mode: JobSort = DEFAULT_JOB_SORT): T[] {
  const compare =
    mode === "name"
      ? (a: T, b: T) => collator.compare(a.name, b.name) || byCodeUnit(a.name, b.name) || byCodeUnit(a.id, b.id)
      : (a: T, b: T) => b.createdAt - a.createdAt || byCodeUnit(a.id, b.id);
  return [...jobs].sort(compare);
}

/** Whether `value` is one of the sort choices. */
export function isJobSort(value: unknown): value is JobSort {
  return value === "newest" || value === "name";
}

/** The sort the Jobs page keeps in `history.state`; the default for anything else. */
export function jobSortOf(state: unknown): JobSort {
  if (typeof state !== "object" || state === null) return DEFAULT_JOB_SORT;
  const value = (state as { jobsSort?: unknown }).jobsSort;
  return isJobSort(value) ? value : DEFAULT_JOB_SORT;
}

/** `state` with the Jobs page's sort set (other fields kept when it is a plain object). */
export function withJobSort(state: unknown, mode: JobSort): { jobsSort: JobSort } {
  const base = typeof state === "object" && state !== null && !Array.isArray(state) ? (state as Record<string, unknown>) : {};
  return { ...base, jobsSort: mode };
}
