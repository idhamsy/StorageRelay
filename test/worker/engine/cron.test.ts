// Cron expressions evaluated in an IANA time zone: parsing and validation, matching (local wall
// time, standard dom/dow OR rule), daylight-saving gaps and overlaps, 30/45-minute offsets,
// year and leap-day rollovers, next occurrences and the plain-English preset summaries.
import { describe, expect, it } from "vitest";
import {
  canonicalTimeZone,
  cronMatches,
  describeCron,
  latestMatchKey,
  localParts,
  minuteBefore,
  minuteKey,
  nextRuns,
  parseCron,
  NEXT_RUNS_HORIZON_DAYS,
  TZ_CACHE_LIMIT,
  tzCacheSize,
  type CronSpec,
} from "../../../src/engine/cron.js";
import { ApiError } from "../../../src/http/errors.js";

const range = (a: number, b: number, step = 1) => {
  const out: number[] = [];
  for (let i = a; i <= b; i += step) out.push(i);
  return out;
};
const sorted = (s: Set<number>) => [...s].sort((x, y) => x - y);
const iso = (d: Date[]) => d.map((x) => x.toISOString());

function rejection(fn: () => unknown): ApiError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ApiError);
    return err as ApiError;
  }
  throw new Error("expected an ApiError");
}

describe("parseCron", () => {
  const table: [expr: string, want: Partial<Record<keyof CronSpec, number[] | boolean>>][] = [
    ["*/15 * * * *", { minute: [0, 15, 30, 45], hour: range(0, 23), dom: range(1, 31), month: range(1, 12), dow: range(0, 6), domStar: true, dowStar: true }],
    ["0 2 * * *", { minute: [0], hour: [2], domStar: true, dowStar: true }],
    ["0 3 * * 0", { minute: [0], hour: [3], dow: [0], domStar: true, dowStar: false }],
    ["0 3 * * 7", { dow: [0], dowStar: false }],
    ["0 2 * * 1-5", { dow: [1, 2, 3, 4, 5] }],
    ["5,35 9-17/2 * * *", { minute: [5, 35], hour: [9, 11, 13, 15, 17] }],
    ["0 0 1,15 * *", { dom: [1, 15], domStar: false, dowStar: true }],
    ["0 0 * 1-12/3 *", { month: [1, 4, 7, 10] }],
    ["0 0 * * 5-7", { dow: [0, 5, 6] }],
    ["0 0 13 * 5", { dom: [13], dow: [5], domStar: false, dowStar: false }],
    ["  07\t4  *  * * ", { minute: [7], hour: [4] }],
    ["0,30 * * * *", { minute: [0, 30] }],
    ["0,58 2 * * *", { minute: [0, 58], hour: [2] }],
  ];
  for (const [expr, want] of table) {
    it(`parses ${JSON.stringify(expr)}`, () => {
      const spec = parseCron(expr);
      for (const [k, v] of Object.entries(want)) {
        const got = spec[k as keyof CronSpec];
        if (typeof v === "boolean") expect(got, k).toBe(v);
        else expect(sorted(got as Set<number>), k).toEqual(v);
      }
    });
  }

  const rejects: [expr: string, field: string][] = [
    ["60 * * * *", "minute"],
    ["* * * *", "5 fields"],
    ["0 0 * * * *", "5 fields"],
    ["", "5 fields"],
    ["@daily", "5 fields"],
    ["0 2 * * MON", "day-of-week"],
    ["0 2 * JAN *", "month"],
    ["*/0 * * * *", "minute"],
    ["*/60 * * * *", "minute"],
    ["0 */24 * * *", "hour"],
    ["0 24 * * *", "hour"],
    ["0 0 0 * *", "day-of-month"],
    ["0 0 32 * *", "day-of-month"],
    ["0 0 * 0 *", "month"],
    ["0 0 * 13 *", "month"],
    ["0 0 * * 8", "day-of-week"],
    ["30-10 * * * *", "minute"],
    ["1/5 * * * *", "minute"],
    ["0 0 ? * *", "day-of-month"],
    ["-1 * * * *", "minute"],
    ["005 * * * *", "minute"],
    ["0,,5 * * * *", "minute"],
    ["0 2 L * *", "day-of-month"],
    // Finer than the 5-minute tick.
    ["* * * * *", "minute"],
    ["*/2 * * * *", "minute"],
    ["0,3 * * * *", "minute"],
    ["0,58 * * * *", "minute"],
    ["0,58 1,2 * * *", "minute"],
    ["0,58 0,23 * * *", "minute"],
    // Days no selected month has: the job could never run.
    ["0 0 30 2 *", "day-of-month"],
    ["0 0 31 2 *", "day-of-month"],
    ["0 0 31 4,6,9,11 *", "day-of-month"],
    ["0 0 30,31 2 *", "day-of-month"],
  ];
  for (const [expr, field] of rejects) {
    it(`rejects ${JSON.stringify(expr)} naming ${field}`, () => {
      const err = rejection(() => parseCron(expr));
      expect(err.status).toBe(400);
      expect(err.code).toBe("invalid_cron");
      expect(err.message).toContain(field);
    });
  }

  it("accepts days that some selected month has (Feb 29, or the day-of-week OR rule)", () => {
    expect(sorted(parseCron("0 0 29 2 *").dom)).toEqual([29]);
    expect(sorted(parseCron("0 0 31 4,5 *").dom)).toEqual([31]); // May has a 31st
    // Both day fields restricted: any Monday in February matches, so it can fire.
    expect(sorted(parseCron("0 0 30 2 1").dow)).toEqual([1]);
  });

  it("rejects an over-long expression", () => {
    expect(rejection(() => parseCron(`0 ${"1,".repeat(60)}2 * * *`)).code).toBe("invalid_cron");
  });
});

describe("localParts and minuteKey", () => {
  it("reads the wall clock in the zone", () => {
    expect(localParts(new Date("2026-11-05T19:00:00Z"), "Asia/Jakarta")).toEqual({
      year: 2026,
      month: 11,
      day: 6,
      hour: 2,
      minute: 0,
      dow: 5,
    });
    expect(localParts(new Date("2026-11-05T20:15:00Z"), "Asia/Kathmandu")).toMatchObject({ day: 6, hour: 2, minute: 0 });
    expect(localParts(new Date("2026-11-05T20:30:00Z"), "Asia/Kolkata")).toMatchObject({ day: 6, hour: 2, minute: 0 });
    // Midnight is hour 0, never 24.
    expect(localParts(new Date("2026-11-05T17:00:00Z"), "Asia/Jakarta")).toMatchObject({ day: 6, hour: 0, minute: 0 });
    expect(minuteKey(new Date("2026-11-05T19:00:59Z"), "Asia/Jakarta")).toBe("2026-11-06T02:00");
    expect(minuteKey(new Date("2026-12-31T14:59:00Z"), "Asia/Tokyo")).toBe("2026-12-31T23:59");
    expect(minuteKey(new Date("2026-12-31T15:00:00Z"), "Asia/Tokyo")).toBe("2027-01-01T00:00");
  });

  it("canonicalises a zone to the name Intl resolves, with a bounded cache", () => {
    expect(canonicalTimeZone("asia/jakarta")).toBe("Asia/Jakarta");
    expect(canonicalTimeZone("ASIA/JAKARTA")).toBe("Asia/Jakarta");
    expect(canonicalTimeZone("Asia/Jakarta")).toBe("Asia/Jakarta");
    expect(canonicalTimeZone("america/new_york")).toBe("America/New_York");
    expect(minuteKey(new Date("2026-11-05T19:00:00Z"), "asia/jakarta")).toBe("2026-11-06T02:00");
    // Case permutations of one zone (or any other flood of names) cannot grow the cache.
    // (Intl may resolve a zone to its legacy alias, e.g. America/Buenos_Aires; that is canonical here.)
    const name = "america/argentina/buenos_aires";
    const canonical = canonicalTimeZone("America/Argentina/Buenos_Aires");
    expect(canonical.toLowerCase()).toMatch(/^america\/(argentina\/)?buenos_aires$/);
    for (let i = 0; i < 2 * TZ_CACHE_LIMIT; i++) {
      const spelled = [...name].map((ch, j) => ((i >> j % 12) & 1 ? ch.toUpperCase() : ch)).join("");
      expect(canonicalTimeZone(spelled)).toBe(canonical);
    }
    expect(tzCacheSize()).toBeLessThanOrEqual(TZ_CACHE_LIMIT);
  });

  it("rejects an unknown or non-IANA zone with 400 invalid_timezone", () => {
    for (const tz of ["Mars/Base", "", "+05:30", "UTC+5", "../etc", "a".repeat(80)]) {
      const err = rejection(() => localParts(new Date(), tz));
      expect(err.status, tz).toBe(400);
      expect(err.code, tz).toBe("invalid_timezone");
    }
  });
});

describe("cronMatches", () => {
  it("evaluates in the job's zone", () => {
    const spec = parseCron("0 2 * * *");
    expect(cronMatches(spec, new Date("2026-11-05T19:00:00Z"), "Asia/Jakarta")).toBe(true);
    expect(cronMatches(spec, new Date("2026-11-05T19:00:45Z"), "Asia/Jakarta")).toBe(true);
    expect(cronMatches(spec, new Date("2026-11-05T19:01:00Z"), "Asia/Jakarta")).toBe(false);
    expect(cronMatches(spec, new Date("2026-11-05T02:00:00Z"), "Asia/Jakarta")).toBe(false);
  });

  it("handles 30- and 45-minute offsets", () => {
    const spec = parseCron("0 2 * * *");
    expect(cronMatches(spec, new Date("2026-11-05T20:30:00Z"), "Asia/Kolkata")).toBe(true);
    expect(cronMatches(spec, new Date("2026-11-05T20:00:00Z"), "Asia/Kolkata")).toBe(false);
    expect(cronMatches(spec, new Date("2026-11-05T20:15:00Z"), "Asia/Kathmandu")).toBe(true);
    expect(cronMatches(spec, new Date("2026-11-05T20:30:00Z"), "Asia/Kathmandu")).toBe(false);
  });

  it("matches either day field when both are restricted, both when one is *", () => {
    const either = parseCron("0 0 13 * 5"); // any 13th, or any Friday
    const at = (d: string) => new Date(`${d}T00:00:00Z`);
    expect(cronMatches(either, at("2026-11-13"), "UTC")).toBe(true); // Friday the 13th
    expect(cronMatches(either, at("2026-11-06"), "UTC")).toBe(true); // a Friday
    expect(cronMatches(either, at("2026-12-13"), "UTC")).toBe(true); // a Sunday the 13th
    expect(cronMatches(either, at("2026-11-07"), "UTC")).toBe(false);
    const monday = parseCron("0 0 * * 1");
    expect(cronMatches(monday, at("2026-11-09"), "UTC")).toBe(true);
    expect(cronMatches(monday, at("2026-11-10"), "UTC")).toBe(false);
  });

  it("spring forward: 02:30 does not exist in New York on 2026-03-08, so that day has no match", () => {
    const spec = parseCron("30 2 * * *");
    const tz = "America/New_York";
    // The local day 2026-03-08 runs from 05:00Z (EST) to 04:00Z the next day (EDT).
    let matches = 0;
    for (let t = Date.parse("2026-03-08T05:00:00Z"); t < Date.parse("2026-03-09T04:00:00Z"); t += 60_000) {
      if (cronMatches(spec, new Date(t), tz)) matches++;
    }
    expect(matches).toBe(0);
    expect(cronMatches(spec, new Date("2026-03-07T07:30:00Z"), tz)).toBe(true); // EST the day before
    expect(cronMatches(spec, new Date("2026-03-09T06:30:00Z"), tz)).toBe(true); // EDT the day after
  });

  it("fall back: 01:30 happens twice in New York on 2026-11-01, with one minute key", () => {
    const spec = parseCron("30 1 * * *");
    const tz = "America/New_York";
    const first = new Date("2026-11-01T05:30:00Z"); // 01:30 EDT
    const second = new Date("2026-11-01T06:30:00Z"); // 01:30 EST
    expect(cronMatches(spec, first, tz)).toBe(true);
    expect(cronMatches(spec, second, tz)).toBe(true);
    expect(minuteKey(first, tz)).toBe("2026-11-01T01:30");
    expect(minuteKey(second, tz)).toBe(minuteKey(first, tz));
  });

  it("rolls over Dec 31 → Jan 1 and Feb 28 → Feb 29 → Mar 1", () => {
    expect(cronMatches(parseCron("59 23 31 12 *"), new Date("2026-12-31T14:59:00Z"), "Asia/Tokyo")).toBe(true);
    expect(cronMatches(parseCron("0 0 1 1 *"), new Date("2026-12-31T15:00:00Z"), "Asia/Tokyo")).toBe(true);
    expect(cronMatches(parseCron("0 0 29 2 *"), new Date("2028-02-29T00:00:00Z"), "UTC")).toBe(true);
    expect(cronMatches(parseCron("0 0 1 3 *"), new Date("2028-03-01T00:00:00Z"), "UTC")).toBe(true);
    expect(cronMatches(parseCron("0 0 29 2 *"), new Date("2027-03-01T00:00:00Z"), "UTC")).toBe(false);
  });
});

describe("nextRuns", () => {
  it("lists the next Sundays at 03:00 in Jakarta (UTC+7)", () => {
    // 2026-11-05 is a Thursday, so the next Sundays are 8, 15 and 22 November.
    const got = nextRuns(parseCron("0 3 * * 0"), "Asia/Jakarta", new Date("2026-11-05T00:00:00Z"), 3);
    expect(iso(got)).toEqual(["2026-11-07T20:00:00.000Z", "2026-11-14T20:00:00.000Z", "2026-11-21T20:00:00.000Z"]);
    expect(got.map((d) => localParts(d, "Asia/Jakarta"))).toEqual(
      [8, 15, 22].map((day) => ({ year: 2026, month: 11, day, hour: 3, minute: 0, dow: 0 })),
    );
  });

  it("is strictly after `from`", () => {
    const from = new Date("2026-11-05T19:00:00Z"); // exactly 02:00 Jakarta
    expect(iso(nextRuns(parseCron("0 2 * * *"), "Asia/Jakarta", from, 1))).toEqual(["2026-11-06T19:00:00.000Z"]);
    expect(iso(nextRuns(parseCron("*/15 * * * *"), "UTC", new Date("2026-11-05T19:07:30Z"), 3))).toEqual([
      "2026-11-05T19:15:00.000Z",
      "2026-11-05T19:30:00.000Z",
      "2026-11-05T19:45:00.000Z",
    ]);
  });

  it("skips the spring-forward day for a time inside the gap", () => {
    const got = nextRuns(parseCron("30 2 * * *"), "America/New_York", new Date("2026-03-07T12:00:00Z"), 2);
    expect(iso(got)).toEqual(["2026-03-09T06:30:00.000Z", "2026-03-10T06:30:00.000Z"]);
  });

  it("lists a repeated fall-back time once, at its first instant", () => {
    const got = nextRuns(parseCron("30 1 * * *"), "America/New_York", new Date("2026-10-31T12:00:00Z"), 3);
    expect(iso(got)).toEqual(["2026-11-01T05:30:00.000Z", "2026-11-02T06:30:00.000Z", "2026-11-03T06:30:00.000Z"]);
    // Every 30 minutes across the overlap: the repeated hour is not listed a second time.
    const half = nextRuns(parseCron("0,30 * * * *"), "America/New_York", new Date("2026-11-01T04:45:00Z"), 4);
    expect(iso(half)).toEqual([
      "2026-11-01T05:00:00.000Z", // 01:00 EDT
      "2026-11-01T05:30:00.000Z", // 01:30 EDT
      "2026-11-01T07:00:00.000Z", // 02:00 EST
      "2026-11-01T07:30:00.000Z",
    ]);
  });

  it("handles 30- and 45-minute offsets", () => {
    expect(iso(nextRuns(parseCron("0 2 * * *"), "Asia/Kolkata", new Date("2026-11-05T00:00:00Z"), 1))).toEqual([
      "2026-11-05T20:30:00.000Z",
    ]);
    expect(iso(nextRuns(parseCron("0 2 * * *"), "Asia/Kathmandu", new Date("2026-11-05T00:00:00Z"), 1))).toEqual([
      "2026-11-05T20:15:00.000Z",
    ]);
  });

  it("crosses Dec 31 → Jan 1", () => {
    const got = nextRuns(parseCron("0 0 1 1 *"), "Asia/Tokyo", new Date("2026-12-31T00:00:00Z"), 2);
    expect(iso(got)).toEqual(["2026-12-31T15:00:00.000Z", "2027-12-31T15:00:00.000Z"]);
    const nye = nextRuns(parseCron("30 23,0 * * *"), "UTC", new Date("2026-12-31T23:00:00Z"), 2);
    expect(iso(nye)).toEqual(["2026-12-31T23:30:00.000Z", "2027-01-01T00:30:00.000Z"]);
  });

  it("finds the next Feb 29 up to 4 years + 1 day ahead", () => {
    const leap = parseCron("0 12 29 2 *");
    expect(iso(nextRuns(leap, "UTC", new Date("2027-03-01T00:00:00Z"), 1))).toEqual(["2028-02-29T12:00:00.000Z"]);
    expect(iso(nextRuns(leap, "UTC", new Date("2026-03-01T00:00:00Z"), 1))).toEqual(["2028-02-29T12:00:00.000Z"]);
    // Right after one leap day, the next is 4 years away.
    // … and the search stays bounded: 2036 is beyond the horizon.
    expect(iso(nextRuns(leap, "UTC", new Date("2028-02-29T12:00:01Z"), 2))).toEqual(["2032-02-29T12:00:00.000Z"]);
    expect(iso(nextRuns(leap, "Asia/Jakarta", new Date("2028-02-29T05:00:01Z"), 1))).toEqual(["2032-02-29T05:00:00.000Z"]);
    expect(NEXT_RUNS_HORIZON_DAYS).toBe(4 * 365 + 1 + 1);
    expect(iso(nextRuns(parseCron("0 0 1 3 *"), "UTC", new Date("2028-02-28T12:00:00Z"), 1))).toEqual([
      "2028-03-01T00:00:00.000Z",
    ]);
  });

  it("agrees with a minute-by-minute scan of cronMatches", () => {
    const cases: [string, string, string][] = [
      ["*/20 1-3 * * *", "America/New_York", "2026-03-07T00:00:00Z"],
      // Lord Howe moves by 30 minutes: 02:00–02:29 is skipped on 2026-10-04, 01:30–01:59
      // repeats on 2027-04-04.
      ["0,30 2 * * *", "Australia/Lord_Howe", "2026-10-02T00:00:00Z"],
      ["40 1 * * *", "Australia/Lord_Howe", "2027-04-02T00:00:00Z"],
      ["0 12 1,15 * 6", "Asia/Kathmandu", "2026-11-01T00:00:00Z"],
    ];
    for (const [expr, tz, start] of cases) {
      const spec = parseCron(expr);
      const from = new Date(start);
      const want: string[] = [];
      let lastKey = "";
      for (let t = from.getTime() + 60_000; want.length < 5; t += 60_000) {
        const at = new Date(t);
        if (!cronMatches(spec, at, tz)) continue;
        // A repeated wall time counts once: its minute key must move forward.
        const key = minuteKey(at, tz);
        if (key > lastKey) {
          want.push(at.toISOString());
          lastKey = key;
        }
      }
      expect(iso(nextRuns(spec, tz, from, 5)), `${expr} ${tz}`).toEqual(want);
    }
  });
});

describe("minuteBefore", () => {
  it("steps back one wall-clock minute across hour, day, month, year and leap-day boundaries", () => {
    expect(minuteBefore("2026-11-06T02:00")).toBe("2026-11-06T01:59");
    expect(minuteBefore("2026-11-06T00:00")).toBe("2026-11-05T23:59");
    expect(minuteBefore("2027-01-01T00:00")).toBe("2026-12-31T23:59");
    expect(minuteBefore("2028-03-01T00:00")).toBe("2028-02-29T23:59");
    expect(() => minuteBefore("garbage")).toThrow(RangeError);
  });
});

describe("latestMatchKey", () => {
  it("agrees with a minute-by-minute scan over 60-minute windows, across transitions", () => {
    const cases: [string, string, string, string][] = [
      ["*/5 * * * *", "America/New_York", "2026-11-01T04:00:00Z", "2026-11-01T08:00:00Z"],
      ["0,30 1-3 * * *", "America/New_York", "2026-03-08T05:00:00Z", "2026-03-08T09:00:00Z"],
      ["15,45 1,2 * * *", "Australia/Lord_Howe", "2027-04-03T13:00:00Z", "2027-04-03T17:00:00Z"],
      ["0 2 * * *", "Asia/Kathmandu", "2026-11-05T19:00:00Z", "2026-11-05T22:00:00Z"],
    ];
    for (const [expr, tz, from, to] of cases) {
      const spec = parseCron(expr);
      for (let now = Date.parse(from); now <= Date.parse(to); now += 7 * 60_000 + 13_000) {
        let want: string | null = null;
        const end = Math.floor(now / 60_000) * 60_000;
        for (let t = end - 59 * 60_000; t <= end; t += 60_000) {
          if (!cronMatches(spec, new Date(t), tz)) continue;
          const k = minuteKey(new Date(t), tz);
          if (want === null || k > want) want = k;
        }
        expect(latestMatchKey(spec, tz, new Date(now), 60), `${expr} ${tz} ${new Date(now).toISOString()}`).toBe(want);
      }
    }
  });
});

describe("describeCron", () => {
  const table: [string, string | null][] = [
    ["*/15 * * * *", "Every 15 minutes"],
    ["*/5 * * * *", "Every 5 minutes"],
    ["0 * * * *", "Every hour at :00"],
    ["30 * * * *", "Every hour at :30"],
    ["0 2 * * *", "Every day at 02:00"],
    ["5 14 * * *", "Every day at 14:05"],
    ["0 2 * * 1-5", "Every weekday (Mon-Fri) at 02:00"],
    ["0 3 * * 0", "Every Sunday at 03:00"],
    ["0 3 * * 7", "Every Sunday at 03:00"],
    ["30 22 * * 3", "Every Wednesday at 22:30"],
    // Anything else is a custom expression.
    ["5,35 9-17/2 * * *", null],
    ["0 0 1 * *", null],
    ["*/7 * * * *", null],
    ["0 2 * * MON", null],
    ["garbage", null],
  ];
  for (const [expr, want] of table) {
    it(`${JSON.stringify(expr)} → ${JSON.stringify(want)}`, () => {
      expect(describeCron(expr)).toBe(want);
    });
  }
});
