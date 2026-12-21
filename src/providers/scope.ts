/**
 * Providers opened in a unit of work are closed at its end. A Workflow instance runs many steps
 * in one invocation, so a connection a step left open (an SSH socket) would stay open and count
 * against the platform's 6 simultaneous connections: every step body runs in
 * `withProviderScope`, and the step's context `track`s the providers it built
 * (src/workflows/transfer-run.ts). Code that builds a provider outside a step (the API's test and
 * list handlers) calls `closeProviders` in a `finally` instead.
 *
 * The scope follows the async context (`AsyncLocalStorage`, workerd's `node:async_hooks` under
 * `nodejs_compat`), so two scopes running at once in one isolate close only their own providers.
 */
// The Worker's type project (tsconfig.worker.json) declares no Node types; workerd provides the
// module under the `nodejs_compat` flag (wrangler.jsonc). Typed below through ScopeStorage.
// biome-ignore lint/suspicious/noTsIgnore: the error exists only in type projects without Node types, so @ts-expect-error would fail in the others
// @ts-ignore TS2307 while node types are absent; harmless once they are present.
import { AsyncLocalStorage } from "node:async_hooks";
import type { Provider } from "./types.js";

/** True only in the test build (vitest.worker.config.ts); wrangler.jsonc defines it false. */
declare const __STORAGERELAY_TEST_SEAMS__: boolean;

/** The part of AsyncLocalStorage used here. */
interface ScopeStorage {
  run<R>(store: Set<Provider>, fn: () => R): R;
  getStore(): Set<Provider> | undefined;
}

const scopes = new AsyncLocalStorage() as unknown as ScopeStorage;

/** Runs `fn`; every provider `track`ed inside it is closed when it settles (errors from close are swallowed). */
export async function withProviderScope<T>(fn: () => Promise<T>): Promise<T> {
  const providers = new Set<Provider>();
  try {
    return await scopes.run(providers, fn);
  } finally {
    await closeProviders(...providers);
  }
}

/**
 * Registers providers with the current scope. Outside a scope it is a no-op in a deployed Worker;
 * with the test seams compiled in (`__STORAGERELAY_TEST_SEAMS__`), tracking a provider that has
 * `close` outside a scope throws, so a new call site that would leak a connection fails its test.
 * Whether a provider has `close` is looked up again when the scope closes it.
 */
export function track<T extends Provider>(...providers: T[]): void {
  const scope = scopes.getStore();
  if (scope === undefined) {
    if (__STORAGERELAY_TEST_SEAMS__ && providers.some((p) => typeof p.close === "function")) {
      throw new Error("track: a provider with close() was built outside withProviderScope (it would never be closed)");
    }
    return;
  }
  for (const p of providers) scope.add(p);
}

/** Closes every given provider that has `close`, at once; never throws (close errors are swallowed). */
export async function closeProviders(...providers: (Provider | undefined)[]): Promise<void> {
  await Promise.all(
    providers.map(async (p) => {
      try {
        await p?.close?.();
      } catch {
        // close() never throws by contract; a broken one must not hide the caller's result.
      }
    }),
  );
}
