/**
 * The schedule editor's logic (pure; tested in test/web/schedule.test.ts). A job's schedule is
 * a 5-field cron expression matched against the wall clock of the job's own time zone (see
 * src/engine/cron.ts), so a preset's times are entered in that zone and stored as they are:
 * "Daily at 02:00" in Asia/Jakarta is `0 2 * * *` with tz Asia/Jakarta.
 *
 * Zones are compared through Intl on both sides: workerd's ICU may store a legacy alias
 * (`Asia/Kolkata` comes back as `Asia/Calcutta`), which is the same zone, not a change.
 */

export type SchedulePreset =
  | { kind: "manual" }
  | { kind: "hourly"; minute: number }
  | { kind: "daily"; time: string }
  /** `days`: 0 = Sunday … 6 = Saturday. */
  | { kind: "weekly"; days: number[]; time: string }
  | { kind: "custom"; cron: string };

export type PresetKind = SchedulePreset["kind"];

export type ScheduleErrors = Partial<Record<"minute" | "time" | "days" | "cron" | "tz", string>>;

export const DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const DAY_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
/** Weekly day toggles, Monday first as in the mockup. */
export const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const NUM = /^\d{1,2}$/;
const pad = (n: number) => String(n).padStart(2, "0");

function splitTime(time: string): [number, number] {
  const m = TIME.exec(time);
  return m === null ? [0, 0] : [Number(m[1]), Number(m[2])];
}

const sortedDays = (days: readonly number[]) => [...new Set(days.map((d) => d % 7))].sort((a, b) => a - b);

/** The stored expression for a preset; null for Manual (no schedule). */
export function presetToCron(p: SchedulePreset): string | null {
  switch (p.kind) {
    case "manual":
      return null;
    case "hourly":
      return `${p.minute} * * * *`;
    case "daily": {
      const [h, m] = splitTime(p.time);
      return `${m} ${h} * * *`;
    }
    case "weekly": {
      const [h, m] = splitTime(p.time);
      return `${m} ${h} * * ${sortedDays(p.days).join(",")}`;
    }
    case "custom":
      return p.cron.trim().split(/\s+/).join(" ");
  }
}

/** Day-of-week as a plain list ("1,3,5", "1-5", "0", "7"); null for anything else (steps, `*`). */
function parseDays(field: string): number[] | null {
  const days: number[] = [];
  for (const part of field.split(",")) {
    const range = /^(\d)-(\d)$/.exec(part);
    if (range !== null) {
      const [a, b] = [Number(range[1]), Number(range[2])];
      if (a > b || b > 7) return null;
      for (let d = a; d <= b; d++) days.push(d);
    } else if (/^\d$/.test(part) && Number(part) <= 7) {
      days.push(Number(part));
    } else {
      return null;
    }
  }
  return sortedDays(days);
}

/** The preset that produces `cron`, or a custom expression when none does. */
export function cronToPreset(cron: string | null): SchedulePreset {
  if (cron === null) return { kind: "manual" };
  const custom: SchedulePreset = { kind: "custom", cron };
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return custom;
  const [min, hour, dom, month, dow] = f as [string, string, string, string, string];
  if (dom !== "*" || month !== "*" || !NUM.test(min) || Number(min) > 59) return custom;
  const minute = Number(min);
  if (hour === "*") return dow === "*" ? { kind: "hourly", minute } : custom;
  if (!NUM.test(hour) || Number(hour) > 23) return custom;
  const time = `${pad(Number(hour))}:${pad(minute)}`;
  if (dow === "*") return { kind: "daily", time };
  const days = parseDays(dow);
  if (days === null) return custom;
  if (days.length === 7) return { kind: "daily", time };
  return { kind: "weekly", days, time };
}

/** Errors keyed by the input they belong to; empty when the preset can be saved. */
export function validatePreset(p: SchedulePreset): ScheduleErrors {
  switch (p.kind) {
    case "manual":
      return {};
    case "hourly":
      return Number.isInteger(p.minute) && p.minute >= 0 && p.minute <= 59 ? {} : { minute: "Enter a minute from 0 to 59" };
    case "daily":
      return TIME.test(p.time) ? {} : { time: "Enter a time such as 02:00" };
    case "weekly":
      if (p.days.length === 0) return { days: "Pick at least one day" };
      return TIME.test(p.time) ? {} : { time: "Enter a time such as 02:00" };
    case "custom":
      return p.cron.trim().split(/\s+/).length === 5 ? {} : { cron: "Enter a cron expression with 5 fields" };
  }
}

/** "A", "A and B", "A, B and C". */
function listOf(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * One line describing the schedule, as in the mockup. For a custom expression the server's
 * summary (from `POST /api/schedule/preview`) is used when it has one.
 */
export function scheduleSummary(p: SchedulePreset, tz: string, serverSummary?: string | null): string {
  switch (p.kind) {
    case "manual":
      return "Manual — runs only when you click Run now";
    case "hourly":
      return `Every hour at minute ${p.minute}`;
    case "daily":
      return `Every day at ${p.time} (${tz})`;
    case "weekly": {
      const days = sortedDays(p.days);
      const ordered = [...days.filter((d) => d !== 0), ...days.filter((d) => d === 0)];
      let when: string;
      if (days.length === 7) when = "day";
      else if (days.join(",") === "1,2,3,4,5") when = "weekday (Mon–Fri)";
      else if (ordered.length === 1) when = DAY_LONG[ordered[0]!]!;
      else when = listOf(ordered.map((d) => DAY_SHORT[d]!));
      return `Every ${when} at ${p.time} (${tz})`;
    }
    case "custom":
      return serverSummary ? `${serverSummary} (${tz})` : `Custom: ${presetToCron(p)} (${tz})`;
  }
}

/** True when the expression runs in every hour: such schedules are quiet in a repeated hour. */
export function firesEveryHour(cron: string | null): boolean {
  if (cron === null) return false;
  const f = cron.trim().split(/\s+/);
  return f.length === 5 && f[1] === "*";
}

/** Most entries each per-zone cache keeps: the zone input can produce any string, one per keystroke. */
const ZONE_CACHE_MAX = 64;

/**
 * `cache.get(key)`, or `make()` stored under `key`. Bounded: once full, the oldest entry goes.
 * Building an `Intl.DateTimeFormat` costs about 1 ms, reusing one about 0.01 ms; sameClock and
 * observesDst format dozens of instants, and the Jobs list runs them per card on every refresh.
 */
function cached<V>(cache: Map<string, V>, key: string, make: () => V): V {
  if (cache.has(key)) return cache.get(key) as V;
  const value = make();
  if (cache.size >= ZONE_CACHE_MAX) {
    const oldest = cache.keys().next();
    if (oldest.done !== true) cache.delete(oldest.value);
  }
  cache.set(key, value);
  return value;
}

const resolvedZones = new Map<string, string | null>();

/** The zone's name as this browser's Intl resolves it, or null when it does not know it. */
export function resolveZone(tz: string): string | null {
  if (tz.trim() === "") return null;
  return cached(resolvedZones, tz, () => {
    try {
      return new Intl.DateTimeFormat(undefined, { timeZone: tz }).resolvedOptions().timeZone;
    } catch {
      return null;
    }
  });
}

/** Whether two zone names are the same zone (a legacy alias equals its current name). */
export function sameZone(a: string, b: string): boolean {
  if (a === b) return true;
  const ra = resolveZone(a);
  const rb = resolveZone(b);
  return ra !== null && ra === rb;
}

/** The browser's own zone (the default for a new job). */
export function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** All zones the browser knows, for the zone input's suggestions. */
export function knownZones(): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  try {
    return intl.supportedValuesOf?.("timeZone") ?? [];
  } catch {
    return [];
  }
}

const offsetFormats = new Map<string, Intl.DateTimeFormat | null>();

/** "UTC+7", "UTC+5:30", "UTC" for the zone at `at`; null for an unknown zone or an invalid date. */
export function zoneOffsetLabel(tz: string, at: Date): string | null {
  const fmt = cached(offsetFormats, tz, () => {
    try {
      return new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "shortOffset" });
    } catch {
      return null;
    }
  });
  if (fmt === null || !Number.isFinite(at.getTime())) return null;
  try {
    const part = fmt.formatToParts(at).find((p) => p.type === "timeZoneName");
    if (part === undefined) return null;
    return /^GMT([+-]0)?$/.test(part.value) ? "UTC" : part.value.replace(/^GMT/, "UTC");
  } catch {
    return null;
  }
}

const occurrenceFormats = new Map<string, Intl.DateTimeFormat>();
/** What the date helpers show for an instant that is not a valid date (malformed server data). */
const NO_DATE = "—";

/**
 * The zone to format in: `tz` when this browser knows it, else UTC. Never throws, so a half-typed
 * zone, or one the server's ICU knows and this browser's does not, cannot take the page down.
 */
function formatZone(tz: string): { zone: string; fallback: boolean } {
  return resolveZone(tz) === null ? { zone: "UTC", fallback: true } : { zone: tz, fallback: false };
}

/**
 * An instant on the wall clock of `tz`: "Thu 6 Nov 02:00". For a zone this browser does not know,
 * the UTC time with a "UTC" label ("Thu 5 Nov 19:00 UTC"); for an invalid date, "—". It never throws.
 */
export function formatOccurrence(iso: string | number, tz: string): string {
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return NO_DATE;
  const { zone, fallback } = formatZone(tz);
  const fmt = cached(occurrenceFormats, zone, () =>
    new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }),
  );
  const parts = Object.fromEntries(fmt.formatToParts(at).map((p) => [p.type, p.value]));
  const text = `${parts["weekday"]} ${parts["day"]} ${parts["month"]} ${parts["hour"]}:${parts["minute"]}`;
  return fallback ? `${text} UTC` : text;
}

const dayFormats = new Map<string, Intl.DateTimeFormat>();

/**
 * The calendar date of `at` in `zone` (a zone formatZone accepted), as the UTC midnight of that
 * date: two such values differ by whole days, whatever the zone's clock changes in between.
 */
function dayNumber(at: number, zone: string): number {
  const fmt = cached(dayFormats, zone, () => new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "numeric", day: "numeric" }));
  const parts = Object.fromEntries(fmt.formatToParts(new Date(at)).map((p) => [p.type, p.value]));
  return Date.UTC(Number(parts["year"]), Number(parts["month"]) - 1, Number(parts["day"]));
}

const DAY_MS = 86_400_000;

/**
 * "today 13:02", "yesterday 23:10", "tomorrow 01:00", else "Sun 1 Nov 08:00", on the clock of `tz`;
 * in UTC with a "UTC" label for a zone this browser does not know; "—" for an invalid date. Never throws.
 */
export function formatWhen(at: number, now: number, tz: string): string {
  // A finite number can still be outside the Date range (±8.64e15 ms), where Intl throws.
  if (!Number.isFinite(new Date(at).getTime()) || !Number.isFinite(new Date(now).getTime())) return NO_DATE;
  const { zone, fallback } = formatZone(tz);
  const full = formatOccurrence(at, zone);
  const label = fallback ? " UTC" : "";
  const time = full.slice(full.lastIndexOf(" ") + 1);
  // Whole calendar days between the two dates on the zone's calendar: days, not 24-hour spans,
  // so a 23- or 25-hour day around a daylight-saving change still has a "tomorrow" and a
  // "yesterday". (NaN for a year Intl cannot show matches no word: the full date is used.)
  const days = (dayNumber(at, zone) - dayNumber(now, zone)) / DAY_MS;
  const word = days === 0 ? "today" : days === -1 ? "yesterday" : days === 1 ? "tomorrow" : null;
  return word === null ? `${full}${label}` : `${word} ${time}${label}`;
}

/**
 * The next runs as the schedule box lists them: on the job's clock and, when the viewer's clock
 * differs, on theirs too. Never throws (see formatOccurrence).
 */
export function nextRunLines(isos: readonly string[], jobTz: string, viewerTz: string): { job: string; viewer: string | null }[] {
  const both = !sameClock(jobTz, viewerTz);
  return isos.map((iso) => ({ job: formatOccurrence(iso, jobTz), viewer: both ? formatOccurrence(iso, viewerTz) : null }));
}

/** A result computed for some inputs (`key`), or null when the inputs have moved on since. */
export function previewForKey<T extends { key: string }>(result: T | null, key: string): T | null {
  return result !== null && key !== "" && result.key === key ? result : null;
}

const MONTH_MS = 30 * DAY_MS;

function offsetMinutes(zone: string, at: number): number | null {
  const label = zoneOffsetLabel(zone, new Date(at));
  if (label === null) return null;
  const m = /^UTC(?:([+-])(\d{1,2})(?::(\d{2}))?)?$/.exec(label);
  if (m === null) return null;
  if (m[1] === undefined) return 0;
  return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? 0));
}

/**
 * Whether two zones show the same wall clock now and at monthly samples over the next two years.
 * For display decisions only ("your time", "Use mine"): browsers that keep zone aliases as given
 * (Firefox) never resolve `Asia/Calcutta` and `Asia/Kolkata` to one name, but their clocks agree.
 * Change detection uses sameZone, which is stricter.
 */
export function sameClock(a: string, b: string, from = Date.now()): boolean {
  if (resolveZone(a) === null || resolveZone(b) === null) return false;
  if (sameZone(a, b)) return true;
  for (let i = 0; i <= 24; i++) {
    const at = from + i * MONTH_MS;
    const oa = offsetMinutes(a, at);
    if (oa === null || oa !== offsetMinutes(b, at)) return false;
  }
  return true;
}

/** Whether the zone's UTC offset changes during the year (it has daylight saving time). */
export function observesDst(tz: string, from = Date.now()): boolean {
  if (resolveZone(tz) === null) return false;
  const first = offsetMinutes(tz, from);
  for (let i = 1; i <= 12; i++) if (offsetMinutes(tz, from + i * MONTH_MS) !== first) return true;
  return false;
}

/** The preset to show after the user picks another frequency: the time (or minute) carries over. */
export function switchPreset(current: SchedulePreset, kind: PresetKind): SchedulePreset {
  if (current.kind === kind) return current;
  const time = current.kind === "daily" || current.kind === "weekly" ? current.time : null;
  switch (kind) {
    case "manual":
      return { kind: "manual" };
    case "hourly":
      return { kind: "hourly", minute: time === null ? (current.kind === "hourly" ? current.minute : 0) : splitTime(time)[1] };
    case "daily":
      return { kind: "daily", time: time ?? "02:00" };
    case "weekly":
      return { kind: "weekly", days: [0], time: time ?? "03:00" };
    case "custom": {
      const cron = current.kind === "manual" ? null : presetToCron(current);
      return { kind: "custom", cron: cron ?? "0 2 * * 1-5" };
    }
  }
}
