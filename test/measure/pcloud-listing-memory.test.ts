/**
 * How much memory pCloud listings take, several at once (the pCloud plan of 2026-11-29, 10.16;
 * security audit 2, B L3). pCloud lists a folder in one answer of up to PCLOUD_MAX_LISTING_BYTES
 * (src/providers/pcloud.ts). One answer is held as its text (`boundedText`), a second copy of that
 * text (the `replace` in `parsePcloudJson` that turns ids into strings), the parsed tree, and then
 * `list`'s own items and entries; a scan lists `scanConcurrency` (2 for pCloud) folders at once; a Worker's
 * isolate has 128 MB. This test calls the real adapter in Node with a heap limit, so that the cap
 * can be set where four such listings still fit.
 *
 * NOT part of any suite: test/measure/vitest.config.ts is a project the root vitest.config.ts does
 * not list, so `npm test` and CI never start it. Not typechecked: outside every tsconfig project;
 * lint only. Run it again when the cap, LIST_FIELDS, scanConcurrency or parsePcloudJson changes.
 *
 * What it does. For a body of SR_LISTING_MIB MiB less 1 KiB and a width SR_WIDTH (both from the
 * environment), a PcloudProvider whose fetch seam answers every `listfolder` with a stream that
 * makes the body piece by piece (64 KiB pieces from one entry template; no whole body is ever held
 * by the test), in the shape of the fake's answer for LIST_FIELDS: files with a name of 24
 * characters (every name different), `isfolder`, `size`, a `hash` of 19 digits, `modified`,
 * `encrypted`. SR_NAMES=ascii (the default): the names are ASCII. SR_NAMES=wide: each name holds one
 * letter outside Latin-1 (a Cyrillic Ж, two bytes in UTF-8), so V8 keeps the text and its copy as
 * two-byte strings, about twice the memory for the same bytes on the wire; the body is still
 * SR_LISTING_MIB MiB less 1 KiB, so it holds a few entries fewer. Then SR_WIDTH calls of `list` on
 * SR_WIDTH folders at once, their results kept until all have ended (a scan holds them). It asserts
 * only that every call answered the number of entries that was sent. It prints, each line starting
 * with MEASURE: the heap limit V8 really set (`v8.getHeapStatistics().heap_size_limit`, before the
 * listings: a run whose limit is not near SR_HEAP_MB is not a measurement, the flags did not reach
 * the fork), the entries in one answer, the heap after a collection just before the calls (the
 * baseline, b), the largest heap seen at an await (information only: the peak is inside `replace`
 * and `JSON.parse`, where no await is), and the resident size at the end.
 *
 * The verdict is whether the fork died, nothing else. A row "fits" when the run ended with its
 * assertion true (exit status 0); it "does not fit" when the fork died of the heap limit (V8's "heap
 * out of memory" in the output, or vitest's report that the worker exited); a run that fails any
 * other way (an assertion, an import) is a broken test, not a row.
 *
 * How it is run: from the repository root after `npm ci`, as two shell commands, on a Linux
 * machine or CI runner with memory to spare (a row that does not fit runs a fork out of memory),
 * not on a computer in use.
 *
 * 1. The baseline, SR_HEAP_MB unset (4,096: no limit that matters); read b from its output:
 *
 *    sh -c 'SR_NAMES=ascii SR_LISTING_MIB=1 SR_WIDTH=4 node node_modules/vitest/vitest.mjs run -c test/measure/vitest.config.ts'
 *
 * 2. One loop over the sixteen rows, with H = b + 64 (MB, rounded up) written in place of <H>: S in
 *    32, 16, 8, 4 by W in 4, 2, 1 with ascii names (twelve), and S in 32, 16, 8, 4 at W = 4 with
 *    wide names (four). It captures each row's output (every line prefixed with the row), goes on
 *    past a row that failed, prints one ROW line per row with one of three outcomes, and ends with
 *    exit status 0, so that the command reports the table and not the last row:
 *
 *    sh -c 'H=<H>; for row in "ascii 32 4" "ascii 32 2" "ascii 32 1" "ascii 16 4" "ascii 16 2" "ascii 16 1" "ascii 8 4" "ascii 8 2" "ascii 8 1" "ascii 4 4" "ascii 4 2" "ascii 4 1" "wide 32 4" "wide 16 4" "wide 8 4" "wide 4 4"; do set -- $row; out=$(SR_HEAP_MB=$H SR_NAMES=$1 SR_LISTING_MIB=$2 SR_WIDTH=$3 node node_modules/vitest/vitest.mjs run -c test/measure/vitest.config.ts 2>&1); status=$?; printf "%s\n" "$out" | sed "s/^/[$1 $2 $3] /"; if [ "$status" -eq 0 ]; then echo "ROW $1 $2 $3 fits"; elif printf "%s" "$out" | grep -Eqi "heap out of memory|worker exited unexpectedly|worker forks emitted error"; then echo "ROW $1 $2 $3 does not fit"; else echo "ROW $1 $2 $3 broken"; fi; done; exit 0'
 *
 * The rule (decided before anything ran; the plan's 10.16): the budget is 64 MB above the
 * baseline for four listings at once; PCLOUD_MAX_LISTING_BYTES becomes the largest of 32, 16 and
 * 8 MiB whose wide row at width 4 fits. If only 4 MiB fits at width 4, or nothing does, nothing is
 * set and the owner decides between a smaller largest folder and a narrower scan.
 *
 * SR_SHAPE=folders (default files; security audit of brief A, L4): every entry a folder with a
 * short name (the index in base 36, one to four characters; with wide names after a Ж), in the
 * shape `{"name":…,"isfolder":true,"modified":…,"encrypted":false}`, about half the bytes of a file
 * entry, so about twice the objects for the same bytes. The rows to run at the chosen cap and
 * width, with H as in step 2 (76 on 2026-12-17), one call:
 *
 *    sh -c 'H=<H>; for row in "ascii folders" "wide folders"; do set -- $row; out=$(SR_HEAP_MB=$H SR_NAMES=$1 SR_SHAPE=$2 SR_LISTING_MIB=8 SR_WIDTH=2 node node_modules/vitest/vitest.mjs run -c test/measure/vitest.config.ts 2>&1); status=$?; printf "%s\n" "$out" | sed "s/^/[$1 $2 8 2] /"; if [ "$status" -eq 0 ]; then echo "ROW $1 $2 8 2 fits"; elif printf "%s" "$out" | grep -Eqi "heap out of memory|worker exited unexpectedly|worker forks emitted error"; then echo "ROW $1 $2 8 2 does not fit"; else echo "ROW $1 $2 8 2 broken"; fi; done; exit 0'
 *
 * If a folders row does not fit, the cap is lowered (or entries counted) before release.
 *
 * Result (2026-12-17; baseline about 12 MiB, H = 76, heap limit 79 MiB): at width 4 only 4 MiB fit
 * (ASCII and wide); ASCII fit 8 MiB at width 2 and 16 MiB at width 1; wide fit 8 MiB at width 2
 * (62,676 entries), not 16 MiB at width 2 or 1. The owner chose 8 MiB at width 2 (OQ-12):
 * PCLOUD_MAX_LISTING_BYTES 8 MiB, pCloud's scanConcurrency 2. Folders at 8 MiB, width 2: ASCII
 * 117,159 and wide 113,992 entries, both fit (2026-12-17). Run the wide row at the chosen cap
 * and width (SR_NAMES=wide SR_LISTING_MIB=8 SR_WIDTH=2) after any change listed above.
 *
 * SR_VIEW=full (the speed plan of 2026-12-18, Task 4, review F1): one listing of SR_LISTING_MIB
 * MiB parsed by a plan view that was filled first. A plan step holds one DstView
 * (src/engine/dst-view.ts) for its whole attempt, up to PLAN_VIEW_PATH_BYTES of counted bytes, and
 * lists a folder below the root through pCloud's `list`, which parses the whole answer before the
 * view's PLAN_LIST_ENTRIES check can drop it. Here, after the baseline: a DstView over the pCloud
 * provider whose `list` answers the root and the fill folders from the test (no request; files of
 * the same name shape, `pc:` + 19 digits as validator) and lists the folder `big` through the real
 * adapter and the streamed body above; its `stat` answers null without a request. The fill folders
 * hold names up to the view's cap (at most PLAN_LIST_ENTRIES a folder, the last one cut so that
 * the counted bytes stay at or under it) and are looked up the way a plan step does (each fill
 * folder's first lookup a stat, its second a listing); the heap is reported after a collection,
 * then two lookups in `big` make the view list it (one listing at a time: SR_WIDTH is not read).
 *
 * Measured 2026-12-18 before the fix (b = 12.4 MiB, H = 77): the view kept every fill folder
 * (70,743 wide names, 24.2 MiB over b); "ascii 8" fit (largest heap 60.5 MiB), "wide 8" did not
 * (out of memory at 80 MiB). The fix: a destination with `scanConcurrency` <= 2 (pCloud) gives back
 * its folders below the root before it lists another one below the root, so each fill listing
 * drops the one before, and `big`'s parse has only the root's listing beside it. The case asserts
 * that behaviour: after `big`, the last fill folder was given back (a lookup in it lists it again,
 * one request, and answers the name from that listing). The verdict is the same as above: the
 * fork survived or died. The budget is the same: H = b + 64 with b from step 1 (the view's own
 * memory counts against it). Both rows must fit.
 *
 * Result after the fix (2026-12-18, b = 12.4 MiB, H = 77, limit 77 MiB): "ascii 8" fit, largest
 * heap 50.1 MiB; "wide 8" fit, 55.8 MiB. Not measured: a root listing near the view's cap beside
 * the 8 MiB parse (the root here lists 64 fill folders and `big`; a root holds at most
 * PLAN_LIST_ENTRIES names).
 * The rows, one call:
 *
 *    sh -c 'H=<H>; for row in "ascii 8" "wide 8"; do set -- $row; out=$(SR_HEAP_MB=$H SR_VIEW=full SR_NAMES=$1 SR_LISTING_MIB=$2 node node_modules/vitest/vitest.mjs run -c test/measure/vitest.config.ts 2>&1); status=$?; printf "%s\n" "$out" | sed "s/^/[view $1 $2] /"; if [ "$status" -eq 0 ]; then echo "ROW view $1 $2 fits"; elif printf "%s" "$out" | grep -Eqi "heap out of memory|worker exited unexpectedly|worker forks emitted error"; then echo "ROW view $1 $2 does not fit"; else echo "ROW view $1 $2 broken"; fi; done; exit 0'
 *
 * If a row does not fit after the fix, the view's cap on pCloud is lowered next (the owner decides).
 */
import v8 from "node:v8";
import { expect, it } from "vitest";
import type { AccessTokens } from "../../src/oauth/tokens.js";
import { DstView, ENTRY_OVERHEAD_BYTES, PLAN_LIST_ENTRIES, PLAN_VIEW_PATH_BYTES } from "../../src/engine/dst-view.js";
import { createPcloudProvider, PCLOUD_MAX_LISTING_BYTES } from "../../src/providers/pcloud.js";
import type { Entry, ListPage } from "../../src/providers/types.js";

const MiB = 1024 * 1024;
const S = Number(process.env.SR_LISTING_MIB ?? "1");
const W = Number(process.env.SR_WIDTH ?? "4");
const NAMES: "ascii" | "wide" = process.env.SR_NAMES === "wide" ? "wide" : "ascii";
const SHAPE: "files" | "folders" = process.env.SR_SHAPE === "folders" ? "folders" : "files";
/** SR_VIEW=full: the case of one listing parsed by a plan view that was filled first (see the header). */
const VIEW = process.env.SR_VIEW === "full";
/** The body of one answer: SR_LISTING_MIB MiB less 1 KiB. */
const BODY_BYTES = S * MiB - 1024;
/** About this many characters of entries per piece of the stream. */
const PIECE = 64 * 1024;

const HEAD = '{"result":0,"metadata":{"name":"listed","isfolder":true,"modified":1700000000,"encrypted":false,"contents":[';
const FOOT = "]}}";
const encoder = new TextEncoder();

/** A name of 24 characters, every one different; with wide names its first letter is a Cyrillic Ж (two bytes in UTF-8). */
function nameOf(i: number): string {
  const name = `file-${String(i).padStart(19, "0")}`;
  return NAMES === "wide" ? `Ж${name.slice(1)}` : name;
}

/** A folder's short name: the index in base 36 (unique); with wide names after a Cyrillic Ж. */
const folderNameOf = (i: number) => (NAMES === "wide" ? `Ж${i.toString(36)}` : i.toString(36));

/** One entry of `contents`, as the fake answers it for LIST_FIELDS (a folder with SR_SHAPE=folders). */
function entryOf(i: number): string {
  if (SHAPE === "folders") return `{"name":"${folderNameOf(i)}","isfolder":true,"modified":1700000000,"encrypted":false}`;
  const hash = 1_000_000_000_000_000_000n + BigInt(i); // 19 digits, written bare as pCloud does
  return `{"name":"${nameOf(i)}","isfolder":false,"size":${i},"hash":${hash},"modified":1700000000,"encrypted":false}`;
}

/** UTF-8 bytes of an entry: its characters, and one more for the wide name's two-byte letter. */
const bytesOfEntry = (i: number) => entryOf(i).length + (NAMES === "wide" ? 1 : 0);

/** How many entries fit the body, and the spaces before its end that make it exactly BODY_BYTES. */
function shape(): { count: number; pad: number } {
  let used = HEAD.length + FOOT.length;
  let count = 0;
  for (;;) {
    const more = (count > 0 ? 1 : 0) + bytesOfEntry(count);
    if (used + more > BODY_BYTES) break;
    used += more;
    count++;
  }
  return { count, pad: BODY_BYTES - used };
}

let peak = 0;
/** Notes the heap now (called at awaits: each pull of a body, each listing that ended). */
function sample(): void {
  const used = process.memoryUsage().heapUsed;
  if (used > peak) peak = used;
}

/** A body made piece by piece as it is read: never held whole. */
function bodyOf(count: number, pad: number): ReadableStream<Uint8Array> {
  let i = 0;
  let stage: "head" | "entries" | "end" | "done" = "head";
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        let text = "";
        if (stage === "head") {
          text = HEAD;
          stage = "entries";
        }
        while (stage === "entries" && text.length < PIECE) {
          if (i >= count) {
            stage = "end";
            break;
          }
          text += (i > 0 ? "," : "") + entryOf(i);
          i++;
        }
        if (stage === "end") {
          text += " ".repeat(pad) + FOOT;
          stage = "done";
        }
        if (text.length > 0) controller.enqueue(encoder.encode(text));
        if (stage === "done") controller.close();
        sample();
      },
    },
    { highWaterMark: 0 },
  );
}

/** One MEASURE line, on stdout through vitest and on stderr at once (it outlives a fork that dies). */
function report(line: string): void {
  console.log(`MEASURE ${line}`);
  process.stderr.write(`MEASURE ${line}\n`);
}

const mb = (bytes: number) => (bytes / MiB).toFixed(1);

it.skipIf(VIEW)(`lists ${W} folders of ${S} MiB at once (${NAMES} names, ${SHAPE})`, async () => {
  expect(BODY_BYTES).toBeGreaterThan(0);
  expect(BODY_BYTES).toBeLessThanOrEqual(PCLOUD_MAX_LISTING_BYTES);
  report(`heap_size_limit ${mb(v8.getHeapStatistics().heap_size_limit)} MiB (SR_HEAP_MB=${process.env.SR_HEAP_MB ?? "unset"})`);
  const { count, pad } = shape();
  report(`entries in one answer: ${count} (${NAMES} names, ${SHAPE}, ${BODY_BYTES} bytes, width ${W})`);

  const tokens: AccessTokens = { get: async () => "measure-token", reject: () => {} };
  const provider = createPcloudProvider(
    { clientId: "measure", clientSecret: "measure", accessToken: "measure-token", region: "us", userId: "1", account: "measure@example.com" },
    {
      fetch: (async () =>
        new Response(bodyOf(count, pad), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } })) as typeof fetch,
      tokens,
      retry: { sleep: async () => {} },
    },
  );

  const gc = (globalThis as { gc?: () => void }).gc;
  expect(gc, "the fork runs with --expose-gc").toBeTypeOf("function");
  gc?.();
  gc?.();
  const baseline = process.memoryUsage().heapUsed;
  peak = baseline;
  report(`baseline (b), the heap after a collection: ${mb(baseline)} MiB`);

  const pages = await Promise.all(
    Array.from({ length: W }, (_, k) =>
      provider.list(`folder-${k}`).then((page) => {
        sample();
        return page;
      }),
    ),
  );
  sample();
  for (const page of pages) expect(page.entries).toHaveLength(count);
  report(`largest heap seen at an await: ${mb(peak)} MiB, ${mb(peak - baseline)} MiB over b (information only)`);
  report(`resident size at the end: ${mb(process.memoryUsage().rss)} MiB`);
});

/** The view's count for one listed name (src/engine/dst-view.ts `read`): its fixed share, path, key (pCloud: the NFC name) and validator. */
const viewBytes = (path: string, name: string, validator: string | null) =>
  ENTRY_OVERHEAD_BYTES + Buffer.byteLength(path) + Buffer.byteLength(name.normalize("NFC")) + (validator === null ? 0 : Buffer.byteLength(validator));

/** Fill folders the root lists (more than are used; the root's own bytes are counted for all of them). */
const FILL_FOLDERS = 64;

it.runIf(VIEW)(`lists one folder of ${S} MiB in a plan view filled first (${NAMES} names, ${SHAPE})`, async () => {
  expect(BODY_BYTES).toBeGreaterThan(0);
  expect(BODY_BYTES).toBeLessThanOrEqual(PCLOUD_MAX_LISTING_BYTES);
  report(`heap_size_limit ${mb(v8.getHeapStatistics().heap_size_limit)} MiB (SR_HEAP_MB=${process.env.SR_HEAP_MB ?? "unset"})`);
  const { count, pad } = shape();
  report(`entries in the big answer: ${count} (${NAMES} names, ${SHAPE}, ${BODY_BYTES} bytes; PLAN_LIST_ENTRIES ${PLAN_LIST_ENTRIES})`);

  const tokens: AccessTokens = { get: async () => "measure-token", reject: () => {} };
  const pcloud = createPcloudProvider(
    { clientId: "measure", clientSecret: "measure", accessToken: "measure-token", region: "us", userId: "1", account: "measure@example.com" },
    {
      fetch: (async () =>
        new Response(bodyOf(count, pad), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } })) as typeof fetch,
      tokens,
      retry: { sleep: async () => {} },
    },
  );

  // The plan of the fill: the root lists FILL_FOLDERS folders and `big`; the fill folders take what
  // is left of the cap, at most PLAN_LIST_ENTRIES names each, the last one cut.
  const ROOT = "r";
  const folderPath = (k: number) => `${ROOT}/f${k}`;
  const validatorOf = (i: number) => `pc:${1_000_000_000_000_000_000n + BigInt(i)}`;
  let rootBytes = viewBytes(`${ROOT}/big`, "big", null);
  for (let k = 0; k < FILL_FOLDERS; k++) rootBytes += viewBytes(folderPath(k), `f${k}`, null);
  const sizes: number[] = [];
  let kept = rootBytes;
  let next = 0; // the global index of the next fill name: every name and validator different
  for (let k = 0; k < FILL_FOLDERS; k++) {
    let n = 0;
    while (n < PLAN_LIST_ENTRIES) {
      const i = next + n;
      const b = viewBytes(`${folderPath(k)}/${nameOf(i)}`, nameOf(i), validatorOf(i));
      if (kept + b > PLAN_VIEW_PATH_BYTES) break;
      kept += b;
      n++;
    }
    if (n === 0) break;
    sizes.push(n);
    next += n;
    if (n < PLAN_LIST_ENTRIES) break;
  }
  expect(sizes.length, "the fill fits in FILL_FOLDERS folders").toBeLessThan(FILL_FOLDERS);
  /** The global index of each fill folder's first name. */
  const firsts: number[] = [];
  let at = 0;
  for (const n of sizes) {
    firsts.push(at);
    at += n;
  }

  const dst = {
    capabilities: pcloud.capabilities, // pCloud has no name set (`names`): keys are the NFC names
    stat: async (): Promise<Entry | null> => null,
    list: async (dir: string, cursor?: string): Promise<ListPage> => {
      if (dir === `${ROOT}/big`) return pcloud.list(dir, cursor);
      if (dir === ROOT) {
        const entries: Entry[] = [{ path: `${ROOT}/big`, size: 0, mtime: null, isDir: true, validator: null }];
        for (let k = 0; k < FILL_FOLDERS; k++) entries.push({ path: folderPath(k), size: 0, mtime: null, isDir: true, validator: null });
        return { entries };
      }
      const k = Number(dir.slice(`${ROOT}/f`.length));
      const entries: Entry[] = [];
      for (let j = 0; j < sizes[k]!; j++) {
        const i = firsts[k]! + j;
        entries.push({ path: `${dir}/${nameOf(i)}`, size: i, mtime: 1_700_000_000_000, isDir: false, validator: validatorOf(i) });
      }
      return { entries };
    },
  };

  const gc = (globalThis as { gc?: () => void }).gc;
  expect(gc, "the fork runs with --expose-gc").toBeTypeOf("function");
  gc?.();
  gc?.();
  const baseline = process.memoryUsage().heapUsed;
  peak = baseline;
  report(`baseline (b), the heap after a collection: ${mb(baseline)} MiB`);

  const view = new DstView(dst, ROOT);
  for (let k = 0; k < sizes.length; k++) {
    expect(await view.lookup(`${folderPath(k)}/first-lookup`)).toBeNull(); // a stat
    expect(await view.lookup(`${folderPath(k)}/second-lookup`)).toBeNull(); // the listing
  }
  const fillRequests = view.requests;
  expect(fillRequests).toBe(1 + 2 * sizes.length);
  gc?.();
  gc?.();
  const full = process.memoryUsage().heapUsed;
  report(`after the fill: ${next} names in ${sizes.length} folders looked up (${kept} counted bytes of ${PLAN_VIEW_PATH_BYTES}; pCloud keeps the root and the last folder); heap ${mb(full)} MiB, ${mb(full - baseline)} MiB over b`);
  peak = Math.max(peak, full);

  expect(await view.lookup(`${ROOT}/big/first-lookup`)).toBeNull(); // a stat
  sample();
  const big = await view.lookup(`${ROOT}/big/second-lookup`); // the listing of `big`, through pCloud
  sample();
  report(`the big lookup answered ${big === null ? "null" : "an entry"} (unlistable over PLAN_LIST_ENTRIES: a stat, null here)`);

  // The fix: listing `big` gave back the last fill folder (nothing below the root is kept beside a
  // pCloud listing below the root). A lookup in it lists it again, one request, and is answered
  // from that listing.
  const last = sizes.length - 1;
  const asked = `${folderPath(last)}/${nameOf(firsts[last]!)}`;
  const before = view.requests;
  expect(await view.lookup(asked)).toMatchObject({ path: asked, isDir: false });
  expect(view.requests).toBe(before + 1);
  report(`largest heap seen at an await: ${mb(peak)} MiB, ${mb(peak - baseline)} MiB over b (information only)`);
  report(`resident size at the end: ${mb(process.memoryUsage().rss)} MiB`);
});
