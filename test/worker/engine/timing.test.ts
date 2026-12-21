// The timing line (plan 2026-11-23 "transfer speed", Task 0): the timer, the step wrapper, and
// the three wrappers (provider, D1, fetch). The wrappers must change nothing: the same values and
// the same error objects pass through, and the timed database behaves like the plain one, case by
// case against a scratch table. The run-level test (one line per step, no names) is in
// test/worker/workflow/transfer-run.test.ts.
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import {
  COMPACT_TIMING_MAX,
  compactTiming,
  TIMED_STEP,
  currentTimer,
  stepTimer,
  timedDb,
  timedFetch,
  timedProvider,
  withStepTiming,
} from "../../../src/engine/timing.js";
import { Transient, type Capabilities, type Entry, type Provider } from "../../../src/providers/types.js";
import { hookedDb } from "../d1-hooks.js";

describe("stepTimer", () => {
  it("1. counts events per kind as [count, total ms, longest ms], and counters", () => {
    const t = stepTimer();
    t.add("a", 5);
    t.add("a", 9);
    t.count("x");
    t.count("x", 3);
    expect(t.summary()).toEqual({ k: { a: [2, 14, 9] }, s: { x: 4 } });
  });
});

describe("compactTiming", () => {
  it("kinds by total time first as kind=count/total/longest, then counters; capped in length", () => {
    const t = stepTimer();
    t.add("dst.MOVE", 10);
    t.add("src.read", 300);
    t.add("src.read", 500);
    t.count("files", 50);
    expect(compactTiming(t)).toBe("src.read=2/800/500;dst.MOVE=1/10/10;files=50");
    const big = stepTimer();
    for (let i = 0; i < 200; i++) big.add(`k${i}`, i);
    // Whole entries only since Task 5c: at most the limit (it was cut to exactly the limit, mid-entry).
    const cut = compactTiming(big);
    expect(cut.length).toBeLessThanOrEqual(COMPACT_TIMING_MAX);
    expect(cut.length).toBeGreaterThan(COMPACT_TIMING_MAX - 20);
    expect(cut).toMatch(/;more=\d+$/);
  });

  // Task 5c (plan 2026-11-23, revision 5): the counters are kept, in a fixed order; whole entries only.
  const PIECE = /^[A-Za-z0-9_.]+=\d+(\/\d+\/\d+)?$/;
  const NAMED = ["files", "small", "wide", "src.bytes", "dst.bytes", "small.bytes", "large.bytes"];

  it("5c.1 sixty long kinds and twelve counters: at most 700 characters, whole entries, the seven named counters and more=<dropped>, the kinds of most total time in that order", () => {
    const t = stepTimer();
    // Distinct totals (i + 1) * 7 ms, so the order by total time is known.
    for (let i = 0; i < 60; i++) t.add(`kind_with_a_rather_long_name_number_${String(i).padStart(2, "0")}.src.readWithEntry`, (i + 1) * 7);
    const counters: [string, number][] = [
      ["dst.MKCOL.405", 14],
      ["src.GET.503", 2],
      ["d1.stmts", 150],
      ["large.bytes", 10_485_761],
      ["small.bytes", 123_456],
      ["dst.bytes", 10_609_217],
      ["src.bytes", 10_609_217],
      ["wide", 6],
      ["small", 20],
      ["files", 22],
      ["dst.PROPFIND.404", 22],
      ["dst.MOVE.423", 1],
    ];
    for (const [what, n] of counters) t.count(what, n);
    const out = compactTiming(t);
    expect(out.length).toBeLessThanOrEqual(COMPACT_TIMING_MAX);
    const pieces = out.split(";");
    for (const p of pieces) expect(p, p).toMatch(PIECE);
    expect(pieces.at(-1)).toMatch(/^[A-Za-z0-9_.]+=\d+$/); // ends with a whole counter
    const names = pieces.map((p) => p.slice(0, p.indexOf("=")));
    for (const n of NAMED) expect(names, n).toContain(n);
    // The named counters first among the counters, in the rule's order, then more=.
    const firstCounter = pieces.findIndex((p) => !p.includes("/"));
    expect(names.slice(firstCounter, firstCounter + 8)).toEqual([...NAMED, "more"]);
    const kinds = pieces.filter((p) => p.includes("/"));
    expect(kinds.length).toBeGreaterThan(0);
    expect(kinds.length).toBeLessThan(60);
    // Kinds before every counter.
    expect(pieces.slice(0, kinds.length)).toEqual(kinds);
    // The kinds kept are those of most total time, most first.
    const expected = Array.from({ length: 60 }, (_, i) => i)
      .sort((a, b) => b - a)
      .slice(0, kinds.length)
      .map((i) => `kind_with_a_rather_long_name_number_${String(i).padStart(2, "0")}.src.readWithEntry`);
    expect(kinds.map((p) => p.slice(0, p.indexOf("=")))).toEqual(expected);
    // more= counts every entry left out (kinds and counters).
    const more = Number(pieces.find((p) => p.startsWith("more="))!.slice("more=".length));
    expect(more).toBe(60 + counters.length - (pieces.length - 1));
    expect(more).toBeGreaterThan(0);
  });

  it("5c.2 three kinds and four counters (everything fits): exactly the seven entries, kinds by total time, then the counters in the rule's order; no more=", () => {
    const t = stepTimer();
    t.add("dst.move", 30);
    t.add("src.read", 300);
    t.add("file", 500);
    t.count("dst.MKCOL.405", 2);
    t.count("src.bytes", 4096);
    t.count("files", 3);
    t.count("d1.stmts", 9);
    expect(compactTiming(t)).toBe("file=1/500/500;src.read=1/300/300;dst.move=1/30/30;files=3;src.bytes=4096;d1.stmts=9;dst.MKCOL.405=2");
  });

  it("5c.3 counters alone longer than 700 characters (200 status counters): at most 700, whole entries, the seven named counters and more= present", () => {
    const t = stepTimer();
    // Longer than what the counters can leave over (less than one status counter, about 20).
    t.add("a_kind_whose_name_is_longer_than_any_room_left_over", 10);
    for (let i = 0; i < 200; i++) t.count(`dst.PROPFIND.${400 + i}`, i + 1);
    for (const [i, n] of NAMED.entries()) t.count(n, 1000 + i);
    t.count("d1.stmts", 7);
    const out = compactTiming(t);
    expect(out.length).toBeLessThanOrEqual(COMPACT_TIMING_MAX);
    const pieces = out.split(";");
    for (const p of pieces) expect(p, p).toMatch(PIECE);
    const names = pieces.map((p) => p.slice(0, p.indexOf("=")));
    expect(names.slice(0, 8)).toEqual([...NAMED, "more"]);
    expect(names).toContain("d1.stmts");
    // The status counts by name, from the first, as many as fit.
    const statuses = names.filter((n) => n.startsWith("dst.PROPFIND."));
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses).toEqual([...statuses].sort());
    expect(statuses[0]).toBe("dst.PROPFIND.400");
    const more = Number(pieces.find((p) => p.startsWith("more="))!.slice("more=".length));
    expect(more).toBe(1 + 200 + NAMED.length + 1 - (pieces.length - 1));
  });

  it("5c.5 d1.written (plan 2026-12-02 \"fewer D1 writes\", Task 1) comes right after d1.stmts, and is kept when the counters crowd", () => {
    const fits = stepTimer();
    fits.count("dst.MKCOL.405", 2);
    fits.count("d1.written", 40);
    fits.count("d1.stmts", 9);
    fits.count("files", 3);
    expect(compactTiming(fits)).toBe("files=3;d1.stmts=9;d1.written=40;dst.MKCOL.405=2");
    const crowded = stepTimer();
    for (let i = 0; i < 200; i++) crowded.count(`dst.PROPFIND.${400 + i}`, i + 1);
    crowded.count("d1.written", 123_456);
    crowded.count("d1.stmts", 7);
    for (const [i, n] of NAMED.entries()) crowded.count(n, 1000 + i);
    const out = compactTiming(crowded);
    expect(out.length).toBeLessThanOrEqual(COMPACT_TIMING_MAX);
    const names = out.split(";").map((p) => p.slice(0, p.indexOf("=")));
    expect(names.slice(0, 10)).toEqual([...NAMED, "more", "d1.stmts", "d1.written"]);
    expect(out).toContain(";d1.written=123456;");
  });

  it("5c.4 byte counters as large as 2^40 are written as plain digits", () => {
    const t = stepTimer();
    t.count("src.bytes", 2 ** 40);
    t.count("dst.bytes", 2 ** 40 + 96);
    expect(compactTiming(t)).toBe(`src.bytes=1099511627776;dst.bytes=1099511627872`);
  });
});

describe("withStepTiming", () => {
  it("2. a timed step logs one line with exactly ev, run, step, ms, k, s; the timer is current inside it", async () => {
    const log = vi.fn<(line: string) => void>();
    let inside: unknown = "unset";
    const r = await withStepTiming(
      "r1",
      "batch:3~2",
      async () => {
        inside = currentTimer();
        currentTimer()?.add("file", 3);
        return 42;
      },
      log,
    );
    expect(r).toBe(42);
    expect(inside).not.toBeNull();
    expect(log).toHaveBeenCalledTimes(1);
    const line = JSON.parse(log.mock.calls[0]![0]) as Record<string, unknown>;
    expect(Object.keys(line).sort()).toEqual(["ev", "k", "ms", "run", "s", "step"]);
    expect(line).toMatchObject({ ev: "step-timing", run: "r1", step: "batch:3~2", k: { file: [1, 3, 3] }, s: {} });
    expect(typeof line.ms).toBe("number");
    expect(currentTimer()).toBeNull();
  });

  it("2. scan: and plan: steps are timed too; other steps log nothing and have no timer", async () => {
    // `finalize` (no number; plan 2026-12-02 "fewer D1 writes", Task 1) and its retries are timed too.
    for (const step of ["scan:0", "plan:12", "batch:0", "batch:3~2", "finalize", "finalize~2"]) expect(TIMED_STEP.test(step), step).toBe(true);
    for (const step of [
      "sweep:0",
      "plan-start",
      "parts-begin:abc:g0",
      "batch-fail:0",
      "mirror-plan:0",
      "verify:0",
      "transfer-start",
      "finalize:0",
      "finalize~wait1",
      "finalizing",
      "pre-finalize",
      "verify-finish",
    ]) {
      const log = vi.fn<(line: string) => void>();
      let inside: unknown = "unset";
      const r = await withStepTiming(
        "r1",
        step,
        async () => {
          inside = currentTimer();
          return step;
        },
        log,
      );
      expect(r, step).toBe(step);
      expect(inside, step).toBeNull();
      expect(log, step).not.toHaveBeenCalled();
    }
  });

  it("2. when the body rejects, the line is still logged and the same error passes through", async () => {
    const log = vi.fn<(line: string) => void>();
    const err = new Transient("boom");
    await expect(
      withStepTiming(
        "r1",
        "plan:0",
        async () => {
          throw err;
        },
        log,
      ),
    ).rejects.toBe(err);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({ ev: "step-timing", step: "plan:0" });
  });

  it("2. two timed steps at once each see their own timer", async () => {
    const lines: string[] = [];
    const log = (l: string) => lines.push(l);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const a = withStepTiming(
      "r1",
      "batch:1",
      async () => {
        await gate;
        currentTimer()?.count("files", 1);
      },
      log,
    );
    const b = withStepTiming(
      "r1",
      "batch:1~2",
      async () => {
        currentTimer()?.count("files", 5);
        release();
      },
      log,
    );
    await Promise.all([a, b]);
    const byStep = Object.fromEntries(lines.map((l) => JSON.parse(l) as { step: string; s: unknown }).map((l) => [l.step, l.s]));
    expect(byStep).toEqual({ "batch:1": { files: 1 }, "batch:1~2": { files: 5 } });
  });
});

describe("timedProvider", () => {
  it("3. times every async method as <side>.<method>; values, errors and other members pass through", async () => {
    const caps = { atomicMove: true } as unknown as Capabilities;
    const entry: Entry = { path: "x", size: 1, mtime: null, isDir: false, validator: null };
    const err = new Transient("refused");
    let self: unknown = null;
    const inner = {
      capabilities: caps,
      async stat(this: unknown, _path: string) {
        self = this;
        return entry;
      },
      async move(_from: string, _to: string): Promise<void> {
        throw err;
      },
    } as unknown as Provider;
    const t = stepTimer();
    const p = timedProvider(inner, "src", t);
    expect(p.capabilities).toBe(caps);
    expect(await p.stat("a/b")).toBe(entry);
    expect(self).toBe(inner);
    await expect(p.move("a", "b")).rejects.toBe(err);
    const { k, s } = t.summary();
    expect(Object.keys(k).sort()).toEqual(["src.move", "src.stat"]);
    expect(k["src.stat"]![0]).toBe(1);
    expect(k["src.move"]![0]).toBe(1);
    expect(s).toEqual({});
  });
});

describe("timedDb", () => {
  it("4. counts queries, batches and the statements of a batch", async () => {
    const t = stepTimer();
    const db = timedDb(env.DB, t);
    expect(await db.prepare("SELECT ? AS one").bind(1).first()).toEqual({ one: 1 });
    expect((await db.prepare("SELECT 2 AS two").all()).results).toEqual([{ two: 2 }]);
    const res = await db.batch([db.prepare("SELECT 1 AS a"), db.prepare("SELECT ? AS b").bind(2), db.prepare("SELECT 3 AS c")]);
    expect(res.map((r) => r.results)).toEqual([[{ a: 1 }], [{ b: 2 }], [{ c: 3 }]]);
    const { k, s } = t.summary();
    expect(k["d1.query"]![0]).toBe(2);
    expect(k["d1.batch"]![0]).toBe(1);
    expect(s["d1.stmts"]).toBe(3);
  });

  it("4. the value a statement answers and the error it rejects with are the same objects", async () => {
    const row = { one: 1 };
    const err = new Error("D1_ERROR: database is locked: SQLITE_BUSY");
    let n = 0;
    const stmt: { bind(): unknown; first(): Promise<unknown> } = {
      bind() {
        return stmt;
      },
      first: () => (n++ === 0 ? Promise.resolve(row) : Promise.reject(err)),
    };
    const fake = { prepare: () => stmt } as unknown as D1Database;
    const db = timedDb(fake, stepTimer());
    expect(await db.prepare("x").bind(1).first()).toBe(row);
    await expect(db.prepare("x").first()).rejects.toBe(err);
  });

  it("5. behaves like the plain database (bound three times in one batch, mixed batch, every read, a constraint, a bind type, a syntax error)", async () => {
    // One table name for both runs, dropped and made again between them: D1's error texts name it.
    const table = `timing_eq_${crypto.randomUUID().replaceAll("-", "")}`;
    const create = () => env.DB.prepare(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, v TEXT NOT NULL UNIQUE, n INTEGER NOT NULL)`).run();
    const drop = () => env.DB.prepare(`DROP TABLE ${table}`).run();
    await create();
    const plain = await d1Cases(env.DB, table);
    await drop();
    await create();
    const t = stepTimer();
    const timed = await d1Cases(timedDb(env.DB, t), table);
    await drop();
    expect(timed).toEqual(plain);
    // What was compared is what each case means to test.
    expect(plain.a).toEqual({ ok: [1, 1, 1] });
    expect(plain.aRows).toEqual([
      { v: "a", n: 1 },
      { v: "b", n: 2 },
      { v: "c", n: 3 },
    ]);
    expect(plain.b).toEqual({ ok: [3, 1] });
    expect(plain.first).toEqual({ ok: { v: "a", n: 11 } });
    expect(plain.firstCol).toEqual({ ok: "a" });
    expect(plain.all).toEqual({
      ok: [
        { v: "a", n: 11 },
        { v: "b", n: 12 },
        { v: "c", n: 13 },
      ],
    });
    expect(plain.raw).toEqual({
      ok: [
        ["a", 11],
        ["b", 12],
        ["c", 13],
      ],
    });
    // (d) the batch rejected, and nothing of it was applied.
    expect(plain.d).toMatchObject({ isError: true, message: expect.stringMatching(/^D1_.*SQLITE_CONSTRAINT/s) });
    expect(plain.dRows).toEqual(plain.bRows);
    // (e) and (f): the texts the workflow's isD1Bug and d1Code read (they read only the message).
    expect(plain.e).toMatchObject({ isError: true, message: expect.stringMatching(/^D1_TYPE_ERROR\b/) });
    expect(plain.f).toMatchObject({ isError: true, message: expect.stringMatching(/^D1_.*SQLITE_ERROR/s) });
    // The timed run was timed.
    const { k, s } = t.summary();
    expect(k["d1.query"]![0]).toBeGreaterThanOrEqual(6);
    expect(k["d1.batch"]![0]).toBe(3);
    expect(s["d1.stmts"]).toBe(7);
  });
});

// Plan 2026-12-02 "fewer D1 writes", Task 1: the meter. D1 reports `meta.rows_written` (the
// figure it bills) for `.run()`, `.all()` and each result of a `batch`; `.first()` and `.raw()`
// answer rows only, so a write made through them is not seen (Ruling 11).
describe("timedDb: the rows-written meter (d1.written)", () => {
  /** A scratch table with one index besides its rowid; `drop` removes it. */
  async function scratch(): Promise<{ table: string; drop: () => Promise<unknown> }> {
    const table = `meter_${crypto.randomUUID().replaceAll("-", "")}`;
    await env.DB.prepare(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, v TEXT NOT NULL)`).run();
    await env.DB.prepare(`CREATE INDEX ${table}_v ON ${table} (v)`).run();
    return { table, drop: () => env.DB.prepare(`DROP TABLE ${table}`).run() };
  }
  const written = (t: ReturnType<typeof stepTimer>) => t.summary().s["d1.written"];

  it("M1. pins what the local D1 reports: one INSERT of one row into a table with one index writes 2 rows (the row and its index entry), and the meter adds exactly that", async () => {
    // If the runtime ever answers 0 or no figure here, later tasks assert meta.changes and
    // statement counts instead (plan Task 1, Step 1).
    const { table, drop } = await scratch();
    try {
      const t = stepTimer();
      const res = await timedDb(env.DB, t).prepare(`INSERT INTO ${table} (v) VALUES (?)`).bind("a").run();
      expect(res.meta.rows_written).toBe(2);
      expect(written(t)).toBe(2);
    } finally {
      await drop();
    }
  });

  it("M2. .run(), .all() and each result of a batch add their meta.rows_written; .first() and .raw() add nothing, even for a write", async () => {
    const { table, drop } = await scratch();
    try {
      const t = stepTimer();
      const db = timedDb(env.DB, t);
      const ins = db.prepare(`INSERT INTO ${table} (v) VALUES (?)`);
      const seen: number[] = [];
      seen.push((await ins.bind("a").run()).meta.rows_written);
      seen.push((await db.prepare(`INSERT INTO ${table} (v) VALUES ('b'), ('c')`).all()).meta.rows_written);
      const batch = await db.batch([
        ins.bind("d"),
        db.prepare(`UPDATE ${table} SET v = v || '!' WHERE v IN ('a', 'b')`),
        db.prepare(`SELECT COUNT(*) AS n FROM ${table}`),
      ]);
      for (const r of batch) seen.push(r.meta.rows_written);
      for (const n of seen) expect(typeof n).toBe("number");
      expect(seen[0]).toBeGreaterThan(0);
      expect(seen[1]).toBeGreaterThan(seen[0]!); // two rows
      expect(seen[3]).toBeGreaterThan(0); // the update changed two rows
      expect(seen[4]).toBe(0); // a read writes nothing
      expect(written(t)).toBe(seen.reduce((a, b) => a + b, 0));

      // `.first()` and `.raw()` give no meta: a write through them is not counted (Ruling 11).
      const before = written(t);
      expect(await db.prepare(`INSERT INTO ${table} (v) VALUES ('e') RETURNING v`).first("v")).toBe("e");
      expect(await db.prepare(`INSERT INTO ${table} (v) VALUES ('f') RETURNING v`).raw()).toEqual([["f"]]);
      await db.prepare(`SELECT v FROM ${table} ORDER BY v`).first();
      expect(written(t)).toBe(before);
      const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<number>("n");
      expect(n).toBe(6); // both writes were made

      // A timer that saw only `.first()` and `.raw()` has no d1.written at all.
      const quiet = stepTimer();
      const q = timedDb(env.DB, quiet);
      await q.prepare(`SELECT v FROM ${table}`).first();
      await q.prepare(`SELECT v FROM ${table}`).raw();
      expect(Object.keys(quiet.summary().s)).not.toContain("d1.written");
    } finally {
      await drop();
    }
  });

  it("M3. a result without a numeric meta.rows_written adds 0; a rejected call adds nothing and rejects with the same error", async () => {
    const err = new Error("D1_ERROR: database is locked: SQLITE_BUSY");
    const answers: (() => Promise<unknown>)[] = [
      () => Promise.resolve({ results: [], success: true }), // no meta
      () => Promise.resolve({ results: [], success: true, meta: {} }),
      () => Promise.resolve({ results: [], success: true, meta: { rows_written: "7" } }),
      () => Promise.resolve({ results: [], success: true, meta: { rows_written: Number.NaN } }),
      () => Promise.resolve({ results: [], success: true, meta: { rows_written: -3 } }),
      () => Promise.resolve({ results: [], success: true, meta: { rows_written: Number.POSITIVE_INFINITY } }),
      () => Promise.resolve(null),
      () => Promise.reject(err),
      () => Promise.resolve({ results: [], success: true, meta: { rows_written: 4 } }),
    ];
    let next = 0;
    const stmt: { bind(): unknown; run(): Promise<unknown>; all(): Promise<unknown> } = {
      bind() {
        return stmt;
      },
      run: () => answers[next++]!(),
      all: () => answers[next++]!(),
    };
    const batches: (() => Promise<unknown>)[] = [
      () => Promise.resolve([{ meta: { rows_written: 3 } }, { meta: {} }, {}, { meta: { rows_written: 5 } }]),
      () => Promise.reject(err),
      () => Promise.resolve("not a list"),
    ];
    let nextBatch = 0;
    const fake = { prepare: () => stmt, batch: () => batches[nextBatch++]!() } as unknown as D1Database;
    const t = stepTimer();
    const db = timedDb(fake, t);
    await db.prepare("x").run();
    await db.prepare("x").all();
    await db.prepare("x").bind(1).run();
    await db.prepare("x").all();
    await db.prepare("x").run();
    await db.prepare("x").all();
    await db.prepare("x").run();
    expect(written(t)).toBe(0);
    await expect(db.prepare("x").run()).rejects.toBe(err);
    expect(written(t)).toBe(0);
    await db.prepare("x").all();
    expect(written(t)).toBe(4);
    await db.batch([db.prepare("x"), db.prepare("x"), db.prepare("x"), db.prepare("x")]);
    expect(written(t)).toBe(12);
    await expect(db.batch([db.prepare("x")])).rejects.toBe(err);
    expect(written(t)).toBe(12);
    await db.batch([db.prepare("x")]);
    expect(written(t)).toBe(12);
  });

  it("M4. the test hook `meta` (test/worker/d1-hooks.ts) sees every result's meta: around a timed database its sum is the meter's", async () => {
    const { table, drop } = await scratch();
    try {
      const t = stepTimer();
      let hooked = 0;
      let calls = 0;
      const db = hookedDb(timedDb(env.DB, t), {
        meta: (m) => {
          calls++;
          if (typeof m.rows_written === "number") hooked += m.rows_written;
        },
      });
      const ins = db.prepare(`INSERT INTO ${table} (v) VALUES (?)`);
      await ins.bind("a").run();
      await db.prepare(`SELECT v FROM ${table}`).all();
      await db.batch([ins.bind("b"), ins.bind("c"), db.prepare(`DELETE FROM ${table} WHERE v = 'a'`)]);
      await db.prepare(`SELECT v FROM ${table}`).first();
      expect(calls).toBe(5); // run, all, three batch results; never .first()
      expect(hooked).toBeGreaterThan(0);
      expect(written(t)).toBe(hooked);
    } finally {
      await drop();
    }
  });
});

type Outcome =
  | { ok: unknown }
  | { threw: "sync" | "async"; isError: boolean; ctor: string; name: string; message: string };

const failure = (where: "sync" | "async", e: unknown): Outcome => ({
  threw: where,
  isError: e instanceof Error,
  ctor: (e as { constructor?: { name?: string } } | null)?.constructor?.name ?? "",
  name: e instanceof Error ? e.name : "",
  message: e instanceof Error ? e.message : String(e),
});

/** Runs `fn` and says how it ended: a value, or a throw (synchronous, or a rejection) and its error's class and text. */
async function outcome(fn: () => unknown): Promise<Outcome> {
  let p: unknown;
  try {
    p = fn();
  } catch (e) {
    return failure("sync", e);
  }
  try {
    return { ok: await p };
  } catch (e) {
    return failure("async", e);
  }
}

/** Test 5's cases against `db`, in order, on the empty scratch table `table`. */
async function d1Cases(db: D1Database, table: string): Promise<Record<string, unknown>> {
  const rows = async () => (await env.DB.prepare(`SELECT v, n FROM ${table} ORDER BY v`).all()).results;
  const changes = (rs: D1Result[]) => rs.map((r) => r.meta.changes);
  const ins = db.prepare(`INSERT INTO ${table} (v, n) VALUES (?, ?)`);
  const out: Record<string, unknown> = {};
  // (a) one statement prepared once, bound three times, the three in one batch.
  out.a = await outcome(async () => changes(await db.batch([ins.bind("a", 1), ins.bind("b", 2), ins.bind("c", 3)])));
  out.aRows = await rows();
  // (b) a batch of an unbound and a bound statement.
  out.b = await outcome(async () => changes(await db.batch([db.prepare(`UPDATE ${table} SET n = n + 10`), ins.bind("d", 4)])));
  out.bRows = await rows();
  // (c) every read of a bound statement.
  const sel = db.prepare(`SELECT v, n FROM ${table} WHERE n > ? ORDER BY v`).bind(10);
  out.first = await outcome(() => sel.first());
  out.firstCol = await outcome(() => sel.first("v"));
  out.all = await outcome(async () => (await sel.all()).results);
  out.run = await outcome(async () => {
    const r = await sel.run();
    return { success: r.success, results: r.results };
  });
  out.raw = await outcome(() => sel.raw());
  out.rawNames = await outcome(() => sel.raw({ columnNames: true }));
  // (d) a batch whose second statement violates the UNIQUE constraint.
  out.d = await outcome(() => db.batch([ins.bind("e", 5), ins.bind("a", 9)]));
  out.dRows = await rows();
  // (e) a value D1 cannot bind.
  out.e = await outcome(() => db.prepare("SELECT ? AS x").bind(undefined).first());
  // (f) a syntax error.
  out.f = await outcome(() => db.prepare(`SELEC v FROM ${table}`).first());
  return out;
}

describe("timedFetch", () => {
  it("6. times each request by method until its headers; counts statuses ≥ 300 and thrown fetches; an odd method is OTHER", async () => {
    const answers = [
      new Response(null, { status: 201 }),
      new Response(null, { status: 405 }),
      null,
      new Response(null, { status: 200 }),
    ];
    const thrown = new TypeError("network down");
    let i = 0;
    const inner = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      const a = answers[i++];
      if (a === null || a === undefined) throw thrown;
      return a;
    }) as unknown as typeof fetch;
    const t = stepTimer();
    const f = timedFetch("dst", t, inner);
    expect(await f(new Request("https://dav.example.test/a/", { method: "MKCOL" }))).toBe(answers[0]);
    expect(await f(new Request("https://dav.example.test/b/", { method: "MKCOL" }))).toBe(answers[1]);
    await expect(f("https://dav.example.test/c/", { method: "MKCOL" })).rejects.toBe(thrown);
    expect(await f("https://dav.example.test/d", { method: "mkcol-x" })).toBe(answers[3]);
    expect(inner).toHaveBeenCalledTimes(4);
    const { k, s } = t.summary();
    expect(k["http.dst.MKCOL"]![0]).toBe(3);
    expect(k["http.dst.OTHER"]![0]).toBe(1);
    expect(s).toEqual({ "dst.MKCOL.405": 1, "dst.MKCOL.error": 1 });
  });
});
