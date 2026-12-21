/**
 * Which remote of a run an error came from (Plan 3B final review M-1). A run step talks to two
 * remotes, and an error no retry can fix ends the run with a message that names the remote to
 * fix ("source refused access — reconnect the remote"): the step's phase alone cannot tell which
 * one failed while transferring, where both are in use.
 *
 * `sided(provider, side)` returns the provider with every method call watched: a ProviderError it
 * throws or rejects with is marked with `side`. `sideOf(error)` reads the mark (null: none). The
 * first mark wins. A method call's own throw or rejection is all `sided` sees: a stream a method
 * returned that errors later (a source read failing mid-body) is not watched, and its error would
 * surface through the destination's write or part upload and be marked "destination" there. So
 * the engine marks such an error itself where it reads the source stream (`markSide(e, "source")`
 * in `countedSource`, src/engine/streams.ts) before the destination can see it, and the error
 * keeps the side it came from. The mark lives in a WeakMap: the error itself is not changed, and
 * nothing about it is logged.
 */
import { ProviderError, type Provider } from "./types.js";

export type RemoteSide = "source" | "destination";

const SIDES = new WeakMap<ProviderError, RemoteSide>();

/** The side `e` was marked with (by a `sided` provider or `markSide`), or null. */
export function sideOf(e: unknown): RemoteSide | null {
  return e instanceof ProviderError ? (SIDES.get(e) ?? null) : null;
}

/** Marks a ProviderError `e` with `side` unless it already has a mark (the first mark wins). */
export function markSide(e: unknown, side: RemoteSide): void {
  if (e instanceof ProviderError && !SIDES.has(e)) SIDES.set(e, side);
}

/**
 * `p`, its provider errors marked with `side`. Methods run on `p` itself (its own `this`), every
 * other member is `p`'s; a method's result is passed through as it is.
 */
export function sided<P extends Provider>(p: P, side: RemoteSide): P {
  return new Proxy(p, {
    get(target, key) {
      const v = Reflect.get(target, key, target) as unknown;
      if (typeof v !== "function") return v;
      const method = v as (...args: unknown[]) => unknown;
      return (...args: unknown[]): unknown => {
        let result: unknown;
        try {
          result = method.apply(target, args);
        } catch (e) {
          markSide(e, side);
          throw e;
        }
        if (result instanceof Promise) {
          return result.catch((e: unknown) => {
            markSide(e, side);
            throw e;
          });
        }
        return result;
      };
    },
  });
}
