import { describe, expect, it } from "vitest";
import {
  cronToPreset,
  firesEveryHour,
  formatOccurrence,
  formatWhen,
  nextRunLines,
  observesDst,
  previewForKey,
  sameClock,
  presetToCron,
  resolveZone,
  sameZone,
  scheduleSummary,
  switchPreset,
  validatePreset,
  zoneOffsetLabel,
  type SchedulePreset,
} from "../../web/src/schedule.js";

describe("presetToCron / cronToPreset", () => {
  const cases: [SchedulePreset, string | null][] = [
    [{ kind: "manual" }, null],
    [{ kind: "hourly", minute: 15 }, "15 * * * *"],
    [{ kind: "daily", time: "02:00" }, "0 2 * * *"],
    [{ kind: "daily", time: "23:45" }, "45 23 * * *"],
    [{ kind: "weekly", days: [0], time: "03:00" }, "0 3 * * 0"],
    [{ kind: "weekly", days: [1, 3, 5], time: "06:30" }, "30 6 * * 1,3,5"],
    [{ kind: "custom", cron: "*/15 9-17 * * 1-5" }, "*/15 9-17 * * 1-5"],
  ];

  it("maps each preset to its cron (in the job's zone) and back", () => {
    for (const [preset, cron] of cases) {
      expect(presetToCron(preset), JSON.stringify(preset)).toBe(cron);
      expect(cronToPreset(cron), String(cron)).toEqual(preset);
    }
  });

  it("sorts weekly days and recognises ranges, 7 for Sunday and extra spaces", () => {
    expect(presetToCron({ kind: "weekly", days: [5, 1, 3, 1], time: "06:30" })).toBe("30 6 * * 1,3,5");
    expect(cronToPreset("0 2 * * 1-5")).toEqual({ kind: "weekly", days: [1, 2, 3, 4, 5], time: "02:00" });
    expect(cronToPreset("0 3 * * 7")).toEqual({ kind: "weekly", days: [0], time: "03:00" });
    expect(cronToPreset("  5   4 * * *  ")).toEqual({ kind: "daily", time: "04:05" });
    expect(cronToPreset("0 3 * * 0-6")).toEqual({ kind: "daily", time: "03:00" });
  });

  it("anything else opens as a custom expression, unchanged", () => {
    for (const cron of ["*/15 * * * *", "0 2 1 * *", "0 2 * 6 *", "0 */2 * * *", "0,30 2 * * *", "0 2 * * 1-5/2"]) {
      expect(cronToPreset(cron), cron).toEqual({ kind: "custom", cron });
    }
  });
});

describe("validatePreset", () => {
  it("accepts well-formed presets", () => {
    expect(validatePreset({ kind: "manual" })).toEqual({});
    expect(validatePreset({ kind: "hourly", minute: 0 })).toEqual({});
    expect(validatePreset({ kind: "weekly", days: [2], time: "00:00" })).toEqual({});
  });

  it("names the input that is wrong", () => {
    expect(validatePreset({ kind: "hourly", minute: 60 })).toEqual({ minute: "Enter a minute from 0 to 59" });
    expect(validatePreset({ kind: "hourly", minute: Number.NaN })).toEqual({ minute: "Enter a minute from 0 to 59" });
    expect(validatePreset({ kind: "daily", time: "" })).toEqual({ time: "Enter a time such as 02:00" });
    expect(validatePreset({ kind: "daily", time: "24:00" })).toEqual({ time: "Enter a time such as 02:00" });
    expect(validatePreset({ kind: "weekly", days: [], time: "03:00" })).toEqual({ days: "Pick at least one day" });
    expect(validatePreset({ kind: "custom", cron: "  " })).toEqual({ cron: "Enter a cron expression with 5 fields" });
    expect(validatePreset({ kind: "custom", cron: "0 2 * *" })).toEqual({ cron: "Enter a cron expression with 5 fields" });
  });
});

describe("scheduleSummary", () => {
  it("reads like the mockup", () => {
    expect(scheduleSummary({ kind: "manual" }, "Asia/Jakarta")).toBe("Manual — runs only when you click Run now");
    expect(scheduleSummary({ kind: "hourly", minute: 15 }, "Asia/Jakarta")).toBe("Every hour at minute 15");
    expect(scheduleSummary({ kind: "daily", time: "02:00" }, "Asia/Jakarta")).toBe("Every day at 02:00 (Asia/Jakarta)");
    expect(scheduleSummary({ kind: "weekly", days: [0], time: "03:00" }, "Asia/Jakarta")).toBe("Every Sunday at 03:00 (Asia/Jakarta)");
    expect(scheduleSummary({ kind: "weekly", days: [1, 2, 3, 4, 5], time: "02:00" }, "UTC")).toBe("Every weekday (Mon–Fri) at 02:00 (UTC)");
    expect(scheduleSummary({ kind: "weekly", days: [1, 3, 5], time: "02:00" }, "UTC")).toBe("Every Mon, Wed and Fri at 02:00 (UTC)");
    expect(scheduleSummary({ kind: "weekly", days: [6, 0], time: "09:00" }, "UTC")).toBe("Every Sat and Sun at 09:00 (UTC)");
    expect(scheduleSummary({ kind: "custom", cron: "*/15 * * * *" }, "UTC")).toBe("Custom: */15 * * * * (UTC)");
  });

  it("uses the server's summary for a custom expression when it has one", () => {
    expect(scheduleSummary({ kind: "custom", cron: "*/15 * * * *" }, "UTC", "Every 15 minutes")).toBe("Every 15 minutes (UTC)");
  });
});

describe("zones", () => {
  it("resolves zones through Intl, null when unknown", () => {
    expect(resolveZone("asia/jakarta")).toBe("Asia/Jakarta");
    expect(resolveZone("Not/AZone")).toBeNull();
    expect(resolveZone("")).toBeNull();
  });

  it("treats a legacy alias and its current name as the same zone", () => {
    expect(sameZone("Asia/Kolkata", "Asia/Calcutta")).toBe(true);
    expect(sameZone("Europe/Kyiv", "Europe/Kiev")).toBe(true);
    expect(sameZone("asia/jakarta", "Asia/Jakarta")).toBe(true);
    expect(sameZone("Etc/UTC", "UTC")).toBe(true);
    expect(sameZone("Asia/Jakarta", "Asia/Bangkok")).toBe(false);
    expect(sameZone("Not/AZone", "Asia/Jakarta")).toBe(false);
    expect(sameZone("Not/AZone", "Not/AZone")).toBe(true);
  });

  it("labels a zone's UTC offset at an instant", () => {
    expect(zoneOffsetLabel("Asia/Jakarta", new Date(Date.UTC(2026, 10, 6)))).toBe("UTC+7");
    expect(zoneOffsetLabel("Asia/Kolkata", new Date(Date.UTC(2026, 10, 6)))).toBe("UTC+5:30");
    expect(zoneOffsetLabel("UTC", new Date(Date.UTC(2026, 10, 6)))).toBe("UTC");
    expect(zoneOffsetLabel("Not/AZone", new Date())).toBeNull();
  });

  it("formats an occurrence on a zone's wall clock", () => {
    const iso = "2026-11-05T19:00:00.000Z"; // a Thursday
    expect(formatOccurrence(iso, "Asia/Jakarta")).toBe("Fri 6 Nov 02:00");
    expect(formatOccurrence(iso, "UTC")).toBe("Thu 5 Nov 19:00");
    expect(formatOccurrence(iso, "America/New_York")).toBe("Thu 5 Nov 14:00");
  });
});

describe("firesEveryHour", () => {
  it("is true when the hour field is a wildcard", () => {
    expect(firesEveryHour("15 * * * *")).toBe(true);
    expect(firesEveryHour("*/5 * * * *")).toBe(true);
    expect(firesEveryHour("0 2 * * *")).toBe(false);
    expect(firesEveryHour("0 */2 * * *")).toBe(false);
    expect(firesEveryHour(null)).toBe(false);
    expect(firesEveryHour("bad")).toBe(false);
  });
});

describe("formatWhen", () => {
  it("says today or yesterday on the zone's calendar, else the date", () => {
    const now = Date.parse("2026-11-09T12:00:00Z"); // a Monday
    expect(formatWhen(Date.parse("2026-11-09T06:30:00Z"), now, "UTC")).toBe("today 06:30");
    expect(formatWhen(Date.parse("2026-11-08T23:10:00Z"), now, "UTC")).toBe("yesterday 23:10");
    expect(formatWhen(Date.parse("2026-11-08T23:10:00Z"), now, "Asia/Jakarta")).toBe("today 06:10");
    expect(formatWhen(Date.parse("2026-11-10T01:00:00Z"), now, "UTC")).toBe("tomorrow 01:00");
    expect(formatWhen(Date.parse("2026-11-01T08:00:00Z"), now, "UTC")).toBe("Sun 1 Nov 08:00");
  });

  it("counts calendar days, not 24-hour spans, across a daylight-saving change", () => {
    // New York leaves DST on Sun 1 Nov 2026 at 02:00: that day has 25 hours. At 00:30 EDT,
    // 24 hours later is still 1 Nov (23:30 EST), yet 08:00 on 2 Nov is tomorrow.
    const lateNight = Date.parse("2026-11-01T04:30:00Z"); // 00:30 EDT, Sun 1 Nov
    expect(formatWhen(Date.parse("2026-11-02T13:00:00Z"), lateNight, "America/New_York")).toBe("tomorrow 08:00");
    expect(formatWhen(Date.parse("2026-11-01T22:00:00Z"), lateNight, "America/New_York")).toBe("today 17:00");
    // DST starts on Sun 8 Mar 2026 (a 23-hour day). At 00:30 EDT on 9 Mar, 24 hours earlier is
    // already 7 Mar (23:30 EST), yet noon on 8 Mar is yesterday.
    const afterSpring = Date.parse("2026-03-09T04:30:00Z"); // 00:30 EDT, Mon 9 Mar
    expect(formatWhen(Date.parse("2026-03-08T16:00:00Z"), afterSpring, "America/New_York")).toBe("yesterday 12:00");
    expect(formatWhen(Date.parse("2026-03-07T17:00:00Z"), afterSpring, "America/New_York")).toBe("Sat 7 Mar 12:00");
  });
});

describe("switchPreset", () => {
  it("starts each preset from the mockup's defaults", () => {
    expect(switchPreset({ kind: "manual" }, "hourly")).toEqual({ kind: "hourly", minute: 0 });
    expect(switchPreset({ kind: "manual" }, "daily")).toEqual({ kind: "daily", time: "02:00" });
    expect(switchPreset({ kind: "manual" }, "weekly")).toEqual({ kind: "weekly", days: [0], time: "03:00" });
    expect(switchPreset({ kind: "manual" }, "custom")).toEqual({ kind: "custom", cron: "0 2 * * 1-5" });
    expect(switchPreset({ kind: "daily", time: "02:00" }, "manual")).toEqual({ kind: "manual" });
  });

  it("carries the time across, and the current expression into Custom", () => {
    expect(switchPreset({ kind: "daily", time: "04:30" }, "weekly")).toEqual({ kind: "weekly", days: [0], time: "04:30" });
    expect(switchPreset({ kind: "weekly", days: [1, 2], time: "05:15" }, "daily")).toEqual({ kind: "daily", time: "05:15" });
    expect(switchPreset({ kind: "daily", time: "04:30" }, "hourly")).toEqual({ kind: "hourly", minute: 30 });
    expect(switchPreset({ kind: "weekly", days: [1, 2], time: "05:15" }, "custom")).toEqual({ kind: "custom", cron: "15 5 * * 1,2" });
    expect(switchPreset({ kind: "daily", time: "04:30" }, "daily")).toEqual({ kind: "daily", time: "04:30" });
  });
});

describe("invalid zones never throw (a half-typed zone, or one this browser does not know)", () => {
  const iso = "2026-11-05T19:00:00.000Z";

  it("formatOccurrence falls back to UTC, labelled", () => {
    expect(() => formatOccurrence(iso, "Asia/Jakart")).not.toThrow();
    expect(formatOccurrence(iso, "Asia/Jakart")).toBe("Thu 5 Nov 19:00 UTC");
    expect(formatOccurrence(iso, "")).toBe("Thu 5 Nov 19:00 UTC");
    expect(formatOccurrence(iso, "Not/AZone")).toBe("Thu 5 Nov 19:00 UTC");
  });

  it("formatWhen falls back to UTC, labelled", () => {
    const now = Date.parse("2026-11-09T12:00:00Z");
    expect(formatWhen(Date.parse("2026-11-09T06:30:00Z"), now, "")).toBe("today 06:30 UTC");
    expect(formatWhen(Date.parse("2026-11-01T08:00:00Z"), now, "Asia/Jakart")).toBe("Sun 1 Nov 08:00 UTC");
  });

  it("an invalid date shows a dash instead of throwing", () => {
    const now = Date.parse("2026-11-09T12:00:00Z");
    expect(formatOccurrence("not a date", "Asia/Jakarta")).toBe("—");
    expect(formatOccurrence(Number.NaN, "UTC")).toBe("—");
    expect(formatOccurrence("", "Asia/Jakart")).toBe("—");
    expect(formatWhen(Number.NaN, now, "UTC")).toBe("—");
    expect(formatWhen(now, Number.NaN, "Asia/Jakarta")).toBe("—");
    expect(formatWhen(1e20, now, "UTC")).toBe("—");
    expect(formatWhen(now, -1e20, "Asia/Jakarta")).toBe("—");
    expect(zoneOffsetLabel("Asia/Jakarta", new Date(Number.NaN))).toBeNull();
    expect(nextRunLines(["garbage"], "Asia/Jakarta", "UTC")).toEqual([{ job: "—", viewer: "—" }]);
  });

  it("zone caches stay correct past their bound (more zones than the cache keeps)", () => {
    const zones = knownZonesOrFallback();
    for (const z of zones) zoneOffsetLabel(z, new Date(Date.UTC(2026, 10, 6)));
    expect(zoneOffsetLabel("Asia/Jakarta", new Date(Date.UTC(2026, 10, 6)))).toBe("UTC+7");
    expect(zoneOffsetLabel("Not/AZone", new Date())).toBeNull();
    expect(formatOccurrence(iso, "Asia/Jakarta")).toBe("Fri 6 Nov 02:00");
  });

  it("nextRunLines formats each run in the job's zone and, when it differs, the viewer's", () => {
    expect(nextRunLines([iso], "Asia/Jakarta", "Asia/Jakarta")).toEqual([{ job: "Fri 6 Nov 02:00", viewer: null }]);
    expect(nextRunLines([iso], "Asia/Kolkata", "Asia/Jakarta")).toEqual([{ job: "Fri 6 Nov 00:30", viewer: "Fri 6 Nov 02:00" }]);
    // The partial input from the review's crash: no throw, a UTC fallback.
    expect(nextRunLines([iso], "Asia/Jakart", "Asia/Jakarta")).toEqual([{ job: "Thu 5 Nov 19:00 UTC", viewer: "Fri 6 Nov 02:00" }]);
    expect(nextRunLines([iso], "Asia/Jakarta", "")).toEqual([{ job: "Fri 6 Nov 02:00", viewer: "Thu 5 Nov 19:00 UTC" }]);
  });
});

describe("previewForKey", () => {
  it("shows a preview only for the inputs it was computed for", () => {
    const ok = { key: "0 2 * * *\nAsia/Jakarta", state: "ok" as const, nextRuns: ["x"] };
    expect(previewForKey(ok, "0 2 * * *\nAsia/Jakarta")).toBe(ok);
    // One character deleted from the zone: the old result is stale, never shown with the new zone.
    expect(previewForKey(ok, "0 2 * * *\nAsia/Jakart")).toBeNull();
    expect(previewForKey(ok, "")).toBeNull();
    expect(previewForKey(null, "0 2 * * *\nAsia/Jakarta")).toBeNull();
  });
});

describe("sameClock (display only)", () => {
  it("is true for the same zone under any spelling, and for zones that keep the same offsets", () => {
    expect(sameClock("Asia/Kolkata", "Asia/Calcutta")).toBe(true);
    expect(sameClock("Asia/Jakarta", "Asia/Jakarta")).toBe(true);
    expect(sameClock("Asia/Jakarta", "Asia/Bangkok")).toBe(true);
  });

  it("is false when the offsets differ at any sampled instant, or a zone is unknown", () => {
    expect(sameClock("Europe/Berlin", "Africa/Lagos")).toBe(false);
    expect(sameClock("America/New_York", "America/Toronto")).toBe(true);
    expect(sameClock("Asia/Jakarta", "Asia/Tokyo")).toBe(false);
    expect(sameClock("Asia/Jakart", "Asia/Jakarta")).toBe(false);
    expect(sameClock("", "")).toBe(false);
  });
});

describe("observesDst", () => {
  it("is true for zones whose offset changes during the year", () => {
    expect(observesDst("Europe/Berlin")).toBe(true);
    expect(observesDst("America/New_York")).toBe(true);
    expect(observesDst("Australia/Sydney")).toBe(true);
    expect(observesDst("Asia/Jakarta")).toBe(false);
    expect(observesDst("UTC")).toBe(false);
    expect(observesDst("Asia/Jakart")).toBe(false);
  });
});

/** Every zone this runtime knows (at least 70, so the per-zone caches overflow their bound). */
function knownZonesOrFallback(): string[] {
  const all = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
  return all.length >= 70 ? all : [...all, ...Array.from({ length: 70 }, (_, i) => `Etc/GMT${i % 2 ? "+" : "-"}${(i % 12) + 1}`)];
}
