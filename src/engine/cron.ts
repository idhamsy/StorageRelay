/**
 * 5-field cron expressions evaluated in an IANA time zone (spec §8.3), with no dependencies:
 * the zone's wall clock comes from `Intl.DateTimeFormat`.
 *
 * Syntax: `minute hour day-of-month month day-of-week`; each field is a comma list of `*`,
 * `*\/n`, `a`, `a-b` or `a-b/n` (decimal numbers of one or two digits). Day-of-week is 0–7, 0
 * and 7 both Sunday. No names (`MON`, `JAN`), macros (`@daily`), `?`, `L`, `W` or `#`.
 *
 * Day rule (Vixie cron): when both day fields are restricted, a day matches if EITHER matches;
 * when either field starts with `*`, both must match (so the `*` one is a no-op).
 *
 * Daylight saving (the rule the scheduler and `nextRuns` share): the expression is matched
 * against the local wall clock, so "every day at 02:00" stays at 02:00 local. A wall time that
 * does not exist (skipped by a spring-forward change) does not run that day; a wall time that
 * happens twice (fall-back) runs once, at its first instant, because the scheduler only ever
 * claims a minute key (`YYYY-MM-DDTHH:mm`, local) later than the last one it claimed.
 *
 * Frequency: the Worker's cron tick runs every 5 minutes and starts at most one run per job per
 * tick, so expressions whose minutes can fire less than 5 minutes apart are refused. So are
 * expressions that can never fire (a day-of-month no selected month has, such as `0 0 30 2 *`).
 *
 * Zones are canonicalised to the name Intl resolves (`asia/jakarta` → `Asia/Jakarta`); the
 * formatter cache is bounded (TZ_CACHE_LIMIT, least recently used evicted).
 */
import { ApiError } from "../http/errors.js";

export interface CronSpec {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domStar: boolean;
  dowStar: boolean;
}

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** 0 = Sunday … 6 = Saturday. */
  dow: number;
}

/** Longest expression accepted (a generous bound; real ones are under 40 characters). */
export const MAX_CRON_LENGTH = 100;
/** Most items in one field's comma list. */
const MAX_LIST_ITEMS = 60;
/** Shortest gap, in minutes, between two occurrences (the cron tick interval). */
export const MIN_INTERVAL_MINUTES = 5;
/**
 * `nextRuns` looks at most this far ahead: 4 years + 1 day, so the next Feb 29 is always found
 * (the walk checks one calendar date per day, a few ms for the whole horizon).
 */
export const NEXT_RUNS_HORIZON_DAYS = 4 * 365 + 1 + 1;

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
/** Days in each month (index 1–12); February counts 29 so a leap day is valid. */
const MONTH_DAYS = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

interface FieldDef {
  name: string;
  min: number;
  max: number;
  /** The values `*` stands for (day-of-week: 0–6, 7 being an alias of 0). */
  starMax: number;
}

const FIELDS: readonly FieldDef[] = [
  { name: "minute", min: 0, max: 59, starMax: 59 },
  { name: "hour", min: 0, max: 23, starMax: 23 },
  { name: "day-of-month", min: 1, max: 31, starMax: 31 },
  { name: "month", min: 1, max: 12, starMax: 12 },
  { name: "day-of-week", min: 0, max: 7, starMax: 6 },
];

const invalidCron = (message: string) => new ApiError(400, "invalid_cron", message);

function fieldError(f: FieldDef, item: string, why: string): ApiError {
  // The item is echoed only when it is short and printable (it came from the client).
  const shown = /^[0-9*/,-]{1,12}$/.test(item) ? ` "${item}"` : "";
  return invalidCron(`${f.name} field${shown}: ${why}`);
}

function num(f: FieldDef, item: string, raw: string): number {
  if (!/^\d{1,2}$/.test(raw)) throw fieldError(f, item, `expected numbers ${f.min}-${f.max}`);
  const n = Number(raw);
  if (n < f.min || n > f.max) throw fieldError(f, item, `values must be ${f.min}-${f.max}`);
  return n;
}

function parseField(f: FieldDef, text: string): { values: Set<number>; star: boolean } {
  const items = text.split(",");
  if (items.length > MAX_LIST_ITEMS) throw fieldError(f, "", `at most ${MAX_LIST_ITEMS} list items`);
  const values = new Set<number>();
  for (const item of items) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item);
    if (m === null) throw fieldError(f, item, "use *, a number, a-b, */n or a-b/n");
    const [, head, a, b, stepRaw] = m;
    let lo: number;
    let hi: number;
    if (head === "*") {
      lo = f.min;
      hi = f.starMax;
    } else {
      lo = num(f, item, a!);
      hi = b === undefined ? lo : num(f, item, b);
      if (b === undefined && stepRaw !== undefined) throw fieldError(f, item, "a step needs * or a range (a-b/n)");
      if (hi < lo) throw fieldError(f, item, "a range must go from low to high");
    }
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d{1,2}$/.test(stepRaw)) throw fieldError(f, item, "invalid step");
      step = Number(stepRaw);
      const span = f.starMax - f.min;
      if (step < 1 || step > span) throw fieldError(f, item, `a step must be 1-${span}`);
    }
    for (let v = lo; v <= hi; v += step) values.add(f.name === "day-of-week" && v === 7 ? 0 : v);
  }
  return { values, star: text.startsWith("*") };
}

/** Throws if two occurrences could be less than MIN_INTERVAL_MINUTES apart. */
function checkInterval(minutes: Set<number>, hours: Set<number>): void {
  const m = [...minutes].sort((x, y) => x - y);
  let gap = Infinity;
  for (let i = 1; i < m.length; i++) gap = Math.min(gap, m[i]! - m[i - 1]!);
  // The last minute of one hour and the first of the next, when consecutive hours both fire
  // (23 → 0 counts: some day pair can have both).
  const consecutiveHours = [...hours].some((h) => hours.has((h + 1) % 24));
  if (consecutiveHours) gap = Math.min(gap, m[0]! + 60 - m[m.length - 1]!);
  if (gap < MIN_INTERVAL_MINUTES) {
    throw invalidCron(
      `minute field: runs more often than every ${MIN_INTERVAL_MINUTES} minutes (schedules are checked every ${MIN_INTERVAL_MINUTES} minutes)`,
    );
  }
}

/** Parses a 5-field expression; anything invalid → ApiError(400, "invalid_cron", <which field>). */
export function parseCron(expr: string): CronSpec {
  if (typeof expr !== "string" || expr.length > MAX_CRON_LENGTH) {
    throw invalidCron(`expected 5 fields (minute hour day-of-month month day-of-week), at most ${MAX_CRON_LENGTH} characters`);
  }
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5 || parts[0] === "") {
    throw invalidCron("expected 5 fields (minute hour day-of-month month day-of-week)");
  }
  const [minute, hour, dom, month, dow] = parts.map((p, i) => parseField(FIELDS[i]!, p)) as [
    ReturnType<typeof parseField>,
    ReturnType<typeof parseField>,
    ReturnType<typeof parseField>,
    ReturnType<typeof parseField>,
    ReturnType<typeof parseField>,
  ];
  checkInterval(minute.values, hour.values);
  // With day-of-week `*` only day-of-month decides (both restricted: either may match, so some
  // weekday always fires); it must name a day that one of the selected months has.
  if (dow.star && !dom.star && ![...month.values].some((m) => [...dom.values].some((d) => d <= MONTH_DAYS[m]!))) {
    throw invalidCron("day-of-month field: never occurs in the selected months");
  }
  return {
    minute: minute.values,
    hour: hour.values,
    dom: dom.values,
    month: month.values,
    dow: dow.values,
    domStar: dom.star,
    dowStar: dow.star,
  };
}

// ---------------------------------------------------------------------------------------------
// Time zones

interface Zone {
  canonical: string;
  format: Intl.DateTimeFormat;
}

/** Most zone spellings cached at once (the least recently used is evicted). */
export const TZ_CACHE_LIMIT = 128;
/** Keyed by the spelling asked for; Map order is least to most recently used. */
const zones = new Map<string, Zone>();
/** IANA-style names only ("Area/Location", "UTC", "Etc/GMT+5"): no "+05:30" offsets. */
const TZ_SHAPE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;
const MAX_TZ_LENGTH = 64;

const invalidTz = () => new ApiError(400, "invalid_timezone", "tz must be an IANA time zone such as Europe/Berlin");

/** How many zone spellings are cached (for tests). */
export const tzCacheSize = () => zones.size;

function zone(tz: string): Zone {
  const cached = zones.get(tz);
  if (cached !== undefined) {
    zones.delete(tz);
    zones.set(tz, cached);
    return cached;
  }
  if (typeof tz !== "string" || tz.length > MAX_TZ_LENGTH || !TZ_SHAPE.test(tz)) throw invalidTz();
  let f: Intl.DateTimeFormat;
  try {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      calendar: "gregory",
      numberingSystem: "latn",
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    });
  } catch {
    throw invalidTz();
  }
  const z: Zone = { canonical: f.resolvedOptions().timeZone, format: f };
  zones.set(tz, z);
  if (zones.size > TZ_CACHE_LIMIT) zones.delete(zones.keys().next().value!);
  return z;
}

/**
 * The zone's canonical name as Intl resolves it (`asia/jakarta` → `Asia/Jakarta`). Unknown or
 * non-IANA → ApiError(400, "invalid_timezone").
 */
export function canonicalTimeZone(tz: string): string {
  return zone(tz).canonical;
}

/** Throws ApiError(400, "invalid_timezone") unless `tz` is a time zone this runtime knows. */
export function assertTimeZone(tz: string): void {
  zone(tz);
}

/** The wall clock in `tz` at `at` (to the minute). Unknown zone → ApiError(400, "invalid_timezone"). */
export function localParts(at: Date, tz: string): LocalParts {
  const parts = zone(tz).format.formatToParts(at);
  const get = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value);
  const year = get("year");
  const month = get("month");
  const day = get("day");
  const hour = get("hour") % 24;
  const minute = get("minute");
  return { year, month, day, hour, minute, dow: new Date(Date.UTC(year, month - 1, day)).getUTCDay() };
}

/** The wall clock as milliseconds of a UTC date with the same fields (minute precision). */
function wallMs(at: number, tz: string): number {
  const p = localParts(new Date(at), tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** "YYYY-MM-DDTHH:mm" in `tz`; lexical order is wall-clock order. */
export function minuteKey(at: Date, tz: string): string {
  return wallKey(new Date(wallMs(at.getTime(), tz)));
}

function dayMatches(spec: CronSpec, month: number, day: number, dow: number): boolean {
  if (!spec.month.has(month)) return false;
  const domOk = spec.dom.has(day);
  const dowOk = spec.dow.has(dow);
  return spec.domStar || spec.dowStar ? domOk && dowOk : domOk || dowOk;
}

/** Whether `at` (to the minute) matches `spec` on the wall clock of `tz`. */
export function cronMatches(spec: CronSpec, at: Date, tz: string): boolean {
  const p = localParts(at, tz);
  return spec.minute.has(p.minute) && spec.hour.has(p.hour) && dayMatches(spec, p.month, p.day, p.dow);
}

const wallMatches = (spec: CronSpec, wall: Date) =>
  spec.minute.has(wall.getUTCMinutes()) &&
  spec.hour.has(wall.getUTCHours()) &&
  dayMatches(spec, wall.getUTCMonth() + 1, wall.getUTCDate(), wall.getUTCDay());

const wallKey = (wall: Date) =>
  `${pad(wall.getUTCFullYear(), 4)}-${pad(wall.getUTCMonth() + 1)}-${pad(wall.getUTCDate())}T${pad(wall.getUTCHours())}:${pad(wall.getUTCMinutes())}`;

/** The minute key one wall-clock minute before `key` ("2026-11-06T00:00" → "2026-11-05T23:59"). */
export function minuteBefore(key: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(key);
  if (m === null) throw new RangeError("not a minute key");
  const [, y, mo, d, h, mi] = m.map(Number) as [number, number, number, number, number, number];
  return wallKey(new Date(Date.UTC(y, mo - 1, d, h, mi) - MINUTE_MS));
}

/**
 * The greatest minute key (the latest wall time) among the minutes in (now − `minutes` min, now]
 * that match `spec` in `tz`, or null when none does. When the zone's offset is the same at both
 * ends of the window (no transition inside it) the wall clock is plain arithmetic, so a 60-minute
 * window costs two Intl calls; across a transition every minute is read from Intl.
 */
export function latestMatchKey(spec: CronSpec, tz: string, now: Date, minutes: number): string | null {
  const end = Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS;
  const start = end - (minutes - 1) * MINUTE_MS;
  const offStart = wallMs(start, tz) - start;
  const steady = offStart === wallMs(end, tz) - end;
  let best: number | null = null;
  for (let t = end; t >= start; t -= MINUTE_MS) {
    const wall = steady ? t + offStart : wallMs(t, tz);
    if ((best === null || wall > best) && wallMatches(spec, new Date(wall))) {
      best = wall;
      // Without a transition the wall clock only goes back from here.
      if (steady) break;
    }
  }
  return best === null ? null : wallKey(new Date(best));
}

/**
 * The first instant whose wall clock in `tz` reads `wall` (a UTC-fields timestamp), or null when
 * that wall time does not exist (a spring-forward gap). Offsets are sampled a day either side,
 * which covers any single transition near `wall`.
 */
function firstInstantOf(wall: number, tz: string): number | null {
  const offsets = new Set([wall - DAY_MS, wall, wall + DAY_MS].map((t) => wallMs(t, tz) - t));
  let best: number | null = null;
  for (const off of offsets) {
    const t = wall - off;
    if (wallMs(t, tz) === wall && (best === null || t < best)) best = t;
  }
  return best;
}

/**
 * The next `count` occurrences strictly after `from`, within NEXT_RUNS_HORIZON_DAYS, as the
 * scheduler would start them: a skipped wall time is left out, a repeated one listed once (its
 * first instant). Walks the zone's calendar day by day, resolving only matching wall times, in
 * ascending order (the first instants of ascending wall times ascend too).
 */
export function nextRuns(spec: CronSpec, tz: string, from: Date, count: number): Date[] {
  const out: Date[] = [];
  const fromMs = from.getTime();
  const limit = fromMs + NEXT_RUNS_HORIZON_DAYS * DAY_MS;
  const fromWall = wallMs(fromMs, tz);
  // Wall times well before `from`'s own wall time cannot come after it (offsets move by hours).
  const earliestWall = fromWall - 3 * 3_600_000;
  const start = localParts(from, tz);
  const hours = [...spec.hour].sort((a, b) => a - b);
  const minutes = [...spec.minute].sort((a, b) => a - b);
  for (let d = -1; d <= NEXT_RUNS_HORIZON_DAYS + 1 && out.length < count; d++) {
    const date = new Date(Date.UTC(start.year, start.month - 1, start.day + d));
    if (!dayMatches(spec, date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCDay())) continue;
    for (const h of hours) {
      for (const m of minutes) {
        const wall = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), h, m);
        if (wall < earliestWall) continue;
        const t = firstInstantOf(wall, tz);
        if (t === null || t <= fromMs) continue;
        if (t > limit) return out;
        out.push(new Date(t));
        if (out.length === count) return out;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Summaries

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/**
 * A plain-English summary for the UI's preset shapes, times in the schedule's own zone:
 *   every N minutes (`*\/N * * * *`, N dividing 60) → "Every 15 minutes"
 *   hourly  (`M * * * *`)     → "Every hour at :05"
 *   daily   (`M H * * *`)     → "Every day at 02:00"
 *   weekdays (`M H * * 1-5`)  → "Every weekday (Mon-Fri) at 02:00"
 *   weekly  (`M H * * D`)     → "Every Sunday at 03:00"
 * null for anything else (a custom expression) or an invalid one.
 */
export function describeCron(expr: string): string | null {
  try {
    parseCron(expr);
  } catch {
    return null;
  }
  const f = expr.trim().split(/\s+/);
  const [min, hour, dom, month, dow] = f as [string, string, string, string, string];
  const isNum = (s: string) => /^\d{1,2}$/.test(s);
  if (dom !== "*" || month !== "*") return null;
  const every = /^\*\/(\d{1,2})$/.exec(min);
  if (every !== null && hour === "*" && dow === "*") {
    const n = Number(every[1]);
    return 60 % n === 0 ? `Every ${n} minutes` : null;
  }
  if (!isNum(min)) return null;
  const mm = pad(Number(min));
  if (hour === "*") return dow === "*" ? `Every hour at :${mm}` : null;
  if (!isNum(hour)) return null;
  const time = `${pad(Number(hour))}:${mm}`;
  if (dow === "*") return `Every day at ${time}`;
  if (dow === "1-5") return `Every weekday (Mon-Fri) at ${time}`;
  if (/^[0-7]$/.test(dow)) return `Every ${DAY_NAMES[Number(dow) % 7]} at ${time}`;
  return null;
}
