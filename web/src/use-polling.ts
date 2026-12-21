/**
 * Calls `load` every `intervalMs` while `active`, one call at a time (the next waits for the
 * previous to settle). Stops while the tab is hidden and, when it becomes visible again, loads
 * at once and carries on. Stops for good when `active` turns false (e.g. a run reached a
 * terminal status) or the component unmounts.
 */
import { useEffect, useRef } from "react";

export function usePolling(load: () => Promise<unknown>, intervalMs: number, active: boolean): void {
  const latest = useRef(load);
  latest.current = load;

  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let inFlight = false;

    const schedule = () => {
      clearTimeout(timer);
      if (!stopped && !document.hidden) timer = setTimeout(tick, intervalMs);
    };
    const tick = () => {
      if (stopped || inFlight) return;
      inFlight = true;
      latest.current().then(
        () => {
          inFlight = false;
          schedule();
        },
        () => {
          inFlight = false;
          schedule();
        },
      );
    };
    const onVisibility = () => {
      if (document.hidden) clearTimeout(timer);
      else tick();
    };

    document.addEventListener("visibilitychange", onVisibility);
    schedule();
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, intervalMs]);
}
