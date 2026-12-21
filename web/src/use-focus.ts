/**
 * Focus after the next render. `focusAfterRender(() => ref.current ?? fallback.current)` looks the
 * target up after React has committed, so a control that the same state change mounts is found.
 * (A `setTimeout(0)` races React's commit; an effect runs after it.) Only the latest request of a
 * render counts; nothing is focused if the getter finds no element.
 */
import { useCallback, useEffect, useRef, useState } from "react";

export function useFocusAfterRender(): (target: () => HTMLElement | null | undefined) => void {
  const pending = useRef<(() => HTMLElement | null | undefined) | null>(null);
  const [request, setRequest] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: request is the trigger; the target is read from the pending ref after the commit
  useEffect(() => {
    const target = pending.current;
    if (target === null) return;
    pending.current = null;
    target()?.focus();
  }, [request]);

  return useCallback((target: () => HTMLElement | null | undefined) => {
    pending.current = target;
    setRequest((n) => n + 1);
  }, []);
}
