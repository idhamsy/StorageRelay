/**
 * The Setup checklist's steps 3 and 4 (pages/Setup.tsx), from what the page loaded itself: the
 * remotes and the jobs, each a count, "loading" or "error". Pure; tested in
 * test/web/setup-steps.test.ts.
 *
 * The page reads the job list itself (Gate B of the Dropbox plan, FINDING 8): the shell shows it
 * at "/" until its own job check says a job exists, so it also shows while that check is loading
 * or after it failed, on an instance that may have many jobs. Step 4 is then never "to do"
 * before the jobs have answered, and a failed check is "needs attention", never a call to action.
 */

export type StepStatus = "done" | "warn" | "todo" | "pending";

/** A count the page loaded, or where its request stands. */
export type Loaded = number | "loading" | "error";

const statusOf = (loaded: Loaded): StepStatus =>
  loaded === "loading" ? "pending" : loaded === "error" ? "warn" : loaded > 0 ? "done" : "todo";

/**
 * Step 3 (a remote) and step 4 (a job), and the current step: 3 while no remote exists, 4 once
 * one does and the jobs answered none, else 0 (none: no call to action).
 */
export function setupSteps(remotes: Loaded, jobs: Loaded): { remote: StepStatus; job: StepStatus; current: 0 | 3 | 4 } {
  const remote = statusOf(remotes);
  const job = statusOf(jobs);
  const current = job === "done" ? 0 : remote === "todo" ? 3 : remote === "done" && job === "todo" ? 4 : 0;
  return { remote, job, current };
}

/** Step 4's text once jobs exist. */
export function jobsLine(count: number): string {
  return count === 1 ? "You have 1 job. Open Jobs to run or change it." : `You have ${count} jobs. Open Jobs to run or change them.`;
}

export const SETUP_LEDE = "This page shows until you have created your first job.";
export const SETUP_DONE_LEDE = "Setup is done: you have created a job.";

/**
 * Whether the page's own list has jobs. The page then calls the shell's `refreshJobs` (review of
 * 2a61807, I2): after a failed shell check nothing else asks again, so the shell would keep the
 * page at "/" with Setup in the nav. The shell redirects to /jobs when that second check succeeds.
 */
export function jobsExist(jobs: Loaded): boolean {
  return typeof jobs === "number" && jobs > 0;
}

/** The line under the page's heading. */
export function setupLede(jobs: Loaded): string {
  return jobsExist(jobs) ? SETUP_DONE_LEDE : SETUP_LEDE;
}
