// Gate B of the Dropbox plan, FINDING 8 (owner, 2026-12-01): the Setup page showed step 4 "Create
// your first job" as still to do on an instance with many jobs. Its status was never read from
// the jobs: the page shows whenever the shell's own job check is still loading or failed. The
// page now reads the job list itself (web/src/setup-steps.ts decides each step's status).
import { describe, expect, it } from "vitest";
import type { Identity } from "../../web/src/api.js";
import { accessStep, jobsExist, jobsLine, SETUP_DONE_LEDE, SETUP_LEDE, setupLede, setupSteps } from "../../web/src/setup-steps.js";

/** The Setup page's source, as text (inlined by Vite at test time). */
const setupPage = Object.values(
  import.meta.glob("../../web/src/pages/Setup.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>,
)[0];

describe("accessStep (step 1)", () => {
  const platform: Identity = { mode: "access", email: "you@example.com", teamDomain: null };
  const token: Identity = { mode: "access", email: "you@example.com", teamDomain: "myteam.cloudflareaccess.com" };
  const dev: Identity = { mode: "dev" };

  it.each<[string, Identity | null, boolean, boolean, ReturnType<typeof accessStep>]>([
    ["platform mode", platform, false, true, { status: "done", throughAccess: true, showOneUser: true }],
    ["platform mode, no valid address", platform, false, false, { status: "warn", throughAccess: true, showOneUser: true }],
    ["token mode", token, true, true, { status: "done", throughAccess: true, showOneUser: true }],
    ["token mode, no valid address", token, true, false, { status: "warn", throughAccess: true, showOneUser: true }],
    ["dev bypass, variables set", dev, true, true, { status: "done", throughAccess: false, showOneUser: true }],
    ["dev bypass, variables set, no valid address", dev, true, false, { status: "warn", throughAccess: false, showOneUser: true }],
    ["dev bypass, no variables", dev, false, true, { status: "warn", throughAccess: false, showOneUser: false }],
    ["dev bypass, nothing set", dev, false, false, { status: "warn", throughAccess: false, showOneUser: false }],
    ["no identity, variables set", null, true, true, { status: "warn", throughAccess: false, showOneUser: false }],
    ["no identity, nothing set", null, false, false, { status: "warn", throughAccess: false, showOneUser: false }],
  ])("%s", (_name, identity, accessConfigured, allowedEmailSet, expected) => {
    expect(accessStep({ identity, accessConfigured, allowedEmailSet })).toEqual(expected);
  });

  it("before the settings answer it is checking, after a failure it needs attention", () => {
    expect(accessStep("loading")).toEqual({ status: "pending", throughAccess: false, showOneUser: false });
    expect(accessStep("error")).toEqual({ status: "warn", throughAccess: false, showOneUser: false });
  });

  it("the Setup page takes step 1 from accessStep and decides nothing from accessConfigured itself", () => {
    expect(setupPage).toContain("accessStep(");
    expect(setupPage).not.toContain("accessConfigured");
  });
});

describe("setupSteps", () => {
  it("jobs exist: step 4 is done and no step is current, whatever the remotes' check says", () => {
    expect(setupSteps(2, 5)).toEqual({ remote: "done", job: "done", current: 0 });
    expect(setupSteps(2, 1)).toEqual({ remote: "done", job: "done", current: 0 });
    expect(setupSteps("loading", 5)).toEqual({ remote: "pending", job: "done", current: 0 });
    expect(setupSteps("error", 5)).toEqual({ remote: "warn", job: "done", current: 0 });
  });

  it("no job yet: step 4 is the current step once a remote exists; step 3 while none does", () => {
    expect(setupSteps(2, 0)).toEqual({ remote: "done", job: "todo", current: 4 });
    expect(setupSteps(1, 0)).toEqual({ remote: "done", job: "todo", current: 4 });
    expect(setupSteps(0, 0)).toEqual({ remote: "todo", job: "todo", current: 3 });
  });

  it("while the jobs load, step 4 is 'checking' and never the current step (no 'Create a job' before the answer)", () => {
    expect(setupSteps(2, "loading")).toEqual({ remote: "done", job: "pending", current: 0 });
    expect(setupSteps("loading", "loading")).toEqual({ remote: "pending", job: "pending", current: 0 });
    // No remote at all: adding one is the next step whatever the jobs say.
    expect(setupSteps(0, "loading")).toEqual({ remote: "todo", job: "pending", current: 3 });
  });

  it("a failed check is 'needs attention', never 'to do' with a call to action", () => {
    expect(setupSteps(2, "error")).toEqual({ remote: "done", job: "warn", current: 0 });
    expect(setupSteps("error", 0)).toEqual({ remote: "warn", job: "todo", current: 0 });
    expect(setupSteps("error", "error")).toEqual({ remote: "warn", job: "warn", current: 0 });
    expect(setupSteps(0, "error")).toEqual({ remote: "todo", job: "warn", current: 3 });
  });
});

describe("the Setup texts", () => {
  it("jobsLine counts the jobs", () => {
    expect(jobsLine(1)).toBe("You have 1 job. Open Jobs to run or change it.");
    expect(jobsLine(5)).toBe("You have 5 jobs. Open Jobs to run or change them.");
  });

  it("the lede says the page shows until a job exists, and that setup is done once one does", () => {
    expect(SETUP_LEDE).toBe("This page shows until you have created your first job.");
    expect(SETUP_DONE_LEDE).toBe("Setup is done: you have created a job.");
    expect(setupLede(0)).toBe(SETUP_LEDE);
    expect(setupLede("loading")).toBe(SETUP_LEDE);
    expect(setupLede("error")).toBe(SETUP_LEDE);
    expect(setupLede(3)).toBe(SETUP_DONE_LEDE);
  });
});

describe("the Setup page", () => {
  it("reads the job list itself and decides the steps with setupSteps", () => {
    const source = setupPage ?? "";
    expect(source).not.toBe("");
    expect(source).toMatch(/import \{[^}]*\blistJobs\b[^}]*\} from "\.\.\/api\.js";/);
    expect(source).toContain("setupSteps(");
    expect(source).toContain("jobsLine(");
    expect(source).toContain("setupLede(");
    // The old status that never looked at the jobs is gone.
    expect(source).not.toContain('remotes.state === "loading" ? "pending" : "todo"');
  });

  it("offers 'Create a job' only as the current step's call to action, and 'Go to Jobs' once jobs exist or their check failed", () => {
    const source = setupPage ?? "";
    expect(source).toMatch(/<Link to="\/jobs" className="button">\s*Go to Jobs\s*<\/Link>/);
    expect(source).toMatch(/current === 4[\s\S]*<Link to="\/jobs\/new" className="button button-primary">\s*Create a job\s*<\/Link>/);
  });
});

// Review of 2a61807, I2: after the shell's own job check failed, nothing asked again, so the page
// stayed (heading "Welcome", nav still listing Setup) although its own list had jobs. The page
// now tells the shell once its list has jobs; the shell redirects when its second check succeeds.
describe("the Setup page tells the shell when its own list has jobs", () => {
  it("jobsExist: true only for a count above 0", () => {
    expect(jobsExist(1)).toBe(true);
    expect(jobsExist(5)).toBe(true);
    expect(jobsExist(0)).toBe(false);
    expect(jobsExist("loading")).toBe(false);
    expect(jobsExist("error")).toBe(false);
  });

  it("calls refreshJobs from the app state in an effect that runs once per change of jobsExist (no loop)", () => {
    const source = setupPage ?? "";
    expect(source).toContain('import { useAppState } from "../app-context.js";');
    expect(source).toContain("const { refreshJobs } = useAppState();");
    expect(source).toContain("const hasJobs = jobsExist(jobCount);");
    expect(source).toMatch(/useEffect\(\(\) => \{\s*if \(hasJobs\) refreshJobs\(\);\s*\}, \[hasJobs, refreshJobs\]\);/);
    // The done state and its "Go to Jobs" link stay for a shell whose second check fails too.
    expect(source).toContain("jobsLine(jobCount)");
  });
});
