/**
 * The read-only view of a provider (Plan 3D): Browse and Verify never write to storage, so they
 * hold an object that has no method to write with. Declared once here; the browse API, the verify
 * engine and the Workflow's verify steps build it with `readOnly()` before any other code sees the
 * provider, and keep the original only to close it.
 */
import type { Provider } from "./types.js";

export type ReadOnlyProvider = Pick<Provider, "capabilities" | "list" | "stat" | "read" | "names">;

/**
 * A new object with only those members, the methods bound to `p`; `names` (plain data, no method
 * to write with) only when `p` has it. The original never leaves the caller.
 */
export function readOnly(p: Provider): ReadOnlyProvider {
  const names = p.names;
  return Object.freeze({
    get capabilities() {
      return p.capabilities;
    },
    list: p.list.bind(p),
    stat: p.stat.bind(p),
    read: p.read.bind(p),
    ...(names === undefined ? {} : { names }),
  });
}
