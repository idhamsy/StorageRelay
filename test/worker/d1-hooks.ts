// A D1Database for tests that forwards every call to a real one, with hooks on what the code
// under test sees: before each query, the rows of each `.all()`, the row of each `.first()`,
// before each `batch`, and the `meta` of every result that has one. The hooks look at results,
// never at SQL text, so a reworded query does not silently stop a test from doing what it says.

type Row = Record<string, unknown>;

export interface D1Hooks {
  /** Before every `.first()`, `.all()` and `.run()` of a statement. */
  before?: () => Promise<void> | void;
  /** The rows of every `.all()`, after it answered. */
  rows?: (rows: Row[]) => void;
  /** Maps the row of every `.first()` (without a column name) before the caller sees it. */
  first?: (row: Row | null) => Row | null;
  /** Before every `batch`, with its statement count. */
  beforeBatch?: (size: number) => Promise<void> | void;
  /**
   * The `meta` of every `.run()` and `.all()` result and of each result of a `batch`, after it
   * answered (D1 gives none for `.first()` or `.raw()`). Summing `meta.rows_written` here gives
   * the rows a block of code wrote (plan 2026-12-02 "fewer D1 writes", Task 1).
   */
  meta?: (meta: Readonly<Record<string, unknown>>) => void;
}

export function hookedDb(db: D1Database, hooks: D1Hooks): D1Database {
  const real = new WeakMap<object, D1PreparedStatement>();
  const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(target, key) {
        switch (key) {
          case "bind":
            return (...values: unknown[]) => wrap(target.bind(...values));
          case "first":
            return async (column?: string) => {
              await hooks.before?.();
              if (column !== undefined) return target.first(column);
              const row = await target.first<Row>();
              return hooks.first === undefined ? row : hooks.first(row);
            };
          case "all":
            return async () => {
              await hooks.before?.();
              const res = await target.all<Row>();
              hooks.meta?.(res.meta);
              hooks.rows?.(res.results);
              return res;
            };
          case "run":
            return async () => {
              await hooks.before?.();
              const res = await target.run();
              hooks.meta?.(res.meta);
              return res;
            };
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
      if (key === "prepare") return (sql: string) => wrap(target.prepare(sql));
      if (key === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          await hooks.beforeBatch?.(stmts.length);
          const results = await target.batch(stmts.map((s) => real.get(s) ?? s));
          if (hooks.meta !== undefined) for (const r of results) hooks.meta(r.meta);
          return results;
        };
      }
      const v = Reflect.get(target, key) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}
