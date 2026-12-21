/**
 * Path routing with history.pushState (no hash): / (setup checklist), /remotes, /jobs,
 * /jobs/new and /jobs/:id (the job editor), /runs, /runs/:id, /browse, /browse/job/:id,
 * /browse/remote/:id, /settings. The Worker's SPA fallback serves index.html for all of them.
 * No folder path is ever part of a URL: Browse keeps its folder in `history.state`.
 */
import { useEffect, useState, type MouseEvent, type ReactNode } from "react";

export type Route =
  | { page: "setup" }
  | { page: "remotes" }
  | { page: "jobs" }
  /** The job editor: a new job without `id`. */
  | { page: "job"; id?: string }
  | { page: "runs"; id?: string }
  /** Browse: the chooser (no scope), or a job's backup or a remote. */
  | { page: "browse" }
  | { page: "browse"; scope: "job" | "remote"; id: string }
  | { page: "settings" }
  | { page: "not_found" };

export function parseRoute(pathname: string): Route {
  const path = pathname.replace(/\/+$/, "") || "/";
  if (path === "/") return { page: "setup" };
  if (path === "/remotes") return { page: "remotes" };
  if (path === "/jobs") return { page: "jobs" };
  if (path === "/jobs/new") return { page: "job" };
  if (path === "/runs") return { page: "runs" };
  if (path === "/browse") return { page: "browse" };
  const browse = /^\/browse\/(job|remote)\/([^/]+)$/.exec(path);
  if (browse) {
    try {
      return { page: "browse", scope: browse[1] as "job" | "remote", id: decodeURIComponent(browse[2]!) };
    } catch {
      return { page: "not_found" }; // a malformed %-escape
    }
  }
  const item = /^\/(jobs|runs)\/([^/]+)$/.exec(path);
  if (item) {
    let id: string;
    try {
      id = decodeURIComponent(item[2]!);
    } catch {
      return { page: "not_found" }; // a malformed %-escape
    }
    return item[1] === "jobs" ? { page: "job", id } : { page: "runs", id };
  }
  if (path === "/settings") return { page: "settings" };
  return { page: "not_found" };
}

const NAVIGATE_EVENT = "app:navigate";

/**
 * Client-side navigation: pushes (or replaces) the history entry and re-renders the shell.
 * `state` goes to the new entry's `history.state` (data a page hands the next one, kept out of the URL).
 */
export function navigate(path: string, opts: { replace?: boolean; state?: unknown } = {}): void {
  const state = opts.state ?? null;
  if (opts.replace) history.replaceState(state, "", path);
  else history.pushState(state, "", path);
  window.dispatchEvent(new Event(NAVIGATE_EVENT));
}

/** An in-app link: a real <a href> (open in new tab works), handled without a page load. */
export function Link(props: { to: string; className?: string; children: ReactNode; current?: boolean }) {
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    if (location.pathname !== props.to) navigate(props.to);
  };
  return (
    <a href={props.to} className={props.className} onClick={onClick} aria-current={props.current ? "page" : undefined}>
      {props.children}
    </a>
  );
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(location.pathname));
  useEffect(() => {
    const update = () => setRoute(parseRoute(location.pathname));
    window.addEventListener("popstate", update);
    window.addEventListener(NAVIGATE_EVENT, update);
    return () => {
      window.removeEventListener("popstate", update);
      window.removeEventListener(NAVIGATE_EVENT, update);
    };
  }, []);
  return route;
}

