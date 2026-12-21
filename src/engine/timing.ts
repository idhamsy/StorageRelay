/**
 * One timing line per `scan:`, `plan:`, `batch:` and `finalize` step (plan 2026-11-23 "transfer
 * speed", Task 0; ruling R17; `finalize` since plan 2026-12-02 "fewer D1 writes", Task 1): the
 * count, total and longest time of every kind of provider call, HTTP request and D1 call the step
 * made, and a few counters. Logged with `console.log` (Workers Logs; Workflow step logs do not
 * reach `wrangler tail`); an attempt of one of these steps that ran its body to the end, or
 * caught its own failure (`retry`, `fatal`, `bug`), also returns the same counts as a short
 * string `t` in its result (`compactTiming`, src/workflows/transfer-run.ts `withTiming`), kept in
 * the Workflow instance's state and read with `wrangler workflows instances describe
 * --step-output`. There is no setting.
 *
 * The meter (plan 2026-12-02, Task 1, Ruling 11): the counter `d1.written` sums the rows written
 * that D1 reports (`meta.rows_written`: the figure Cloudflare documents as billed, compared with
 * the billing side at Gate A) for every `.run()`, `.all()` and each
 * result of a `batch` of the step. On the local runtime an INSERT counts its row and each index
 * entry, a DELETE its row only (test/worker/engine/timing.test.ts M1,
 * test/worker/retention.test.ts); Gate A reads what production reports. Exact for what it sees. It
 * does not see: a write made through `.first()` or `.raw()` (D1 gives them no `meta`: the
 * `RETURNING … .first()` writes of src/db/oauth.ts and src/db/jobs.ts, none of them per file, and
 * the slow try's `attempts` of src/engine/transfer-whole.ts, one row per slow try, never per file);
 * the D1 calls a step makes on the unwrapped database (`enter`, `contextFor`, `cancelNow` and
 * `refused` in src/workflows/transfer-run.ts: reads and a cancel's writes; and an OAuth remote's
 * token store, src/oauth/store.ts, built on it: a token saved during the step); the untimed steps
 * (`start`, `janitor`, `dst-check`, `mirror-*`, `sweep:*`, `parts-*`, …); and an attempt the
 * platform ended after it committed writes (a timeout, a crash: no result carries its `t`; the
 * step's log line still has the counts when the body settled). Rows read are not metered: D1
 * gives no `meta` for `.first()`, so a sum would be partial. The history cleanup reports its own
 * `written` (src/db/retention.ts).
 *
 * What a line may hold: the run id, the step name (`TIMED_STEP`: a word, `:` and digits or
 * `finalize`, then perhaps `~` and digits),
 * provider method names, HTTP methods (`/^[A-Z]{1,16}$/`, else `OTHER`), status codes, counts and
 * milliseconds. Never a path, a file or folder name, a host, a URL, a query string, a header
 * value, a token, key material or a provider's error text: nothing else of a call, a request or
 * a response is read.
 *
 * The wrappers change no behaviour: every call goes to the wrapped object at once with the same
 * arguments, a synchronous throw stays synchronous, and a promise's value, and the error it
 * rejects with, are passed through untouched (the same object). Times come from `Date.now()`; in
 * a Worker the clock moves only across I/O, which is what is measured.
 *
 * The timer of a step follows the async context (`AsyncLocalStorage`, as the provider scope in
 * src/providers/scope.ts does), so two steps running at once in one isolate (a timed-out attempt
 * that goes on beside its retry) each count only their own calls.
 */
// The Worker's type project (tsconfig.worker.json) declares no Node types; workerd provides the
// module under the `nodejs_compat` flag (wrangler.jsonc). Typed below through TimerStorage.
// biome-ignore lint/suspicious/noTsIgnore: the error exists only in type projects without Node types, so @ts-expect-error would fail in the others
// @ts-ignore TS2307 while node types are absent; harmless once they are present.
import { AsyncLocalStorage } from "node:async_hooks";
import type { Provider } from "../providers/types.js";

export interface StepTimer {
  /** One event of `kind` that took `ms`. */
  add(kind: string, ms: number): void;
  /** Adds `n` (default 1) to the counter `what`. */
  count(what: string, n?: number): void;
  /** Per kind `[count, total ms, longest ms]`; the counters. */
  summary(): { k: Record<string, [number, number, number]>; s: Record<string, number> };
}

/** Steps that get a timing line: `scan:<i>`, `plan:<i>`, `batch:<i>` and `finalize`, and their retries `~<a>`. */
export const TIMED_STEP = /^((scan|plan|batch):\d+|finalize)(~\d+)?$/;

/** A provider method name as it may appear in a line; anything else is `other`. */
const METHOD_NAME = /^[A-Za-z][A-Za-z0-9]{0,31}$/;
/** An HTTP method as it may appear in a line; anything else is `OTHER`. */
const HTTP_METHOD = /^[A-Z]{1,16}$/;

export function stepTimer(): StepTimer {
  const kinds = new Map<string, [number, number, number]>();
  const counters = new Map<string, number>();
  return {
    add(kind, ms) {
      const d = Math.max(0, ms);
      const cur = kinds.get(kind);
      if (cur === undefined) kinds.set(kind, [1, d, d]);
      else {
        cur[0] += 1;
        cur[1] += d;
        if (d > cur[2]) cur[2] = d;
      }
    },
    count(what, n = 1) {
      counters.set(what, (counters.get(what) ?? 0) + n);
    },
    summary() {
      return {
        k: Object.fromEntries([...kinds].map(([kind, v]): [string, [number, number, number]] => [kind, [v[0], v[1], v[2]]])),
        s: Object.fromEntries(counters),
      };
    },
  };
}

/** Longest `compactTiming` answer: a step result stays far below 1 KiB (`Out` in transfer-run.ts). */
export const COMPACT_TIMING_MAX = 700;

/**
 * The counters `compactTiming` keeps first, in this order (plan 2026-11-23, Task 5c); `more` goes
 * right after `large.bytes`. Every other counter (the status counts) follows by name.
 */
const COUNTERS_FIRST = ["files", "small", "wide", "src.bytes", "dst.bytes", "small.bytes", "large.bytes", "d1.stmts", "d1.written"];
/** How many of COUNTERS_FIRST come before `more`. */
const BEFORE_MORE = COUNTERS_FIRST.indexOf("large.bytes") + 1;

/**
 * The timer's summary as one short string for a step's own result, where `wrangler workflows
 * instances describe` can read it (Workflow step logs do not reach `wrangler tail`):
 * `kind=count/total/longest` per kind, then `counter=n`, `;`-separated, never longer than
 * COMPACT_TIMING_MAX and never ending in half an entry (Task 5c). When everything fits, that is
 * all of it: the kinds with the most total time first, then the counters in COUNTERS_FIRST's
 * order and the others by name. Otherwise the counters are taken first, whole and in that order,
 * while they fit (the room of `more=<n>` reserved); then the kinds, whole and most total time
 * first, while they fit beside them; `more=<n>` (n entries left out) is placed among the counters
 * right after `large.bytes`. Counts and milliseconds only, as the line.
 */
export function compactTiming(t: StepTimer): string {
  const { k, s } = t.summary();
  const kinds = Object.entries(k)
    .sort((a, b) => b[1][1] - a[1][1])
    .map(([kind, [c, total, max]]) => `${kind}=${c}/${total}/${max}`);
  const first = COUNTERS_FIRST.filter((what) => Object.hasOwn(s, what));
  const others = Object.keys(s)
    .filter((what) => !COUNTERS_FIRST.includes(what))
    .sort();
  const counterNames = [...first, ...others];
  const counters = counterNames.map((what) => `${what}=${s[what]}`);
  const whole = [...kinds, ...counters].join(";");
  if (whole.length <= COMPACT_TIMING_MAX) return whole;

  // Something is left out: `more=<n>` is in, with room for the most it can say.
  const all = kinds.length + counters.length;
  let used = `more=${all}`.length;
  const keptCounters: string[] = [];
  for (const c of counters) {
    if (used + 1 + c.length > COMPACT_TIMING_MAX) break;
    keptCounters.push(c);
    used += 1 + c.length;
  }
  const keptKinds: string[] = [];
  for (const kind of kinds) {
    if (used + 1 + kind.length > COMPACT_TIMING_MAX) break;
    keptKinds.push(kind);
    used += 1 + kind.length;
  }
  const more = `more=${all - keptCounters.length - keptKinds.length}`;
  // The kept counters are a prefix of `counterNames`: `more` follows those up to `large.bytes`.
  const beforeMore = new Set(COUNTERS_FIRST.slice(0, BEFORE_MORE));
  const at = counterNames.slice(0, keptCounters.length).filter((what) => beforeMore.has(what)).length;
  return [...keptKinds, ...keptCounters.slice(0, at), more, ...keptCounters.slice(at)].join(";");
}

/** The part of AsyncLocalStorage used here. */
interface TimerStorage {
  run<R>(store: StepTimer | null, fn: () => R): R;
  getStore(): StepTimer | null | undefined;
}

const timers = new AsyncLocalStorage() as unknown as TimerStorage;

/** The timer of the step this code runs in, or null (not a timed step). Follows the async context, like the provider scope. */
export function currentTimer(): StepTimer | null {
  return timers.getStore() ?? null;
}

/**
 * Runs `fn`; when `step` matches TIMED_STEP it runs under a timer, and one line is logged when it
 * settles (also when it throws; the rejection passes through). Any other step runs with no timer.
 * `log` defaults to `console.log`, looked up when the line is written; a log that throws is ignored.
 */
export async function withStepTiming<T>(run: string, step: string, fn: () => Promise<T>, log?: (line: string) => void): Promise<T> {
  if (!TIMED_STEP.test(step)) return timers.run(null, fn);
  const t = stepTimer();
  const started = Date.now();
  try {
    return await timers.run(t, fn);
  } finally {
    const { k, s } = t.summary();
    const line = JSON.stringify({ ev: "step-timing", run, step, ms: Math.max(0, Date.now() - started), k, s });
    try {
      if (log === undefined) console.log(line);
      else log(line);
    } catch {
      // A line that cannot be written must not change what the step answers.
    }
  }
}

/**
 * The rows written a D1 result reports (`meta.rows_written`), or 0 for anything without a finite,
 * non-negative number there. Reads `meta` only, never the rows.
 */
export function rowsWritten(result: unknown): number {
  const n: unknown = (result as { meta?: { rows_written?: unknown } } | null | undefined)?.meta?.rows_written;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : 0;
}

/** The rows written each result of a `batch` reports, summed (0 for an answer that is not a list). */
const batchWritten = (results: unknown): number =>
  Array.isArray(results) ? results.reduce((sum: number, r: unknown) => sum + rowsWritten(r), 0) : 0;

/**
 * Calls `call` at once; when it answers a promise, the time until that promise settles is added
 * to `kind`, `onValue` (if any) sees the value it fulfils with, and the value or the error passes
 * through as it is. A synchronous answer or throw is passed through untimed.
 */
function timeCall<R>(t: StepTimer, kind: string, call: () => R, onValue?: (v: unknown) => void): R {
  const started = Date.now();
  const result = call();
  if (!(result instanceof Promise)) return result;
  return result.then(
    (v: unknown) => {
      t.add(kind, Date.now() - started);
      onValue?.(v);
      return v;
    },
    (e: unknown) => {
      t.add(kind, Date.now() - started);
      throw e;
    },
  ) as unknown as R;
}

/**
 * `p` with every call of an async method timed as `<side>.<method>` until its promise settles.
 * Methods run on `p` itself (its own `this`); every other member is `p`'s (as `sided` does).
 */
export function timedProvider<P extends Provider>(p: P, side: "src" | "dst", t: StepTimer): P {
  return new Proxy(p, {
    get(target, key) {
      const v = Reflect.get(target, key, target) as unknown;
      if (typeof v !== "function") return v;
      const method = v as (...args: unknown[]) => unknown;
      const kind = `${side}.${typeof key === "string" && METHOD_NAME.test(key) ? key : "other"}`;
      return (...args: unknown[]): unknown => timeCall(t, kind, () => method.apply(target, args));
    },
  });
}

/** Adds the rows written `result` reports to the step's `d1.written` (0 included: the counter then shows). */
const meterOne = (t: StepTimer) => (result: unknown) => t.count("d1.written", rowsWritten(result));

/**
 * `db` with `first`/`all`/`run`/`raw` of its statements timed as `d1.query`, `batch` as `d1.batch`
 * (and `d1.stmts` counted), and the meter: the `meta.rows_written` of each `.run()` and `.all()`
 * result and of each result of a `batch` added to `d1.written` once it answered (`.first()` and
 * `.raw()` answer no `meta` and add nothing; a rejected call adds nothing). The shape of
 * `hookedDb` (test/worker/d1-hooks.ts): each prepared statement is a proxy whose `bind` wraps the
 * bound statement again, a WeakMap leads from each proxy to the real statement, and `batch` hands
 * D1 the real statements (D1's `batch` does not accept a proxied one). Every other member is the
 * target's, bound to the target.
 */
export function timedDb(db: D1Database, t: StepTimer): D1Database {
  const real = new WeakMap<object, D1PreparedStatement>();
  const metered = meterOne(t);
  const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(target, key) {
        switch (key) {
          case "bind":
            return (...values: unknown[]) => wrap(target.bind(...values));
          case "first":
          case "raw": {
            const method = Reflect.get(target, key) as (...a: unknown[]) => unknown;
            return (...args: unknown[]): unknown => timeCall(t, "d1.query", () => method.apply(target, args));
          }
          case "all":
          case "run": {
            const method = Reflect.get(target, key) as (...a: unknown[]) => unknown;
            return (...args: unknown[]): unknown => timeCall(t, "d1.query", () => method.apply(target, args), metered);
          }
        }
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    real.set(proxy, stmt);
    return proxy;
  };
  return new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return (...args: [string]) => wrap(target.prepare(...args));
      if (key === "batch") {
        return (stmts: D1PreparedStatement[]): unknown => {
          if (!Array.isArray(stmts)) return target.batch(stmts);
          t.count("d1.stmts", stmts.length);
          const inner = stmts.map((s) => real.get(s) ?? s);
          return timeCall(t, "d1.batch", () => target.batch(inner), (results) => t.count("d1.written", batchWritten(results)));
        };
      }
      const v = Reflect.get(target, key) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

/**
 * A fetch timed as `http.<side>.<METHOD>` until the response headers; a status ≥ 300 counts
 * `<side>.<METHOD>.<status>`, a thrown fetch `<side>.<METHOD>.error`. Only the method (from
 * `init`, else from a Request) and the status are read. `inner` defaults to the global `fetch`,
 * looked up at each call.
 */
export function timedFetch(side: "src" | "dst", t: StepTimer, inner?: typeof fetch): typeof fetch {
  const send: typeof fetch = inner ?? ((input, init) => (init === undefined ? fetch(input) : fetch(input, init)));
  return (input, init) => {
    const raw: unknown = init?.method ?? (input instanceof Request ? input.method : "GET");
    const method = typeof raw === "string" && HTTP_METHOD.test(raw) ? raw : "OTHER";
    const kind = `http.${side}.${method}`;
    const started = Date.now();
    let result: Promise<Response>;
    try {
      result = send(input, init);
    } catch (e) {
      t.add(kind, Date.now() - started);
      t.count(`${side}.${method}.error`);
      throw e;
    }
    return result.then(
      (res) => {
        t.add(kind, Date.now() - started);
        const status: unknown = res?.status;
        if (typeof status === "number" && Number.isInteger(status) && status >= 300) t.count(`${side}.${method}.${status}`);
        return res;
      },
      (e: unknown) => {
        t.add(kind, Date.now() - started);
        t.count(`${side}.${method}.error`);
        throw e;
      },
    );
  };
}
