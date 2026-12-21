/**
 * First-run checklist (spec §9.1): Cloudflare Access (with the one-user line: the app has one
 * user, never an address but the signed-in one), the encryption key's fingerprint, the
 * first remote, then a second remote and a job. The shell shows it at "/" until a job exists.
 * The first unfinished step is the current one: highlighted, with the call to action. The page
 * reads the job list itself (setup-steps.ts): the shell also shows it while its own job check is
 * loading or after it failed, so step 4 says what the jobs answered. Once that list has jobs, the
 * page asks the shell to check again, so the shell redirects to /jobs (it stays when that fails).
 */
import { useEffect, useState, type ReactNode } from "react";
import { ApiFailure, getSettings, listJobs, listRemotes, type PublicRemote, type Settings } from "../api.js";
import { useAppState } from "../app-context.js";
import { Link } from "../router.js";
import { jobsExist, jobsLine, type Loaded, setupLede, setupSteps, type StepStatus } from "../setup-steps.js";
import { oneUserLine } from "../text.js";

type Load<T> = { state: "loading" } | { state: "ok"; value: T } | { state: "error"; message: string };

function messageOf(err: unknown): string {
  return err instanceof ApiFailure ? err.message : "Something went wrong — reload the page";
}

function useLoad<T>(load: () => Promise<T>): Load<T> {
  const [result, setResult] = useState<Load<T>>({ state: "loading" });
  useEffect(() => {
    let live = true;
    load().then(
      (value) => live && setResult({ state: "ok", value }),
      (err: unknown) => live && setResult({ state: "error", message: messageOf(err) }),
    );
    return () => {
      live = false;
    };
  }, [load]);
  return result;
}

type Status = StepStatus;

const STATUS_TEXT: Record<Status | "current", string> = {
  done: "done",
  warn: "needs attention",
  todo: "to do",
  pending: "checking",
  current: "next step",
};

function Step(props: {
  n: number;
  status: Status;
  current: boolean;
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  const icon = props.status === "done" ? "✓" : props.status === "warn" ? "!" : String(props.n);
  const classes = ["check", `check-${props.status}`, props.current ? "check-current" : ""].filter(Boolean).join(" ");
  return (
    <li className={classes} aria-current={props.current ? "step" : undefined}>
      <span className="check-icon" aria-hidden="true">
        {icon}
      </span>
      <div className="check-body">
        <h2 className="check-title">
          {props.title}
          <span className="visually-hidden"> — {STATUS_TEXT[props.current ? "current" : props.status]}</span>
        </h2>
        {props.children}
      </div>
      {props.action}
    </li>
  );
}

/** "A", "A and B", "A, B and 2 more". */
function namesOf(remotes: PublicRemote[]): string {
  const names = remotes.map((r) => r.name);
  if (names.length <= 2) return names.join(" and ");
  return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}

/** The mockup's "Signed in as you@company.com through myteam.cloudflareaccess.com". */
function SignedIn({ settings }: { settings: Settings }) {
  const identity = settings.identity;
  if (identity === null) return null;
  if (identity.mode === "dev") {
    return <p className="check-text">Development mode — signed in through the local bypass, not Cloudflare Access.</p>;
  }
  return (
    <p className="check-text">
      Signed in as <span className="check-strong">{identity.email}</span> through <code>{identity.teamDomain}</code>
    </p>
  );
}

const loadSettings = () => getSettings();
const loadRemotes = () => listRemotes();
const loadJobs = () => listJobs();

/** A load as setupSteps takes it: the count, or where the request stands. */
function countOf(load: Load<unknown[]>): Loaded {
  return load.state === "ok" ? load.value.length : load.state;
}

export function Setup() {
  const settings = useLoad<Settings>(loadSettings);
  const remotes = useLoad(loadRemotes);
  const jobs = useLoad(loadJobs);
  const { refreshJobs } = useAppState();

  const list = remotes.state === "ok" ? remotes.value : [];
  const accessStatus: Status =
    settings.state === "loading"
      ? "pending"
      : settings.state === "ok" && settings.value.accessConfigured && settings.value.allowedEmailSet
        ? "done"
        : "warn";
  const keyStatus: Status = settings.state === "loading" ? "pending" : settings.state === "ok" ? "done" : "warn";
  const jobCount = countOf(jobs);
  const hasJobs = jobsExist(jobCount);
  // The shell's own check may have failed and never ask again: tell it (once per change).
  useEffect(() => {
    if (hasJobs) refreshJobs();
  }, [hasJobs, refreshJobs]);
  const { remote: remoteStatus, job: jobStatus, current } = setupSteps(countOf(remotes), jobCount);
  const needsSecondRemote = list.length < 2;

  return (
    <section className="page">
      <div className="page-head">
        <h1 tabIndex={-1}>Welcome — let's finish setting up</h1>
        <p className="lede">{setupLede(jobCount)}</p>
      </div>

      <div aria-live="polite" className="live">
        {settings.state === "error" && <p className="alert alert-error">{settings.message}</p>}
        {remotes.state === "error" && settings.state !== "error" && <p className="alert alert-error">{remotes.message}</p>}
        {jobs.state === "error" && settings.state !== "error" && remotes.state !== "error" && (
          <p className="alert alert-error">{jobs.message}</p>
        )}
      </div>

      <ol className="checklist" aria-label="Setup steps">
        <Step
          n={1}
          status={accessStatus}
          current={false}
          title={
            settings.state !== "ok"
              ? "Cloudflare Access"
              : settings.value.accessConfigured
                ? "Protected by Cloudflare Access"
                : "Cloudflare Access is not configured"
          }
        >
          {settings.state === "ok" && <SignedIn settings={settings.value} />}
          {settings.state === "ok" && settings.value.accessConfigured && (
            <>
              <p className="check-text">Every request is checked by your Cloudflare Access application before it reaches the app.</p>
              <p className="check-text">
                {oneUserLine(settings.value.allowedEmailSet, settings.value.identity?.mode === "access")}
              </p>
            </>
          )}
          {settings.state === "ok" && !settings.value.accessConfigured && (
            <p className="check-text">
              You are in through the local development bypass. Set <code>ACCESS_TEAM_DOMAIN</code>,{" "}
              <code>ACCESS_AUD</code> and <code>ALLOWED_EMAILS</code> before deploying, or the deployed app refuses every
              request.
            </p>
          )}
          {settings.state === "loading" && <p className="check-text">Checking…</p>}
          {settings.state === "error" && <p className="check-text">Access could not be checked.</p>}
        </Step>

        <Step n={2} status={keyStatus} current={false} title={settings.state === "ok" ? "Encryption key is set" : "Encryption key"}>
          {settings.state === "ok" ? (
            <>
              <p className="check-text">
                Key fingerprint <code>{settings.value.fingerprint}</code>. Write this down next to where you saved the key —
                it tells you which key opens which backup.
              </p>
              <p className="callout-warn">
                The app never shows the key itself. If you lose it, your backups cannot be decrypted by anyone.
              </p>
            </>
          ) : (
            <p className="check-text">{settings.state === "loading" ? "Checking…" : "The key could not be checked."}</p>
          )}
        </Step>

        <Step
          n={3}
          status={remoteStatus}
          current={current === 3}
          title="Add your first remote"
          {...(current === 3
            ? {
                action: (
                  <Link to="/remotes" className="button button-primary">
                    Add a remote
                  </Link>
                ),
              }
            : {})}
        >
          <p className="check-text">
            {remotes.state === "error"
              ? "Your remotes could not be checked."
              : list.length > 0
                ? `${namesOf(list)} added`
                : "A remote is storage to back up from or to: an S3-compatible bucket (R2, B2, Wasabi, AWS, MinIO), a WebDAV server (Nextcloud, Hetzner, Koofr) or an SFTP server."}
          </p>
        </Step>

        <Step
          n={4}
          status={jobStatus}
          current={current === 4}
          title={jobStatus === "todo" && needsSecondRemote ? "Add a second remote and create a job" : "Create your first job"}
          {...(current === 4
            ? {
                action: needsSecondRemote ? (
                  <Link to="/remotes" className="button button-primary">
                    Add a second remote
                  </Link>
                ) : (
                  <Link to="/jobs/new" className="button button-primary">
                    Create a job
                  </Link>
                ),
              }
            : jobStatus === "done" || jobStatus === "warn"
              ? {
                  action: (
                    <Link to="/jobs" className="button">
                      Go to Jobs
                    </Link>
                  ),
                }
              : {})}
        >
          <p className="check-text">
            {typeof jobCount === "number" && jobCount > 0
              ? jobsLine(jobCount)
              : jobCount === "error"
                ? "Your jobs could not be checked."
                : "A job copies from one remote to another — encrypted, decrypted, or as-is."}
          </p>
        </Step>
      </ol>

      {settings.state === "ok" && <p className="muted small">Version {settings.value.version}</p>}
    </section>
  );
}
