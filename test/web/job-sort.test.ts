// The jobs list's order (plan 2026-11-29-pcloud-api, 10.10): newest first by default, or by name.
import { describe, expect, it } from "vitest";
import { DEFAULT_JOB_SORT, JOB_SORTS, jobSortOf, sortJobs, withJobSort } from "../../web/src/job-sort.js";

/** The Jobs page's source, as text (inlined by Vite at test time). */
const jobsPage = Object.values(
  import.meta.glob("../../web/src/pages/Jobs.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>,
)[0];

/** The Browse page's source, as text. */
const browsePage = Object.values(
  import.meta.glob("../../web/src/pages/Browse.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>,
)[0];

const job = (id: string, name: string, createdAt: number) => ({ id, name, createdAt });
const ids = (jobs: readonly { id: string }[]) => jobs.map((j) => j.id);

describe("sortJobs", () => {
  it("the default is newest first", () => {
    expect(DEFAULT_JOB_SORT).toBe("newest");
    const jobs = [job("a", "B", 1_000), job("b", "A", 3_000), job("c", "C", 2_000)];
    expect(ids(sortJobs(jobs))).toEqual(["b", "c", "a"]);
    expect(ids(sortJobs(jobs, "newest"))).toEqual(["b", "c", "a"]);
  });

  it("newest: the job created last first; ties by id", () => {
    const jobs = [job("j2", "x", 5), job("j3", "y", 9), job("j1", "z", 5), job("j0", "w", 1)];
    expect(ids(sortJobs(jobs, "newest"))).toEqual(["j3", "j1", "j2", "j0"]);
  });

  it("newest is not the API's order (by name, case-sensitive)", () => {
    // listJobs answers ORDER BY name, id: "Zeta" (made last) comes after "Alpha" and before "alpha".
    const api = [job("1", "Alpha", 100), job("3", "Zeta", 300), job("2", "alpha", 200)];
    expect(ids(sortJobs(api, "newest"))).toEqual(["3", "2", "1"]);
  });

  it("name: without regard to case, numbers in number order", () => {
    const jobs = [job("a", "job 10", 1), job("b", "Job 2", 2), job("c", "job 1", 3), job("d", "Archive", 4), job("e", "photos", 5)];
    expect(sortJobs(jobs, "name").map((j) => j.name)).toEqual(["Archive", "job 1", "Job 2", "job 10", "photos"]);
  });

  it("name: ties by the name as written, then by id", () => {
    const jobs = [job("z", "photos", 1), job("y", "Photos", 2), job("x", "photos", 3), job("w", "PHOTOS", 4)];
    // "PHOTOS" < "Photos" < "photos" by code unit; the two "photos" by id.
    expect(ids(sortJobs(jobs, "name"))).toEqual(["w", "y", "x", "z"]);
  });

  it("the input array is not changed", () => {
    const jobs = [job("a", "b", 1), job("b", "a", 2)];
    const before = [...jobs];
    const out = sortJobs(jobs, "name");
    expect(jobs).toEqual(before);
    expect(out).not.toBe(jobs);
    sortJobs(jobs, "newest");
    expect(jobs).toEqual(before);
  });

  it("keeps every field of the jobs it is given", () => {
    const full = { ...job("a", "n", 1), srcRemoteId: "r1" };
    expect(sortJobs([full])[0]).toBe(full);
  });
});

describe("the Sort choice and history.state", () => {
  it("the choices, in order", () => {
    expect(JOB_SORTS).toEqual([
      { value: "newest", label: "Newest first" },
      { value: "name", label: "Name" },
    ]);
  });

  it("jobSortOf reads { jobsSort } and gives the default for anything else", () => {
    expect(jobSortOf({ jobsSort: "name" })).toBe("name");
    expect(jobSortOf({ jobsSort: "newest" })).toBe("newest");
    for (const state of [null, undefined, "name", 1, [], {}, { jobsSort: "NAME" }, { jobsSort: "oldest" }, { jobsSort: 1 }, { path: "x" }]) {
      expect(jobSortOf(state), JSON.stringify(state) ?? "undefined").toBe("newest");
    }
  });

  it("withJobSort sets the choice and keeps the state's other fields", () => {
    expect(withJobSort(null, "name")).toEqual({ jobsSort: "name" });
    expect(withJobSort({ other: 1, jobsSort: "name" }, "newest")).toEqual({ other: 1, jobsSort: "newest" });
    expect(withJobSort(["x"], "name")).toEqual({ jobsSort: "name" });
    expect(jobSortOf(withJobSort({ path: "a" }, "name"))).toBe("name");
  });
});

describe("the pages", () => {
  it("the Jobs page sorts its list with the choice, keeps it in history.state (replaced) and has a labelled Sort select", () => {
    const source = jobsPage ?? "";
    expect(source).toContain("useState<JobSort>(() => jobSortOf(history.state))");
    expect(source).toContain("sortJobs(data.jobs, sort)");
    expect(source).toContain("history.replaceState(withJobSort(history.state, value)");
    expect(source).not.toContain("history.pushState");
    expect(source).not.toContain("localStorage");
    expect(source).toMatch(/<label htmlFor=\{sortId\}>Sort<\/label>\s*<select id=\{sortId\}/);
    // The cards are the sorted list, not the API's order.
    expect(source).toContain("{sorted.map((job) => (");
    expect(source).not.toContain("{data.jobs.map((job) => (");
  });

  it("Browse's list of jobs uses the same function with the default", () => {
    const source = browsePage ?? "";
    expect(source).toContain("{sortJobs(data.jobs).map((j) => (");
  });
});
