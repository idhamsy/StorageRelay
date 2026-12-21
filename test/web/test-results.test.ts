import { describe, expect, it, vi } from "vitest";
import { clearTestResult, getTestResult, setTestResult, statusChip, subscribeTestResults } from "../../web/src/test-results.js";

describe("test results store", () => {
  it("keeps the last result per remote and notifies subscribers", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeTestResults(listener);
    expect(getTestResult("a")).toEqual({ state: "idle" });
    setTestResult("a", { state: "failed", detail: "nope" });
    expect(getTestResult("a")).toEqual({ state: "failed", detail: "nope" });
    expect(getTestResult("b")).toEqual({ state: "idle" });
    clearTestResult("a");
    expect(getTestResult("a")).toEqual({ state: "idle" });
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    setTestResult("a", { state: "ok" });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("returns the same object until it changes, as useSyncExternalStore requires", () => {
    setTestResult("c", { state: "ok" });
    expect(getTestResult("c")).toBe(getTestResult("c"));
    expect(getTestResult("never")).toBe(getTestResult("never-either"));
  });
});

describe("statusChip", () => {
  it("names each state for the remote list", () => {
    expect(statusChip({ state: "ok" }, true)).toEqual({ label: "Connected", tone: "ok" });
    expect(statusChip({ state: "ok", note: "this server has no atomic rename" }, true)).toEqual({ label: "Connected", tone: "ok" });
    expect(statusChip({ state: "failed", detail: "x" }, true)).toEqual({ label: "Check failed", tone: "warn" });
    expect(statusChip({ state: "running" }, true)).toEqual({ label: "Testing…", tone: "info" });
    expect(statusChip({ state: "idle" }, true)).toEqual({ label: "Not tested", tone: "neutral" });
    expect(statusChip({ state: "ok" }, false)).toEqual({ label: "Credentials unreadable", tone: "danger" });
  });
});
