/**
 * The shell: a left menu (a top bar on narrow screens) around the current page. Routing lives in
 * router.tsx; the Worker's SPA fallback serves index.html for every non-API path, so deep links
 * and reloads land here too. Above every page, inside <main>, the banner naming the remotes that
 * need a reconnect (AttentionBanner), asked again on every page change.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { listJobs } from "./api.js";
import { AppContext } from "./app-context.js";
import { AttentionBanner } from "./components/AttentionBanner.js";
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { Browse } from "./pages/Browse.js";
import { JobEditor } from "./pages/JobEditor.js";
import { Jobs } from "./pages/Jobs.js";
import { Remotes } from "./pages/Remotes.js";
import { RunPage, RunsList } from "./pages/Run.js";
import { Settings } from "./pages/Settings.js";
import { Setup } from "./pages/Setup.js";
import { Link, navigate, useRoute, type Route } from "./router.js";

interface NavItem {
  to: string;
  label: string;
  pages: Route["page"][];
}

const NAV: NavItem[] = [
  { to: "/", label: "Setup", pages: ["setup"] },
  { to: "/remotes", label: "Remotes", pages: ["remotes"] },
  { to: "/jobs", label: "Jobs", pages: ["jobs", "job"] },
  { to: "/runs", label: "Runs", pages: ["runs"] },
  { to: "/browse", label: "Browse", pages: ["browse"] },
  { to: "/settings", label: "Settings", pages: ["settings"] },
];

const TITLES: Record<Route["page"], string> = {
  setup: "Setup",
  remotes: "Remotes",
  jobs: "Jobs",
  job: "Job",
  runs: "Runs",
  browse: "Browse",
  settings: "Settings",
  not_found: "Page not found",
};

/** A page with only a heading and a message (not found). */
function Placeholder(props: { title: string; children: ReactNode }) {
  return (
    <section className="page">
      <h1 tabIndex={-1}>{props.title}</h1>
      <div className="empty">{props.children}</div>
    </section>
  );
}

export function App() {
  const route = useRoute();
  const mainRef = useRef<HTMLElement>(null);
  const firstRender = useRef(true);
  /** null while unknown (loading or failed): the setup checklist stays reachable. */
  const [hasJobs, setHasJobs] = useState<boolean | null>(null);

  const refreshJobs = useCallback(() => {
    listJobs().then(
      (jobs) => setHasJobs(jobs.length > 0),
      () => setHasJobs(null),
    );
  }, []);
  useEffect(refreshJobs, [refreshJobs]);

  // The checklist is shown until a job exists; after that the start page is the job list.
  useEffect(() => {
    if (route.page === "setup" && hasJobs === true) navigate("/jobs", { replace: true });
  }, [route.page, hasJobs]);

  // After a client-side navigation, move focus to the new page's heading so screen readers
  // announce it and keyboard users start at the content.
  useEffect(() => {
    // Item pages start generic ("New job", "Run") and name the item once it loads (usePageTitle).
    const title = route.page === "job" ? (route.id === undefined ? "New job" : "Job") : route.page === "runs" && route.id !== undefined ? "Run" : TITLES[route.page];
    document.title = `${title} · StorageRelay`;
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    mainRef.current?.querySelector<HTMLElement>("h1")?.focus();
  }, [route]);

  const nav = NAV.filter((item) => item.to !== "/" || hasJobs !== true);
  const appState = useMemo(() => ({ refreshJobs }), [refreshJobs]);

  let page: ReactNode;
  switch (route.page) {
    case "setup":
      page = <Setup />;
      break;
    case "remotes":
      page = <Remotes />;
      break;
    case "jobs":
      page = <Jobs />;
      break;
    case "job":
      page = <JobEditor key={route.id ?? "new"} {...(route.id === undefined ? {} : { id: route.id })} />;
      break;
    case "runs":
      page = route.id === undefined ? <RunsList /> : <RunPage key={route.id} id={route.id} />;
      break;
    case "browse":
      page = "scope" in route ? <Browse scope={route.scope} id={route.id} /> : <Browse />;
      break;
    case "settings":
      page = <Settings />;
      break;
    case "not_found":
      page = (
        <Placeholder title="Page not found">
          There is nothing at this address. <Link to="/jobs">Go to Jobs</Link>.
        </Placeholder>
      );
      break;
  }

  return (
    <AppContext.Provider value={appState}>
      <div className="shell">
        <a className="skip-link" href="#main">
          Skip to content
        </a>
        <header className="sidebar">
          <Link to={hasJobs === true ? "/jobs" : "/"} className="brand">
            <svg className="brand-icon" width="22" height="22" viewBox="0 0 64 64" aria-hidden="true" focusable="false">
              <rect width="64" height="64" rx="14" fill="#0F766E" />
              <g transform="translate(9 9) scale(0.71875)" fill="#FFFFFF">
                <circle cx="11" cy="53" r="6" fill="none" stroke="#FFFFFF" strokeWidth="4.5" />
                <circle cx="53" cy="11" r="6.5" />
                <path fillRule="evenodd" d="M31.293 45.435 L45.435 31.293 A9 9 0 0 0 32.707 18.565 L18.565 32.707 A9 9 0 0 0 31.293 45.435 Z M30 31.69 A4.2 4.2 0 1 1 34 31.69 L35.3 37.5 L28.7 37.5 Z" />
              </g>
            </svg>
            StorageRelay
          </Link>
          <nav aria-label="Main">
            <ul className="nav-list">
              {nav.map((item) => {
                const current = item.pages.includes(route.page);
                return (
                  <li key={item.to}>
                    <Link to={item.to} className={current ? "nav-link active" : "nav-link"} current={current}>
                      {item.label}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </nav>
        </header>
        <main id="main" ref={mainRef} className="main" tabIndex={-1}>
          <AttentionBanner path={location.pathname} />
          {/* Keyed by the path: another page gets a fresh boundary, so one failure does not stick. */}
          <ErrorBoundary key={location.pathname} scope="page">
            {page}
          </ErrorBoundary>
        </main>
      </div>
    </AppContext.Provider>
  );
}
