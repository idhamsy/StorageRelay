// web/src/access-warnings.ts: the in-app warnings about a remote's access (email notifications
// v1, Task 2): the job editor's and the job card's lines, and the banner's text; and (Task 8) the
// line about a skipped scheduled run.
import { describe, expect, it } from "vitest";
import { WARN_WITHIN_MS } from "../../shared/expiry-text.js";
import { attentionEntries, bannerText, endpointAccessWarnings, jobAccessWarnings, skipLine } from "../../web/src/access-warnings.js";
import type { JobSkip, PublicRemote } from "../../web/src/api.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 10, 26, 12, 0, 0);

/** An OAuth remote with a token row (Google Drive unless `extra` says otherwise). */
function remote(id: string, name: string, extra: Partial<PublicRemote> = {}): PublicRemote {
  return { id, name, type: "gdrive", config: null, hasSecret: true, auth: "ok", accessExpiresAt: null, ...extra };
}

/** A remote as the API lists it without `auth` and `accessExpiresAt` (not OAuth, or no token row). */
function bare(id: string, name: string, type: PublicRemote["type"]): PublicRemote {
  return { id, name, type, config: null, hasSecret: true };
}

const mapOf = (...remotes: PublicRemote[]): ReadonlyMap<string, PublicRemote> => new Map(remotes.map((r) => [r.id, r]));
const job = (srcRemoteId: string, dstRemoteId: string) => ({ srcRemoteId, dstRemoteId });

describe("jobAccessWarnings", () => {
  it("(Dropbox plan Task 8) a Dropbox remote reports no expiry, so it gets no line; flagged, the 'has ended' line names Dropbox", () => {
    const box = remote("d", "Backup", { type: "dropbox", accessExpiresAt: null });
    const s3 = bare("s", "Bucket", "s3");
    expect(jobAccessWarnings(job("s", "d"), mapOf(box, s3), NOW)).toEqual([]);
    expect(jobAccessWarnings(job("s", "d"), mapOf({ ...box, auth: "reconnect", reconnectReason: "revoked" }, s3), NOW)).toEqual([
      "Dropbox access for Backup has ended. Reconnect it on the Remotes page.",
    ]);
  });

  it("(pCloud plan Task 8) a pCloud remote reports no expiry, so it gets no line; flagged, the 'has ended' line names pCloud", () => {
    const pc = remote("c", "Archive", { type: "pcloud", accessExpiresAt: null });
    const s3 = bare("s", "Bucket", "s3");
    expect(jobAccessWarnings(job("c", "s"), mapOf(pc, s3), NOW)).toEqual([]);
    expect(jobAccessWarnings(job("s", "c"), mapOf({ ...pc, auth: "reconnect", reconnectReason: "revoked" }, s3), NOW)).toEqual([
      "pCloud access for Archive has ended. Reconnect it on the Remotes page.",
    ]);
  });

  it("an expiry within WARN_WITHIN_MS: the exact warning", () => {
    const photos = remote("p", "Photos", { accessExpiresAt: NOW + DAY + 4 * HOUR });
    const s3 = bare("s", "Bucket", "s3");
    expect(jobAccessWarnings(job("p", "s"), mapOf(photos, s3), NOW)).toEqual([
      "Google Drive access for Photos expires in 1 day 4 h. Reconnect before a long run.",
    ]);
    // The window's edge is included; just past it, nothing.
    expect(jobAccessWarnings(job("p", "s"), mapOf({ ...photos, accessExpiresAt: NOW + WARN_WITHIN_MS }, s3), NOW)).toEqual([
      "Google Drive access for Photos expires in 2 days. Reconnect before a long run.",
    ]);
    expect(jobAccessWarnings(job("p", "s"), mapOf({ ...photos, accessExpiresAt: NOW + WARN_WITHIN_MS + 1 }, s3), NOW)).toEqual([]);
  });

  it("expired, or auth 'reconnect': the exact 'has ended' line (OneDrive named as such)", () => {
    const photos = remote("p", "Photos", { accessExpiresAt: NOW - 3 * HOUR });
    const work = remote("w", "Work", { type: "onedrive", auth: "reconnect", reconnectReason: "revoked" });
    expect(jobAccessWarnings(job("p", "w"), mapOf(photos, work), NOW)).toEqual([
      "Google Drive access for Photos has ended. Reconnect it on the Remotes page.",
      "OneDrive access for Work has ended. Reconnect it on the Remotes page.",
    ]);
    // Expiring exactly now has ended.
    expect(jobAccessWarnings(job("p", "p"), mapOf({ ...photos, accessExpiresAt: NOW }), NOW)).toEqual([
      "Google Drive access for Photos has ended. Reconnect it on the Remotes page.",
    ]);
  });

  it("a flagged remote whose reported expiry is still ahead has ended: never 'expires in'", () => {
    const photos = remote("p", "Photos", { auth: "reconnect", reconnectReason: "client_rejected", accessExpiresAt: NOW + HOUR });
    expect(jobAccessWarnings(job("p", "p"), mapOf(photos), NOW)).toEqual([
      "Google Drive access for Photos has ended. Reconnect it on the Remotes page.",
    ]);
  });

  it("one line per remote, source first; the same remote twice gives one line", () => {
    const a = remote("a", "Alpha", { accessExpiresAt: NOW + 5 * HOUR });
    const b = remote("b", "Beta", { auth: "reconnect" });
    expect(jobAccessWarnings(job("b", "a"), mapOf(a, b), NOW)).toEqual([
      "Google Drive access for Beta has ended. Reconnect it on the Remotes page.",
      "Google Drive access for Alpha expires in 5 h. Reconnect before a long run.",
    ]);
    expect(jobAccessWarnings(job("a", "a"), mapOf(a), NOW)).toEqual(["Google Drive access for Alpha expires in 5 h. Reconnect before a long run."]);
  });

  it("no line when accessExpiresAt is null and auth is ok, for a far expiry, a non-OAuth or an unknown remote", () => {
    const ok = remote("o", "Fine");
    const far = remote("f", "Far", { accessExpiresAt: NOW + 6 * DAY });
    const noRow = { ...bare("n", "NoRow", "gdrive"), auth: "ok" as const };
    const dav = bare("d", "Dav", "webdav");
    const all = mapOf(ok, far, noRow, dav);
    expect(jobAccessWarnings(job("o", "f"), all, NOW)).toEqual([]);
    expect(jobAccessWarnings(job("n", "d"), all, NOW)).toEqual([]);
    expect(jobAccessWarnings(job("gone", "also-gone"), all, NOW)).toEqual([]);
  });

  it("a name is shown through visibleName (a bidi control cannot reorder the line)", () => {
    const tricky = remote("t", "a‮b", { auth: "reconnect" });
    expect(jobAccessWarnings(job("t", "t"), mapOf(tricky), NOW)).toEqual([
      "Google Drive access for a<U+202E>b has ended. Reconnect it on the Remotes page.",
    ]);
  });
});

describe("endpointAccessWarnings (the job editor)", () => {
  const ended = (name: string) => `Google Drive access for ${name} has ended. Reconnect it on the Remotes page.`;

  it("each endpoint gets its own remote's line", () => {
    const a = remote("a", "Alpha", { auth: "reconnect" });
    const b = remote("b", "Beta", { accessExpiresAt: NOW + 5 * HOUR });
    expect(endpointAccessWarnings(job("a", "b"), mapOf(a, b), NOW)).toEqual({
      src: ended("Alpha"),
      dst: "Google Drive access for Beta expires in 5 h. Reconnect before a long run.",
    });
    expect(endpointAccessWarnings(job("b", "a"), mapOf(a, b), NOW)).toEqual({
      src: "Google Drive access for Beta expires in 5 h. Reconnect before a long run.",
      dst: ended("Alpha"),
    });
  });

  it("the same remote on both sides → one line, under the source", () => {
    const a = remote("a", "Alpha", { auth: "reconnect" });
    expect(endpointAccessWarnings(job("a", "a"), mapOf(a), NOW)).toEqual({ src: ended("Alpha"), dst: null });
  });

  it("no remote chosen, or nothing to say → null on that side", () => {
    const a = remote("a", "Alpha", { auth: "reconnect" });
    const fine = remote("f", "Fine");
    expect(endpointAccessWarnings(job("", ""), mapOf(a), NOW)).toEqual({ src: null, dst: null });
    expect(endpointAccessWarnings(job("", "a"), mapOf(a), NOW)).toEqual({ src: null, dst: ended("Alpha") });
    expect(endpointAccessWarnings(job("f", "a"), mapOf(a, fine), NOW)).toEqual({ src: null, dst: ended("Alpha") });
  });
});

describe("attentionEntries (the banner's guard)", () => {
  it("keeps only entries with a string name, as { name }", () => {
    expect(attentionEntries({ remotes: [null, { name: 1 }, { name: "Photos", id: "p", why: "expired" }, "Work", {}] })).toEqual([{ name: "Photos" }]);
    expect(bannerText(attentionEntries({ remotes: [null, { name: 1 }, { name: "Photos" }] }))).toBe("Photos needs a reconnect.");
  });

  it("an answer of another shape gives nothing to say", () => {
    for (const answer of [null, undefined, "x", 3, [], {}, { remotes: null }, { remotes: "Photos" }, { remotes: {} }]) {
      expect(attentionEntries(answer), String(JSON.stringify(answer))).toEqual([]);
    }
    expect(bannerText(attentionEntries({ remotes: [null] }))).toBeNull();
  });
});

describe("bannerText", () => {
  const named = (...names: string[]) => names.map((name) => ({ name }));

  it("nothing to say → null", () => {
    expect(bannerText([])).toBeNull();
  });

  it("one name", () => {
    expect(bannerText(named("Photos"))).toBe("Photos needs a reconnect.");
  });

  it("two names", () => {
    expect(bannerText(named("Photos", "Work"))).toBe("2 remotes need a reconnect: Photos, Work.");
  });

  it("five names are all shown", () => {
    expect(bannerText(named("A", "B", "C", "D", "E"))).toBe("5 remotes need a reconnect: A, B, C, D, E.");
  });

  it("seven names → five, then 'and 2 more'", () => {
    expect(bannerText(named("A", "B", "C", "D", "E", "F", "G"))).toBe("7 remotes need a reconnect: A, B, C, D, E and 2 more.");
  });

  it("names go through visibleName", () => {
    expect(bannerText(named("x⁦y"))).toBe("x<U+2066>y needs a reconnect.");
  });
});

describe("skipLine (Task 8: a skipped scheduled run)", () => {
  /** 19:00 UTC on Wed 25 Nov is 02:00 on Thu 26 Nov in Jakarta (UTC+7). */
  const AT = Date.UTC(2026, 10, 25, 19, 0);
  /** 12:00 on 26 Nov in Jakarta, 05:00 UTC: the same day there, the next day in UTC. */
  const SAME_DAY = Date.UTC(2026, 10, 26, 5, 0);
  const skip = (count: number): JobSkip => ({ at: AT, count, why: "active", remoteName: null });
  const RUNNING = ": the previous run was still running.";

  it("no skip → null; a job view without lastSkip (an older Worker) → null, no throw", () => {
    expect(skipLine(null, "Asia/Jakarta", SAME_DAY)).toBeNull();
    expect(skipLine(undefined, "Asia/Jakarta", SAME_DAY)).toBeNull();
  });

  it("a reason this build does not word (a later Worker's) → null", () => {
    const later = { at: AT, count: 1, why: "later", remoteName: null } as unknown as JobSkip;
    expect(skipLine(later, "Asia/Jakarta", SAME_DAY)).toBeNull();
  });

  it("today, on the job's clock (the day differs from UTC's)", () => {
    expect(skipLine(skip(1), "Asia/Jakarta", SAME_DAY)).toBe(`Skipped today 02:00${RUNNING}`);
    expect(skipLine(skip(1), "UTC", SAME_DAY)).toBe(`Skipped yesterday 19:00${RUNNING}`);
  });

  it("yesterday", () => {
    const nextDay = SAME_DAY + 86_400_000;
    expect(skipLine(skip(1), "Asia/Jakarta", nextDay)).toBe(`Skipped yesterday 02:00${RUNNING}`);
    expect(skipLine(skip(3), "Asia/Jakarta", nextDay)).toBe(`Skipped 3 times, last yesterday 02:00${RUNNING}`);
  });

  it("older: the date", () => {
    const later = SAME_DAY + 2 * 86_400_000;
    expect(skipLine(skip(1), "Asia/Jakarta", later)).toBe(`Skipped Thu 26 Nov 02:00${RUNNING}`);
    expect(skipLine(skip(2), "Asia/Jakarta", later)).toBe(`Skipped 2 times, last Thu 26 Nov 02:00${RUNNING}`);
  });

  it("two or more: the count and the last time", () => {
    expect(skipLine(skip(3), "Asia/Jakarta", SAME_DAY)).toBe(`Skipped 3 times, last today 02:00${RUNNING}`);
    expect(skipLine(skip(2), "Asia/Jakarta", SAME_DAY)).toBe(`Skipped 2 times, last today 02:00${RUNNING}`);
  });

  it("a zone this browser does not know: the UTC time, labelled", () => {
    expect(skipLine(skip(1), "Not/AZone", SAME_DAY)).toBe(`Skipped yesterday 19:00 UTC${RUNNING}`);
  });
});

describe("skipLine (Task 8b: a remote that needed a reconnect; past tense, review M7)", () => {
  const AT = Date.UTC(2026, 10, 25, 19, 0);
  const SAME_DAY = Date.UTC(2026, 10, 26, 5, 0);
  const skip = (count: number, remoteName: string | null): JobSkip => ({ at: AT, count, why: "reconnect", remoteName });

  it("one skip: the remote's name", () => {
    expect(skipLine(skip(1, "Photos"), "Asia/Jakarta", SAME_DAY)).toBe("Skipped today 02:00: Photos needed a reconnect.");
    expect(skipLine(skip(1, "Photos"), "UTC", SAME_DAY + 86_400_000)).toBe("Skipped Wed 25 Nov 19:00: Photos needed a reconnect.");
  });

  it("two or more: the count and the last time", () => {
    expect(skipLine(skip(3, "Photos"), "Asia/Jakarta", SAME_DAY)).toBe("Skipped 3 times, last today 02:00: Photos needed a reconnect.");
    expect(skipLine(skip(2, "Photos"), "Asia/Jakarta", SAME_DAY + 86_400_000)).toBe(
      "Skipped 2 times, last yesterday 02:00: Photos needed a reconnect.",
    );
  });

  it("a remote since deleted (no name)", () => {
    expect(skipLine(skip(1, null), "Asia/Jakarta", SAME_DAY)).toBe("Skipped today 02:00: a remote needed a reconnect.");
    expect(skipLine(skip(4, null), "Asia/Jakarta", SAME_DAY)).toBe("Skipped 4 times, last today 02:00: a remote needed a reconnect.");
  });

  it("the name goes through visibleName: a bidi control is shown, not obeyed", () => {
    const name = `Photos${String.fromCodePoint(0x202e)}gpj`;
    expect(skipLine(skip(1, name), "Asia/Jakarta", SAME_DAY)).toBe("Skipped today 02:00: Photos<U+202E>gpj needed a reconnect.");
  });
});

describe("skipLine (audit A L1: a remote of a type this build does not know)", () => {
  const AT = Date.UTC(2026, 10, 25, 19, 0);
  const SAME_DAY = Date.UTC(2026, 10, 26, 5, 0);
  const skip = (count: number, remoteName: string | null): JobSkip => ({ at: AT, count, why: "unknown_type", remoteName });

  it("names the remote, or says a remote once it is deleted", () => {
    expect(skipLine(skip(1, "Photos"), "Asia/Jakarta", SAME_DAY)).toBe("Skipped today 02:00: this app did not know the type of Photos.");
    expect(skipLine(skip(2, null), "Asia/Jakarta", SAME_DAY)).toBe(
      "Skipped 2 times, last today 02:00: this app did not know the type of a remote.",
    );
  });
});
