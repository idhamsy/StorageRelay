// shared/expiry-text.ts: the time left before a remote's access expires, as the Remotes row (and,
// from Task 6, the reminder emails) word it.
import { describe, expect, it } from "vitest";
import { PROVIDER_LABEL, WARN_WITHIN_MS, accessLine, expiryNote, timeLeft } from "../../shared/expiry-text.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe("timeLeft", () => {
  it("days and hours, floored; '1 day' when the hours are 0", () => {
    expect(timeLeft(2 * DAY + 3 * HOUR + 59 * MIN)).toBe("2 days 3 h");
    expect(timeLeft(DAY)).toBe("1 day");
    expect(timeLeft(DAY + 4 * HOUR)).toBe("1 day 4 h");
    expect(timeLeft(2 * DAY)).toBe("2 days");
    expect(timeLeft(6 * DAY + 23 * HOUR + 59 * MIN)).toBe("6 days 23 h");
  });

  it("hours under a day, minutes under an hour, then 'less than a minute'", () => {
    expect(timeLeft(5 * HOUR + 10)).toBe("5 h");
    expect(timeLeft(DAY - 1)).toBe("23 h");
    expect(timeLeft(HOUR)).toBe("1 h");
    expect(timeLeft(40 * MIN)).toBe("40 min");
    expect(timeLeft(MIN)).toBe("1 min");
    expect(timeLeft(5_000)).toBe("less than a minute");
    expect(timeLeft(0)).toBe("less than a minute");
  });
});

describe("accessLine", () => {
  const now = 1_900_000_000_000;

  it("a future expiry: 'Access expires in …'", () => {
    expect(accessLine(now + DAY + 4 * HOUR, now)).toBe("Access expires in 1 day 4 h");
    expect(accessLine(now + 6 * DAY + 23 * HOUR + 30 * MIN, now)).toBe("Access expires in 6 days 23 h");
  });

  it("a past expiry, or now: 'Access expired … ago. Reconnect it.'", () => {
    expect(accessLine(now - 3 * HOUR, now)).toBe("Access expired 3 h ago. Reconnect it.");
    expect(accessLine(now, now)).toBe("Access expired less than a minute ago. Reconnect it.");
  });
});

describe("expiryNote (the Remotes row's line)", () => {
  const now = 1_900_000_000_000;

  it("nothing without a reported expiry", () => {
    expect(expiryNote(null, false, now)).toBeNull();
    expect(expiryNote(undefined, false, now)).toBeNull();
    expect(expiryNote(null, true, now)).toBeNull();
  });

  it("(review I2) a flagged remote never says 'Access expires in …', but keeps the expired form", () => {
    expect(expiryNote(now + 5 * DAY + 2 * HOUR, true, now)).toBeNull();
    expect(expiryNote(now + HOUR, true, now)).toBeNull();
    expect(expiryNote(now - 3 * HOUR, true, now)).toEqual({ text: "Access expired 3 h ago. Reconnect it.", warn: true });
    expect(expiryNote(now, true, now)).toEqual({ text: "Access expired less than a minute ago. Reconnect it.", warn: true });
  });

  it("an unflagged remote: muted far ahead, warned within 2 days or once expired", () => {
    expect(expiryNote(now + 5 * DAY + 2 * HOUR, false, now)).toEqual({ text: "Access expires in 5 days 2 h", warn: false });
    expect(expiryNote(now + 2 * DAY + 1, false, now)).toEqual({ text: "Access expires in 2 days", warn: false });
    expect(expiryNote(now + 2 * DAY, false, now)).toEqual({ text: "Access expires in 2 days", warn: true });
    expect(expiryNote(now + DAY + 4 * HOUR, false, now)).toEqual({ text: "Access expires in 1 day 4 h", warn: true });
    expect(expiryNote(now - 3 * HOUR, false, now)).toEqual({ text: "Access expired 3 h ago. Reconnect it.", warn: true });
  });
});

describe("constants", () => {
  it("names the four OAuth storage types and warns within 2 days", () => {
    expect(PROVIDER_LABEL).toEqual({ gdrive: "Google Drive", onedrive: "OneDrive", dropbox: "Dropbox", pcloud: "pCloud" });
    expect(WARN_WITHIN_MS).toBe(2 * DAY);
  });
});
