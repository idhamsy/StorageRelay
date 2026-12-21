/** Small pieces shared by the Jobs, editor and Run screens. */
import { useEffect, type ReactNode } from "react";
import { ApiFailure } from "../api.js";
import type { Tone } from "../progress.js";

export function messageOf(err: unknown): string {
  return err instanceof ApiFailure ? err.message : "Something went wrong — reload the page";
}

/**
 * Names an item page in the browser tab once it is known ("Nightly photos · StorageRelay"). The
 * shell sets the generic title ("Job", "Runs") on every navigation, before the item has loaded.
 */
export function usePageTitle(name: string | null) {
  useEffect(() => {
    if (name !== null && name !== "") document.title = `${name} · StorageRelay`;
  }, [name]);
}

export function Chip(props: { tone: Tone; children: ReactNode; className?: string }) {
  return <span className={["chip", `chip-${props.tone}`, props.className ?? ""].filter(Boolean).join(" ")}>{props.children}</span>;
}

/**
 * A progress bar without inline styles (the CSP forbids them): a native <progress>, styled in
 * styles.css, which also carries the value for assistive technology.
 */
export function ProgressBar(props: { value: number; label: string; large?: boolean }) {
  return (
    <progress
      className={props.large ? "progress progress-large" : "progress"}
      max={100}
      value={props.value}
      aria-label={props.label}
    >
      {props.value}%
    </progress>
  );
}
