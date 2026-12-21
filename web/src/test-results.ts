/**
 * The last "Test connection" result per remote, for the status chips on the remote list. The
 * API stores no test status, so results live in memory for this page session: they survive
 * navigating between screens and list reloads, and are gone after a full page reload.
 */

/** `note` on "ok": what the API said about a connection that works (shown under the row). */
export type TestState = { state: "idle" } | { state: "running" } | { state: "ok"; note?: string } | { state: "failed"; detail: string };

const IDLE: TestState = { state: "idle" };
const results = new Map<string, TestState>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function getTestResult(id: string): TestState {
  return results.get(id) ?? IDLE;
}

export function setTestResult(id: string, result: TestState): void {
  results.set(id, result);
  emit();
}

/** Forgets a remote's result: after it was edited (the old result no longer applies) or deleted. */
export function clearTestResult(id: string): void {
  if (results.delete(id)) emit();
}

export function subscribeTestResults(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export type ChipTone = "ok" | "warn" | "info" | "neutral" | "danger";

/** The status chip a remote row shows. `readable` is false when its credentials cannot be opened. */
export function statusChip(result: TestState, readable: boolean): { label: string; tone: ChipTone } {
  if (!readable) return { label: "Credentials unreadable", tone: "danger" };
  switch (result.state) {
    case "ok":
      return { label: "Connected", tone: "ok" };
    case "failed":
      return { label: "Check failed", tone: "warn" };
    case "running":
      return { label: "Testing…", tone: "info" };
    case "idle":
      return { label: "Not tested", tone: "neutral" };
  }
}
