// The provider scope (src/providers/scope.ts): every provider tracked inside withProviderScope is
// closed when the body settles, close errors never hide the body's outcome, concurrent scopes
// stay apart, and (under the test seams) tracking a closable provider outside a scope throws.
import { describe, expect, it } from "vitest";
import { closeProviders, track, withProviderScope } from "../../../src/providers/scope.js";
import type { Provider } from "../../../src/providers/types.js";

/** A stand-in provider: only `close` (when asked for) is ever called on it. */
function fakeProvider(name: string, log: string[], opts: { close?: boolean; closeThrows?: boolean } = {}): Provider {
  const p: Partial<Provider> = {};
  if (opts.close !== false) {
    p.close = async () => {
      log.push(`close ${name}`);
      if (opts.closeThrows) throw new Error(`close ${name} failed`);
    };
  }
  return p as Provider;
}

/** Lets other pending promise work run (the async context follows `await`). */
const tick = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe("withProviderScope", () => {
  it("closes every tracked provider when the body resolves, and when it throws", async () => {
    const log: string[] = [];
    const a = fakeProvider("a", log);
    const b = fakeProvider("b", log);
    const result = await withProviderScope(async () => {
      track(a, b);
      await tick();
      expect(log).toEqual([]); // nothing closed while the body runs
      return 42;
    });
    expect(result).toBe(42);
    expect(log.sort()).toEqual(["close a", "close b"]);

    log.length = 0;
    const c = fakeProvider("c", log);
    const failure = new Error("the body failed");
    await expect(
      withProviderScope(async () => {
        track(c);
        await tick();
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(log).toEqual(["close c"]);
  });

  it("a close that throws does not hide the body's result or error", async () => {
    const log: string[] = [];
    const broken = fakeProvider("broken", log, { closeThrows: true });
    const fine = fakeProvider("fine", log);
    expect(
      await withProviderScope(async () => {
        track(broken, fine);
        return "result";
      }),
    ).toBe("result");
    expect(log.sort()).toEqual(["close broken", "close fine"]);

    const failure = new Error("the body failed");
    await expect(
      withProviderScope(async () => {
        track(fakeProvider("broken2", log, { closeThrows: true }));
        throw failure;
      }),
    ).rejects.toBe(failure);
    await expect(closeProviders(fakeProvider("direct", log, { closeThrows: true }), undefined)).resolves.toBeUndefined();
  });

  it("two scopes running at once close only their own providers", async () => {
    const log: string[] = [];
    let releaseFirst!: () => void;
    const firstMayEnd = new Promise<void>((resolve) => (releaseFirst = resolve));
    const first = withProviderScope(async () => {
      track(fakeProvider("first", log));
      await firstMayEnd;
      return "first";
    });
    const second = withProviderScope(async () => {
      await tick(); // tracked after the first scope began, in its own async context
      track(fakeProvider("second", log));
      return "second";
    });
    expect(await second).toBe("second");
    expect(log).toEqual(["close second"]); // the first scope is still running: its provider stays open
    releaseFirst();
    expect(await first).toBe("first");
    expect(log).toEqual(["close second", "close first"]);
  });

  it("track outside a scope: a provider without close is ignored; one with close throws under the test seams", () => {
    const log: string[] = [];
    expect(() => track(fakeProvider("plain", log, { close: false }))).not.toThrow();
    expect(() => track(fakeProvider("closable", log))).toThrow(/outside withProviderScope/);
    expect(log).toEqual([]);
  });
});
