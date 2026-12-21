// Expiry reminders and "Reconnect needed" (email notifications v1, plan Task 6, R10, R11):
// src/notify/expiry-steps.ts (pure), src/notify/produce.ts `produceAccess` and the two send-time
// checks in src/notify/queue.ts. The tick is driven directly (`runNotifications`) with a fake
// binding spread into the env; the token rows are written through src/db/oauth.ts where the test is
// about what a real write leaves (a reconnect, a refresh, a flag), and directly otherwise.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { insertJob, type Job } from "../../../src/db/jobs.js";
import { enqueueStmt } from "../../../src/db/notifications.js";
import { markReconnect, putOAuthToken } from "../../../src/db/oauth.js";
import { putSettingsStmts } from "../../../src/db/settings.js";
import type { Env } from "../../../src/env.js";
import { KEYS } from "../../../src/notify/config.js";
import { expiryStep } from "../../../src/notify/expiry-steps.js";
import { produceAccess } from "../../../src/notify/produce.js";
import { runNotifications } from "../../../src/notify/queue.js";
import { type FakeEmail, fakeEmail } from "../../fakes/fake-email.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** The expiry of most tests: 2026-12-01 02:00 UTC. */
const E = Date.UTC(2026, 11, 1, 2, 0);
/** Its generation: connected 7 days before (Google's Testing lifetime, Gate A). */
const C = E - 7 * DAY;
const TO = "you@example.com";
const FROM = "storagerelay@example.com";
const ORIGIN = "https://app.example.com";

describe("expiryStep (pure, R10)", () => {
  const cases: [number, string | null][] = [
    [-25 * HOUR, null],
    [-24 * HOUR, "24h"],
    [-7 * HOUR, "24h"],
    [-6 * HOUR, "6h"],
    [-1, "6h"],
    [0, "expired"],
    [23 * HOUR, "expired"],
    [24 * HOUR, "day1"],
    [48 * HOUR, "day2"],
    [72 * HOUR, "day3"],
    [96 * HOUR - 1, "day3"],
    [96 * HOUR, null],
  ];
  for (const [offset, step] of cases) {
    it(`E${offset >= 0 ? "+" : ""}${offset / HOUR} h → ${step}`, () => {
      expect(expiryStep(E, E + offset)).toBe(step);
    });
  }
});

let email: FakeEmail;
let withEmail: Env;

beforeEach(async () => {
  email = fakeEmail();
  withEmail = { ...env, EMAIL: email };
  // Every token row: produceAccess reads them all, so an earlier test's remote would mail too.
  await env.DB.batch([
    env.DB.prepare("DELETE FROM notifications"),
    env.DB.prepare("DELETE FROM app_settings"),
    env.DB.prepare("DELETE FROM oauth_tokens"),
  ]);
});

/** Notifications on since `since`, as PUT /api/settings/notifications leaves them. */
async function turnOn(since = C - DAY): Promise<void> {
  await env.DB.batch(
    putSettingsStmts(env.DB, { [KEYS.to]: TO, [KEYS.from]: FROM, [KEYS.origin]: ORIGIN, [KEYS.since]: String(since) }, since),
  );
}

let seq = 0;
const unique = (label: string) => `nx-${label}-${Date.now()}-${++seq}`;

/** An OAuth remote row (nothing reads its config here); returns its id, which is also its name. */
async function createRemote(type: string = "gdrive"): Promise<string> {
  const id = unique("remote");
  await env.DB.prepare(
    `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
     VALUES (?1, ?1, ?2, 'sealed-config', 'seed', 1, 1)`,
  )
    .bind(id, type)
    .run();
  return id;
}

interface TokenSeed {
  refreshExpiresAt?: number | null;
  connectedAt?: number | null;
  reconnect?: "revoked" | "client_rejected" | null;
  reconnectAt?: number | null;
}

/** The remote's token row as given (a direct write, for states no single call leaves). */
async function setToken(remoteId: string, s: TokenSeed): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO oauth_tokens (remote_id, token_sealed, expires_at, reconnect, updated_at, refresh_expires_at, connected_at, reconnect_at)
     VALUES (?1, 'tok-seed', 1, ?2, 1, ?3, ?4, ?5)
     ON CONFLICT (remote_id) DO UPDATE SET reconnect = excluded.reconnect, refresh_expires_at = excluded.refresh_expires_at,
       connected_at = excluded.connected_at, reconnect_at = excluded.reconnect_at`,
  )
    .bind(remoteId, s.reconnect ?? null, s.refreshExpiresAt ?? null, s.connectedAt ?? null, s.reconnectAt ?? null)
    .run();
}

/** A remote connected at C whose access ends at E (as the connect callback writes it). */
async function connectedRemote(expiresAt = E, connectedAt = C): Promise<string> {
  const id = await createRemote();
  await putOAuthToken(env.DB, id, "tok-1", connectedAt + HOUR, connectedAt, { force: true, refreshExpiresAt: expiresAt });
  return id;
}

interface Row {
  id: number;
  dedupe_key: string;
  kind: string;
  remote_id: string | null;
  detail: string | null;
  status: string;
}

async function rows(): Promise<Row[]> {
  const { results } = await env.DB.prepare("SELECT id, dedupe_key, kind, remote_id, detail, status FROM notifications ORDER BY id").all<Row>();
  return results;
}

const tick = (now: number) => runNotifications(withEmail, now);
const subjects = () => email.sent.map((m) => m.subject);
const endsInSubject = (name: string, left: string) => `StorageRelay: Google Drive access for "${name}" ends in ${left}`;
const ended = (name: string) => `StorageRelay: Google Drive access for "${name}" has ended: reconnect it`;
const reconnectSubject = (name: string) => `StorageRelay: "${name}" needs a reconnect`;

describe("expiry reminders (R10)", () => {
  it("a remote 7 days from its expiry gets nothing; then one email at 24 h, one at 6 h, one at the expiry, one on each of the next 3 days, then none: 6 in all", async () => {
    await turnOn();
    const r = await connectedRemote();
    for (const at of [E - 7 * DAY, E - 3 * DAY, E - 25 * HOUR]) await tick(at);
    expect(email.sent).toEqual([]);
    for (const at of [E - 24 * HOUR, E - 6 * HOUR, E, E + 24 * HOUR, E + 48 * HOUR, E + 72 * HOUR, E + 96 * HOUR, E + 10 * DAY]) await tick(at);
    expect(subjects()).toEqual([endsInSubject(r, "1 day"), endsInSubject(r, "6 h"), ended(r), ended(r), ended(r), ended(r)]);
    expect((await rows()).map((x) => [x.dedupe_key, x.kind, x.remote_id, x.detail, x.status])).toEqual(
      ["24h", "6h", "expired", "day1", "day2", "day3"].map((step) => [`expiry:${r}:${C}:${step}`, "expiry", r, step, "sent"]),
    );
    // The time left is the real one, and only day3 says it is the last.
    expect(email.sent[2]!.text).toContain(`Google Drive access for "${r}" ended less than a minute ago (2026-12-01 02:00 UTC).`);
    expect(email.sent[4]!.text).toContain("ended 2 days ago (2026-12-01 02:00 UTC).");
    expect(email.sent.slice(0, 5).some((m) => m.text.includes("This is the last reminder."))).toBe(false);
    expect(email.sent[5]!.text).toContain("This is the last reminder.");
  });

  it("ticks every 5 minutes inside one step send one email", async () => {
    await turnOn();
    const r = await connectedRemote();
    for (let at = E - 24 * HOUR; at < E - 20 * HOUR; at += 5 * MIN) await tick(at);
    expect(subjects()).toEqual([endsInSubject(r, "1 day")]);
    expect((await rows()).map((x) => x.dedupe_key)).toEqual([`expiry:${r}:${C}:24h`]);
  });

  it("only the latest due step: notifications turned on 50 h after the expiry send `day2` and never `24h`, `6h`, `expired` or `day1`", async () => {
    await turnOn(E + 50 * HOUR);
    const r = await connectedRemote();
    for (let at = E + 50 * HOUR; at < E + 52 * HOUR; at += 30 * MIN) await tick(at);
    expect(subjects()).toEqual([ended(r)]);
    expect(email.sent[0]!.text).toContain("ended 2 days 2 h ago");
    expect((await rows()).map((x) => x.dedupe_key)).toEqual([`expiry:${r}:${C}:day2`]);
  });

  it("a reconnect (new connected_at, new expiry) stops the old series and a pending old row is dropped; the new clock gets its own 24 h email", async () => {
    await turnOn();
    const r = await connectedRemote();
    await tick(E - 24 * HOUR);
    // The 6 h row is made but not sent yet (a tick that only produced).
    await produceAccess(env.DB, E - 6 * HOUR);
    const reconnectAt = E - 5 * HOUR;
    const E2 = reconnectAt + 7 * DAY;
    await putOAuthToken(env.DB, r, "tok-2", reconnectAt + HOUR, reconnectAt, { force: true, refreshExpiresAt: E2 });
    for (const at of [reconnectAt + MIN, E, E + 24 * HOUR, E2 - 25 * HOUR]) await tick(at);
    expect(subjects()).toEqual([endsInSubject(r, "1 day")]);
    await tick(E2 - 24 * HOUR);
    expect(subjects()).toEqual([endsInSubject(r, "1 day"), endsInSubject(r, "1 day")]);
    expect((await rows()).map((x) => [x.dedupe_key, x.status])).toEqual([
      [`expiry:${r}:${C}:24h`, "sent"],
      [`expiry:${r}:${C}:6h`, "dropped"],
      [`expiry:${r}:${reconnectAt}:24h`, "sent"],
    ]);
  });

  it("a remote with no expiry gets none", async () => {
    await turnOn();
    const r = await createRemote();
    await putOAuthToken(env.DB, r, "tok-1", C + HOUR, C, { force: true, refreshExpiresAt: null });
    for (const at of [E - 24 * HOUR, E, E + 3 * DAY]) await tick(at);
    expect(email.sent).toEqual([]);
    expect(await rows()).toEqual([]);
  });

  it("a remote connected before migration 0015 (connected_at NULL) with a reported expiry is mailed as generation 0", async () => {
    await turnOn();
    const r = await createRemote();
    await setToken(r, { refreshExpiresAt: E, connectedAt: null });
    await tick(E - 6 * HOUR);
    expect(subjects()).toEqual([endsInSubject(r, "6 h")]);
    expect((await rows()).map((x) => x.dedupe_key)).toEqual([`expiry:${r}:0:6h`]);
  });

  it("the before-expiry text, exact, with the scheduled jobs that use the remote", async () => {
    await turnOn();
    const r = await connectedRemote();
    const other = await createRemote();
    const job = (name: string, over: Partial<Job> = {}): Job => ({
      id: unique("job"),
      name,
      srcRemoteId: r,
      srcPath: "photos",
      dstRemoteId: other,
      dstPath: "backup",
      transform: "encrypt",
      kind: "backup",
      encryptNames: true,
      includeGlob: null,
      excludeGlob: null,
      concurrency: 2,
      partSizeMib: 16,
      strict: false,
      schedule: { cron: "0 2 * * *", tz: "UTC" },
      enabled: true,
      mirror: false,
      keepVersions: 0,
      keepVersionDays: null,
      notifyOnSuccess: false,
      createdBy: "seed",
      createdAt: C,
      updatedAt: C,
      ...over,
    });
    const tag = unique("j");
    await insertJob(env.DB, job(`${tag} Photos to B2`));
    await insertJob(env.DB, job(`${tag} Documents`, { srcRemoteId: other, dstRemoteId: r }));
    // Sorted ignoring case (review M5): "apples" comes first, not after the capitals.
    await insertJob(env.DB, job(`${tag} apples`));
    // Not listed: disabled, no schedule, a migrate job, a job on other remotes.
    await insertJob(env.DB, job(`${tag} Off`, { enabled: false }));
    await insertJob(env.DB, job(`${tag} Manual`, { schedule: null }));
    await insertJob(env.DB, job(`${tag} Move`, { kind: "migrate", schedule: null }));
    await insertJob(env.DB, job(`${tag} Elsewhere`, { srcRemoteId: other, dstRemoteId: other }));
    await tick(E - 23 * HOUR);
    expect(email.sent).toEqual([
      {
        to: TO,
        from: FROM,
        subject: endsInSubject(r, "23 h"),
        text: [
          `Google Drive access for "${r}" ends in 23 h (2026-12-01 02:00 UTC).`,
          "After that, runs that use it do not work until you reconnect it.",
          "",
          `Reconnect it: ${ORIGIN}/remotes`,
          "",
          "Scheduled jobs that use it:",
          `- ${tag} apples`,
          `- ${tag} Documents`,
          `- ${tag} Photos to B2`,
          "",
          "You get this email because notifications are on in StorageRelay (Settings → Notifications).",
          `Change them: ${ORIGIN}/settings#notifications`,
        ].join("\n"),
      },
    ]);
  });
});

describe("Reconnect needed (R11)", () => {
  it("a remote flagged `revoked` with no expiry gets one Reconnect needed, and none on later ticks", async () => {
    await turnOn();
    const r = await createRemote();
    await putOAuthToken(env.DB, r, "tok-1", C + HOUR, C, { force: true, refreshExpiresAt: null });
    expect(await markReconnect(env.DB, r, "revoked", "tok-1", E)).toBe(true);
    for (const at of [E, E + 5 * MIN, E + HOUR, E + 25 * HOUR, E + 3 * DAY]) await tick(at);
    expect(subjects()).toEqual([reconnectSubject(r)]);
    expect(email.sent[0]!.text).not.toContain("revoked");
    expect((await rows()).map((x) => [x.dedupe_key, x.kind, x.detail, x.status])).toEqual([[`reconnect:${r}:${E}`, "reconnect", "revoked", "sent"]]);
  });

  it("a flag that clears and returns within 24 h does not mail again", async () => {
    await turnOn();
    const r = await createRemote();
    await putOAuthToken(env.DB, r, "tok-1", C + HOUR, C, { force: true, refreshExpiresAt: null });
    await markReconnect(env.DB, r, "revoked", "tok-1", E);
    await tick(E);
    // A refresh that worked clears the flag; a new flagging 2 h later has its own time.
    await putOAuthToken(env.DB, r, "tok-2", E + 2 * HOUR, E + HOUR);
    await tick(E + HOUR + MIN);
    expect(await markReconnect(env.DB, r, "revoked", "tok-2", E + 2 * HOUR)).toBe(true);
    for (const at of [E + 2 * HOUR, E + 10 * HOUR, E + 23 * HOUR]) await tick(at);
    expect(subjects()).toEqual([reconnectSubject(r)]);
    expect((await rows()).map((x) => x.dedupe_key)).toEqual([`reconnect:${r}:${E}`]);
    // After 24 h the flagging still set is a new one (its own key) and is mailed.
    await tick(E + 24 * HOUR + MIN);
    expect(subjects()).toEqual([reconnectSubject(r), reconnectSubject(r)]);
    expect((await rows()).map((x) => x.dedupe_key)).toEqual([`reconnect:${r}:${E}`, `reconnect:${r}:${E + 2 * HOUR}`]);
  });

  it("a remote flagged after its expiry passed gets the expiry emails and no Reconnect needed", async () => {
    await turnOn();
    const r = await connectedRemote();
    await tick(E);
    await markReconnect(env.DB, r, "revoked", "tok-1", E + HOUR);
    for (const at of [E + HOUR + MIN, E + 2 * HOUR, E + 24 * HOUR]) await tick(at);
    expect(subjects()).toEqual([ended(r), ended(r)]);
    expect((await rows()).map((x) => x.kind)).toEqual(["expiry", "expiry"]);
  });

  it("a remote flagged before its expiry gets Reconnect needed and, while it stays flagged, no expiry step, also after the expiry has passed", async () => {
    await turnOn();
    const r = await connectedRemote();
    await markReconnect(env.DB, r, "revoked", "tok-1", E - 30 * HOUR);
    for (const at of [E - 30 * HOUR, E - 24 * HOUR, E - 6 * HOUR, E, E + 24 * HOUR, E + 72 * HOUR]) await tick(at);
    expect(subjects()).toEqual([reconnectSubject(r)]);
    expect((await rows()).map((x) => x.dedupe_key)).toEqual([`reconnect:${r}:${E - 30 * HOUR}`]);
  });

  it("a remote flagged `client_rejected` 30 h before its expiry gets Reconnect needed; the flag is then cleared without a reconnect; the `24h`, `6h` and `expired` emails still arrive", async () => {
    await turnOn();
    const r = await connectedRemote();
    await markReconnect(env.DB, r, "client_rejected", "tok-1", E - 30 * HOUR);
    await tick(E - 30 * HOUR);
    expect(subjects()).toEqual([reconnectSubject(r)]);
    expect(email.sent[0]!.text).not.toContain("client_rejected");
    // As clearClientRejected and a winning putOAuthToken do: connected_at unchanged.
    await env.DB.prepare("UPDATE oauth_tokens SET reconnect = NULL, reconnect_at = NULL WHERE remote_id = ?").bind(r).run();
    for (const at of [E - 24 * HOUR, E - 6 * HOUR, E]) await tick(at);
    expect(subjects()).toEqual([reconnectSubject(r), endsInSubject(r, "1 day"), endsInSubject(r, "6 h"), ended(r)]);
  });

  it("a remote flagged 40 days ago, with no row left, gets one Reconnect needed (the 24-hour rule does not apply to a flag that is still set)", async () => {
    await turnOn();
    const r = await createRemote();
    const flaggedAt = E - 40 * DAY;
    await setToken(r, { connectedAt: C - 60 * DAY, reconnect: "revoked", reconnectAt: flaggedAt });
    await tick(E);
    await tick(E + HOUR);
    expect(subjects()).toEqual([reconnectSubject(r)]);
    expect((await rows()).map((x) => x.dedupe_key)).toEqual([`reconnect:${r}:${flaggedAt}`]);
  });

  it("a flag with reconnect_at NULL uses the key `reconnect:<id>:0`", async () => {
    await turnOn();
    const r = await createRemote();
    await setToken(r, { connectedAt: C, reconnect: "revoked", reconnectAt: null });
    await tick(E);
    expect(subjects()).toEqual([reconnectSubject(r)]);
    expect((await rows()).map((x) => x.dedupe_key)).toEqual([`reconnect:${r}:0`]);
  });

  it("a reconnect row is dropped when the remote is no longer flagged at the send", async () => {
    await turnOn();
    const r = await createRemote();
    await setToken(r, { connectedAt: C, reconnect: "revoked", reconnectAt: E });
    await produceAccess(env.DB, E);
    await env.DB.prepare("UPDATE oauth_tokens SET reconnect = NULL, reconnect_at = NULL WHERE remote_id = ?").bind(r).run();
    await tick(E + MIN);
    expect(email.sent).toEqual([]);
    expect((await rows()).map((x) => x.status)).toEqual(["dropped"]);
  });

  it("(review I1) a flag set after the expiry does not suppress the `has ended` emails, though an earlier flagging of the generation was mailed", async () => {
    await turnOn();
    const r = await connectedRemote();
    // Day 2: the client is refused and mailed; the owner shares the secret, the flag clears.
    await markReconnect(env.DB, r, "client_rejected", "tok-1", E - 5 * DAY);
    await tick(E - 5 * DAY);
    await env.DB.prepare("UPDATE oauth_tokens SET reconnect = NULL, reconnect_at = NULL WHERE remote_id = ?").bind(r).run();
    for (const at of [E - 24 * HOUR, E - 6 * HOUR, E]) await tick(at);
    // After the expiry the token dies: the first run gets invalid_grant and flags it `revoked`.
    expect(await markReconnect(env.DB, r, "revoked", "tok-1", E + HOUR)).toBe(true);
    for (const at of [E + HOUR + MIN, E + 24 * HOUR, E + 48 * HOUR, E + 72 * HOUR, E + 96 * HOUR]) await tick(at);
    expect(subjects()).toEqual([
      reconnectSubject(r),
      endsInSubject(r, "1 day"),
      endsInSubject(r, "6 h"),
      ended(r),
      ended(r),
      ended(r),
      ended(r),
    ]);
    expect((await rows()).map((x) => x.dedupe_key)).toEqual([
      `reconnect:${r}:${E - 5 * DAY}`,
      ...["24h", "6h", "expired", "day1", "day2", "day3"].map((step) => `expiry:${r}:${C}:${step}`),
    ]);
    expect(email.sent[6]!.text).toContain("This is the last reminder.");
  });

  it("(review I1) a flag set before the expiry still suppresses the steps after it, as before", async () => {
    await turnOn();
    const r = await connectedRemote();
    await markReconnect(env.DB, r, "revoked", "tok-1", E - HOUR);
    for (const at of [E - HOUR, E, E + 24 * HOUR]) await tick(at);
    expect(subjects()).toEqual([reconnectSubject(r)]);
  });

  it("(review M7) a reconnect row of an older generation does not suppress the new generation's steps", async () => {
    await turnOn();
    const r = await connectedRemote();
    const flaggedAt = E - 40 * HOUR;
    await markReconnect(env.DB, r, "revoked", "tok-1", flaggedAt);
    await tick(flaggedAt);
    // Reconnected an hour later with a short (time-based) access of 20 hours, then flagged again an
    // hour after that: rule 1 makes nothing (the first row is under 24 h old), so only a row of
    // this generation could suppress the step, and there is none.
    const reconnectAt = flaggedAt + HOUR;
    await putOAuthToken(env.DB, r, "tok-2", reconnectAt + HOUR, reconnectAt, { force: true, refreshExpiresAt: reconnectAt + 20 * HOUR });
    expect(await markReconnect(env.DB, r, "revoked", "tok-2", reconnectAt + HOUR)).toBe(true);
    await tick(reconnectAt + HOUR);
    expect(subjects()).toEqual([reconnectSubject(r), endsInSubject(r, "19 h")]);
    expect((await rows()).map((x) => x.dedupe_key)).toEqual([`reconnect:${r}:${flaggedAt}`, `expiry:${r}:${reconnectAt}:24h`]);
  });

  it("(review M7) the 24-hour check runs across a reconnect: flagged again 3 h after a reconnect, mailed only 24 h after the first email", async () => {
    await turnOn();
    const r = await createRemote();
    await putOAuthToken(env.DB, r, "tok-1", C + HOUR, C, { force: true, refreshExpiresAt: null });
    await markReconnect(env.DB, r, "revoked", "tok-1", E);
    await tick(E);
    await putOAuthToken(env.DB, r, "tok-2", E + 2 * HOUR, E + HOUR, { force: true, refreshExpiresAt: null });
    expect(await markReconnect(env.DB, r, "revoked", "tok-2", E + 3 * HOUR)).toBe(true);
    for (const at of [E + 3 * HOUR, E + 12 * HOUR, E + 24 * HOUR - MIN]) await tick(at);
    expect(subjects()).toEqual([reconnectSubject(r)]);
    await tick(E + 24 * HOUR + MIN);
    expect(subjects()).toEqual([reconnectSubject(r), reconnectSubject(r)]);
    expect((await rows()).map((x) => x.dedupe_key)).toEqual([`reconnect:${r}:${E}`, `reconnect:${r}:${E + 3 * HOUR}`]);
  });

  for (const status of ["failed", "dropped"]) {
    it(`(review M2, pinned) a ${status} reconnect row blocks a new one of the same key while the flag stays set`, async () => {
      // Accepted and recorded (review M2): the key exists whatever its status, so a still-flagged
      // remote whose email was never delivered is not mailed again until the row is pruned (30 days).
      await turnOn();
      const r = await createRemote();
      await setToken(r, { connectedAt: C, reconnect: "revoked", reconnectAt: E });
      await produceAccess(env.DB, E);
      await env.DB.prepare("UPDATE notifications SET status = ?").bind(status).run();
      for (const at of [E + 25 * HOUR, E + 10 * DAY, E + 29 * DAY]) await tick(at);
      expect(email.sent).toEqual([]);
      expect((await rows()).map((x) => [x.dedupe_key, x.status])).toEqual([[`reconnect:${r}:${E}`, status]]);
    });
  }
});

describe("a token row of a type this build does not know (a database written by a newer build)", () => {
  it("gets no row, flagged or expiring; a row a newer build queued for it is dropped at the send; no email", async () => {
    await turnOn();
    const flagged = await createRemote("ftpx");
    await setToken(flagged, { connectedAt: C, reconnect: "revoked", reconnectAt: E - HOUR });
    const expiring = await createRemote("ftpx");
    await setToken(expiring, { connectedAt: C, refreshExpiresAt: E });
    await produceAccess(env.DB, E + MIN);
    expect(await rows()).toEqual([]);

    await env.DB.batch([
      enqueueStmt(env.DB, { dedupeKey: `reconnect:${flagged}:${E - HOUR}`, kind: "reconnect", remoteId: flagged, detail: "revoked" }, E),
      enqueueStmt(env.DB, { dedupeKey: `expiry:${expiring}:${C}:expired`, kind: "expiry", remoteId: expiring, detail: "expired" }, E),
    ]);
    for (const at of [E + 5 * MIN, E + HOUR, E + DAY]) await tick(at);
    expect(email.sent).toEqual([]);
    expect((await rows()).map((x) => [x.remote_id, x.status])).toEqual([
      [flagged, "dropped"],
      [expiring, "dropped"],
    ]);
  });
});

describe("send-time checks", () => {
  it("a pending expiry row is dropped when the remote's expiry was cleared before the send", async () => {
    await turnOn();
    const r = await connectedRemote();
    await produceAccess(env.DB, E - 24 * HOUR);
    await env.DB.prepare("UPDATE oauth_tokens SET refresh_expires_at = NULL WHERE remote_id = ?").bind(r).run();
    await tick(E - 24 * HOUR + MIN);
    expect(email.sent).toEqual([]);
    expect((await rows()).map((x) => [x.dedupe_key, x.status])).toEqual([[`expiry:${r}:${C}:24h`, "dropped"]]);
  });

  it("a pending `6h` row first tried 5 days after the expiry (the step is now null) is dropped", async () => {
    await turnOn();
    const r = await connectedRemote();
    // Made at that tick, so it is not old enough for the 24-hour drop: the send-time check drops it.
    await enqueueStmt(env.DB, { dedupeKey: `expiry:${r}:${C}:6h`, kind: "expiry", remoteId: r, detail: "6h" }, E + 5 * DAY).run();
    await tick(E + 5 * DAY);
    expect(email.sent).toEqual([]);
    expect((await rows()).map((x) => x.status)).toEqual(["dropped"]);
  });

  it("(review M1) a pending `24h` row first tried at E - 5 h (its step superseded by `6h`) is dropped; only the `6h` email is sent", async () => {
    await turnOn();
    const r = await connectedRemote();
    // Made at E - 24 h; sends then failed for hours (as if refused), so it is first tried now.
    await produceAccess(env.DB, E - 24 * HOUR);
    await tick(E - 5 * HOUR);
    expect(subjects()).toEqual([endsInSubject(r, "5 h")]);
    expect((await rows()).map((x) => [x.dedupe_key, x.status])).toEqual([
      [`expiry:${r}:${C}:24h`, "dropped"],
      [`expiry:${r}:${C}:6h`, "sent"],
    ]);
  });

  it("a deleted remote's pending row is dropped and the next row is still sent", async () => {
    await turnOn();
    const gone = await connectedRemote();
    await produceAccess(env.DB, E - 24 * HOUR);
    const kept = await connectedRemote();
    await produceAccess(env.DB, E - 24 * HOUR + MIN);
    // Deleting the remote deletes its token row (ON DELETE CASCADE); the notification row stays.
    await env.DB.prepare("DELETE FROM remotes WHERE id = ?").bind(gone).run();
    expect(await tick(E - 24 * HOUR + 2 * MIN)).toEqual({ sent: 1, failed: 0 });
    expect((await rows()).map((x) => [x.remote_id, x.status])).toEqual([
      [gone, "dropped"],
      [kept, "sent"],
    ]);
    expect(subjects()).toEqual([endsInSubject(kept, "23 h")]);
  });
});

describe("a stale old-chain refresh after a reconnect (Task 1 review M3)", () => {
  it("a stale old-chain refresh writing the old, earlier expiry after a reconnect sends no reminder for the new generation and spends no step of it", async () => {
    await turnOn();
    const r = await connectedRemote();
    // The owner reconnects after the 24 h reminder: a new generation, a new 7-day expiry.
    await tick(E - 24 * HOUR);
    const reconnectAt = E - 20 * HOUR;
    const E2 = reconnectAt + 7 * DAY;
    await putOAuthToken(env.DB, r, "tok-new", reconnectAt + HOUR, reconnectAt, { force: true, refreshExpiresAt: E2 });
    // A Workflow instance started before the reconnect still holds the old config: its refresh
    // with the old chain works (Google keeps the old refresh token until its own expiry) and
    // reports that chain's expiry, E. Its access token expires later, so the write wins.
    await putOAuthToken(env.DB, r, "tok-old-chain", E - 18 * HOUR, E - 19 * HOUR, { refreshExpiresAt: E });
    const row = await env.DB.prepare("SELECT refresh_expires_at, connected_at, token_sealed FROM oauth_tokens WHERE remote_id = ?")
      .bind(r)
      .first<{ refresh_expires_at: number; connected_at: number; token_sealed: string }>();
    expect(row).toEqual({ refresh_expires_at: E2, connected_at: reconnectAt, token_sealed: "tok-old-chain" });
    for (const at of [E - 19 * HOUR, E - 6 * HOUR, E, E + 24 * HOUR, E + 3 * DAY]) await tick(at);
    expect(subjects()).toEqual([endsInSubject(r, "1 day")]);
    // The new generation's steps are all still to come, at its own expiry.
    await tick(E2 - 6 * HOUR);
    expect(subjects()).toEqual([endsInSubject(r, "1 day"), endsInSubject(r, "6 h")]);
    expect((await rows()).map((x) => x.dedupe_key)).toEqual([`expiry:${r}:${C}:24h`, `expiry:${r}:${reconnectAt}:6h`]);
  });
});
