/**
 * Verify runs (Plan 3D): the position of a run in `runs.verify_state` and the problems it found in
 * `verify_findings`. A verify step advances the position by compare-and-set, together with its
 * counters and its findings, in one batch (`advanceVerify`): an attempt that lost the race, or
 * that runs after the run ended, writes nothing.
 *
 * src/db/runs.ts imports `initialVerifyState` from this module, so the values this module takes
 * from runs.ts are read when a function runs, never while the module loads.
 */
import { NOT_VERIFIED_CODES } from "../../shared/verify-findings.js";
// A separate line on purpose: test/web/text.test.ts pins the NOT_VERIFIED_CODES import line verbatim.
import { REPAIR_CODES } from "../../shared/verify-findings.js";
import { TERMINAL_STATUSES } from "./runs.js";

/** Problems stored per run; more are only counted (`files_failed` / `files_skipped`). */
export const VERIFY_MAX_FINDINGS = 1000;

/**
 * Finding codes that mean "not verified" (counted in `files_skipped`), not "damaged": one list,
 * in shared/verify-findings.ts (the web UI reads it too). The verify engine's `NOT_VERIFIED` is
 * this list; the run-items view filters by it.
 */
export { NOT_VERIFIED_CODES };

export interface VerifyState {
  phase: "entries" | "versions" | "done";
  /** Row id of the last index entry (phase `entries`) or file version (phase `versions`) handled. */
  after: number;
  versions: boolean;
  /** Pages in a row whose last attempt still could not read any object (decision 15); 0 after any page that read one. */
  exhausted: number;
  /**
   * A large object in progress (the one after `after`): next chunk, its validator, the hex SHA-256
   * of its 96 header bytes (`OpenedFile.headerHash`) and the bytes already counted.
   */
  part?: { chunk: number; validator: string | null; headerHash: string; bytes: number };
}

const PHASES: readonly VerifyState["phase"][] = ["entries", "versions", "done"];
const STATE_KEYS = ["phase", "after", "versions", "exhausted", "part"];
const PART_KEYS = ["chunk", "validator", "headerHash", "bytes"];
const HEADER_HASH = /^[0-9a-f]{64}$/;

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function checkState(s: unknown): VerifyState {
  const bad = (why: string) => new RangeError(`verify state: ${why}`);
  if (!isRecord(s)) throw bad("not an object");
  for (const k of Object.keys(s)) if (!STATE_KEYS.includes(k)) throw bad("unknown key");
  const { phase, after, versions, exhausted } = s;
  if (!PHASES.includes(phase as VerifyState["phase"])) throw bad("unknown phase");
  if (!isCount(after)) throw bad("after must be a non-negative integer");
  if (typeof versions !== "boolean") throw bad("versions must be a boolean");
  if (!isCount(exhausted)) throw bad("exhausted must be a non-negative integer");
  const state: VerifyState = { phase: phase as VerifyState["phase"], after, versions, exhausted };
  if (Object.hasOwn(s, "part")) {
    const p = s.part;
    if (!isRecord(p)) throw bad("part must be an object");
    for (const k of Object.keys(p)) if (!PART_KEYS.includes(k)) throw bad("unknown part key");
    if (state.phase === "done") throw bad("a finished state has no part");
    const { chunk, validator, headerHash, bytes } = p;
    if (!isCount(chunk)) throw bad("part.chunk must be a non-negative integer");
    if (validator !== null && typeof validator !== "string") throw bad("part.validator must be a string or null");
    if (typeof headerHash !== "string" || !HEADER_HASH.test(headerHash)) throw bad("part.headerHash must be hex SHA-256");
    if (!isCount(bytes)) throw bad("part.bytes must be a non-negative integer");
    state.part = { chunk, validator, headerHash, bytes };
  }
  return state;
}

/** The canonical JSON of `s` (fixed key order), as stored in `runs.verify_state`. RangeError when `s` is not valid. */
export function formatVerifyState(s: VerifyState): string {
  const v = checkState(s);
  const out: Record<string, unknown> = { phase: v.phase, after: v.after, versions: v.versions, exhausted: v.exhausted };
  if (v.part !== undefined) {
    out.part = { chunk: v.part.chunk, validator: v.part.validator, headerHash: v.part.headerHash, bytes: v.part.bytes };
  }
  return JSON.stringify(out);
}

/** The state a verify run starts from: the first index entry, previous versions after the entries when `versions`. */
export const initialVerifyState = (versions: boolean): string =>
  formatVerifyState({ phase: "entries", after: 0, versions, exhausted: 0 });

/** The stored state, checked. RangeError on null, malformed JSON, an unknown key or any value out of range. */
export const parseVerifyState = (raw: string | null): VerifyState => {
  if (typeof raw !== "string") throw new RangeError("verify state: missing");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RangeError("verify state: not JSON");
  }
  return checkState(parsed);
};

/** One problem. `versionAt`: 0 for the live copy, else the `created_at` of the version checked. `code`: a fixed code. */
export interface Finding {
  path: string;
  versionAt: number;
  size: number;
  code: string;
}

/**
 * Most bytes of findings JSON bound to one INSERT. D1 caps a bound value at about 2 MB; a page of
 * findings with long multi-byte paths could pass that, so `advanceVerify` splits it.
 */
export const FINDINGS_CHUNK_BYTES = 500_000;

/** `values` (each already JSON) as JSON arrays of at most `maxBytes` UTF-8 bytes each (a single larger value goes alone). */
function jsonChunks(values: readonly string[], maxBytes: number): string[] {
  const enc = new TextEncoder();
  const chunks: string[] = [];
  let rows: string[] = [];
  let bytes = 2; // "[" and "]"
  for (const row of values) {
    const size = enc.encode(row).length + 1; // and its comma
    if (rows.length > 0 && bytes + size > maxBytes) {
      chunks.push(`[${rows.join(",")}]`);
      rows = [];
      bytes = 2;
    }
    rows.push(row);
    bytes += size;
  }
  if (rows.length > 0) chunks.push(`[${rows.join(",")}]`);
  return chunks;
}

/** `findings` as JSON arrays of at most `maxBytes` UTF-8 bytes each (a single larger finding goes alone). */
const findingChunks = (findings: readonly Finding[], maxBytes: number): string[] =>
  jsonChunks(
    findings.map((f) => JSON.stringify({ p: f.path, v: f.versionAt, s: f.size, c: f.code })),
    maxBytes,
  );

const repairCodes: readonly string[] = REPAIR_CODES;

/**
 * The paths whose index entry a step flags for repair (each once), as JSON arrays of at most
 * `maxBytes` UTF-8 bytes each: the live copies (`versionAt` 0) found with a REPAIR_CODES code.
 */
function repairChunks(findings: readonly Finding[], maxBytes: number): string[] {
  const paths = new Set(findings.filter((f) => f.versionAt === 0 && repairCodes.includes(f.code)).map((f) => f.path));
  return jsonChunks([...paths].map((p) => JSON.stringify(p)), maxBytes);
}

const notEnded = () => `status NOT IN (${TERMINAL_STATUSES.map((s) => `'${s}'`).join(", ")})`;

/** The compare-and-set every write of `advanceVerify` is gated on (?1 run id, ?2 the state it read). */
const gate = () =>
  `EXISTS (SELECT 1 FROM runs WHERE id = ?1 AND kind = 'verify' AND verify_state IS ?2 AND ${notEnded()})`;

/**
 * The statement that flags index entries for repair (?1 run id, ?2 the state the step read, ?3 a
 * JSON array of paths): the entries of those paths in the run's job (a primary-key seek per
 * path), not already flagged (a repeated verify rewrites nothing), under the compare-and-set
 * gate. Exported for its query-plan test.
 */
export const repairFlagSql = (): string =>
  `UPDATE index_entries SET repair = 1
   WHERE job_id = (SELECT job_id FROM runs WHERE id = ?1)
     AND path IN (SELECT value FROM json_each(?3))
     AND repair = 0
     AND ${gate()}`;

/**
 * One batch. Every finding is INSERT … SELECT … WHERE EXISTS (SELECT 1 FROM runs WHERE id = ?
 * AND kind = 'verify' AND verify_state IS prev AND status NOT IN (<terminal>)) AND (the run has
 * fewer than VERIFY_MAX_FINDINGS rows), ON CONFLICT DO NOTHING; then, last, UPDATE runs SET
 * verify_state = next, counters += delta under the same three conditions. So an attempt that lost
 * the compare-and-set, or runs after the run ended, inserts nothing and counts nothing: the
 * statements of one batch see the state before its own UPDATE. Returns whether the UPDATE changed the row.
 *
 * The findings go as JSON arrays, one INSERT per chunk of at most FINDINGS_CHUNK_BYTES, all
 * before the UPDATE and each under the same gate. The cap is exact: each INSERT sees the rows
 * the ones before it added, leaves out rows the run already has before numbering the rest, and
 * inserts only the first `VERIFY_MAX_FINDINGS - (rows stored)` of them. `next` must be a valid
 * state in its canonical form (`formatVerifyState`) other than `prev` (a step that does not move
 * cannot tell a replay from a first attempt); RangeError otherwise, and for a negative or
 * fractional delta or finding field, before any write. `chunkBytes` is for tests.
 *
 * Repair after verify: for the findings about a live copy (`versionAt` 0) with a code of
 * REPAIR_CODES (missing, or the object is not the recorded copy), the same batch sets
 * `index_entries.repair = 1` on the entry of that path in the run's job, so the next backup
 * copies the file again (src/engine/plan.ts). One UPDATE per chunk of paths (JSON arrays split
 * as the findings are; `repairFlagSql`, which leaves an entry already flagged as it is), after
 * the finding INSERTs and before the run's UPDATE. They are computed
 * from the findings handed in, not from the rows stored, so the VERIFY_MAX_FINDINGS cap does not
 * limit them; the gate does: a replay, a lost race or a step after the run ended flags nothing. A
 * previous version's finding, a not-verified code and `is_folder` / `not_a_copy` (OWNER_CODES)
 * never flag. Nothing here clears a flag: a later step or verify run that finds nothing leaves it.
 */
export async function advanceVerify(
  db: D1Database,
  runId: string,
  prev: string,
  next: string,
  delta: { done: number; failed: number; skipped: number; bytes: number },
  findings: readonly Finding[],
  chunkBytes = FINDINGS_CHUNK_BYTES,
): Promise<boolean> {
  if (formatVerifyState(parseVerifyState(next)) !== next) throw new RangeError("advanceVerify: next is not canonical");
  if (next === prev) throw new RangeError("advanceVerify: next must differ from prev");
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1) throw new RangeError("advanceVerify: chunkBytes must be positive");
  for (const [k, v] of Object.entries(delta)) {
    if (!isCount(v)) throw new RangeError(`advanceVerify: delta.${k} must be a non-negative integer`);
  }
  for (const f of findings) {
    if (typeof f.path !== "string" || typeof f.code !== "string" || !isCount(f.versionAt) || !isCount(f.size)) {
      throw new RangeError("advanceVerify: a finding needs a path, a code and non-negative integers");
    }
  }
  const stmts: D1PreparedStatement[] = [];
  for (const rows of findingChunks(findings, chunkBytes)) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO verify_findings (run_id, path, version_at, size, code)
           SELECT ?1, n.path, n.version_at, n.size, n.code FROM (
             SELECT json_extract(j.value, '$.p') AS path, json_extract(j.value, '$.v') AS version_at,
               json_extract(j.value, '$.s') AS size, json_extract(j.value, '$.c') AS code,
               ROW_NUMBER() OVER (ORDER BY j.key) AS k
             FROM json_each(?3) AS j
             WHERE NOT EXISTS (SELECT 1 FROM verify_findings f WHERE f.run_id = ?1
               AND f.path = json_extract(j.value, '$.p') AND f.version_at = json_extract(j.value, '$.v'))) AS n
           WHERE ${gate()} AND n.k <= ?4 - (SELECT COUNT(*) FROM verify_findings WHERE run_id = ?1)
           ON CONFLICT DO NOTHING`,
        )
        .bind(runId, prev, rows, VERIFY_MAX_FINDINGS),
    );
  }
  for (const paths of repairChunks(findings, chunkBytes)) {
    stmts.push(
      db.prepare(repairFlagSql()).bind(runId, prev, paths),
    );
  }
  // Last: the result read below is this statement's.
  stmts.push(
    db
      .prepare(
        `UPDATE runs SET verify_state = ?3, files_done = files_done + ?4, files_failed = files_failed + ?5,
           files_skipped = files_skipped + ?6, bytes_done = bytes_done + ?7
         WHERE id = ?1 AND kind = 'verify' AND verify_state IS ?2 AND ${notEnded()}`,
      )
      .bind(runId, prev, next, delta.done, delta.failed, delta.skipped, delta.bytes),
  );
  const res = await db.batch(stmts);
  return res[res.length - 1]!.meta.changes === 1;
}

/** Sets the totals of a verify run, only while both are 0 (a repeated start changes nothing) and the run has not ended. */
export async function setVerifyTotals(db: D1Database, runId: string, files: number, bytes: number): Promise<void> {
  if (!isCount(files) || !isCount(bytes)) throw new RangeError("setVerifyTotals: totals must be non-negative integers");
  await db
    .prepare(
      `UPDATE runs SET files_total = ?2, bytes_total = ?3
       WHERE id = ?1 AND kind = 'verify' AND files_total = 0 AND bytes_total = 0 AND ${notEnded()}`,
    )
    .bind(runId, files, bytes)
    .run();
}

interface FindingRow {
  id: number;
  path: string;
  version_at: number;
  size: number;
  code: string;
}

/**
 * One page of the run's findings, by `verify_findings` row id; `afterId` is the last row id of the
 * previous page (never a path). `notVerified`: true → only NOT_VERIFIED_CODES, false → only the
 * others. `nextId` (the last item's row id) is set when more may follow.
 */
export async function listFindings(
  db: D1Database,
  runId: string,
  opts: { notVerified?: boolean; afterId?: number; limit: number },
): Promise<{ items: Finding[]; nextId?: number }> {
  if (!Number.isSafeInteger(opts.limit) || opts.limit < 1) throw new RangeError("listFindings: limit must be at least 1");
  const afterId = opts.afterId ?? 0;
  if (!isCount(afterId)) throw new RangeError("listFindings: afterId must be a non-negative integer");
  const codes = NOT_VERIFIED_CODES.map((c) => `'${c}'`).join(", ");
  const filter =
    opts.notVerified === undefined ? "" : opts.notVerified ? `AND code IN (${codes})` : `AND code NOT IN (${codes})`;
  const { results } = await db
    .prepare(
      `SELECT rowid AS id, path, version_at, size, code FROM verify_findings
       WHERE run_id = ?1 AND rowid > ?2 ${filter} ORDER BY rowid LIMIT ?3`,
    )
    .bind(runId, afterId, opts.limit + 1)
    .all<FindingRow>();
  const page = results.slice(0, opts.limit);
  const items = page.map((r) => ({ path: r.path, versionAt: r.version_at, size: r.size, code: r.code }));
  return results.length > opts.limit ? { items, nextId: page[page.length - 1]!.id } : { items };
}

/** How many findings the run has stored (at most VERIFY_MAX_FINDINGS). */
export async function countFindings(db: D1Database, runId: string): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM verify_findings WHERE run_id = ?")
    .bind(runId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}
