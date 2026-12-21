// /api/settings/notifications (plan Task 3): the view, saving the two addresses, and the test
// email, through the app with a fake send_email binding (`apiWithEnv`), or through the Worker's
// own entrypoint, whose env has none (wrangler.jsonc ships no binding, R1).
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../../../src/env.js";
import { putSettingsStmts } from "../../../src/db/settings.js";
import { KEYS, notifyConfig } from "../../../src/notify/config.js";
import { FAKE_EMAIL_SECRET_MESSAGE, fakeEmail, type FakeEmail } from "../../fakes/fake-email.js";
import { authedRequest } from "../access-token.js";
import { ACTOR, APP, api, apiWithEnv, type ApiError } from "./jobs-helpers.js";

const PATH = "/api/settings/notifications";
const TO = "you@example.com";
const FROM = "storagerelay@example.com";

interface View {
  binding: boolean;
  to: string | null;
  from: string | null;
  on: boolean;
  lastError: { code: string; at: number } | null;
  lastSentAt: number | null;
  failed: number;
}

let email: FakeEmail;
let withEmail: Env;

beforeEach(async () => {
  email = fakeEmail();
  withEmail = { ...env, EMAIL: email };
  await env.DB.batch([
    env.DB.prepare("DELETE FROM app_settings"),
    env.DB.prepare("DELETE FROM notifications"),
    env.DB.prepare("DELETE FROM audit WHERE action LIKE 'settings.notifications%'"),
  ]);
});

const setting = async (key: string) =>
  (await env.DB.prepare("SELECT value FROM app_settings WHERE key = ?").bind(key).first<{ value: string }>())?.value ?? null;

const auditOf = async (action: string) =>
  (
    await env.DB.prepare("SELECT actor, target FROM audit WHERE action = ? ORDER BY id")
      .bind(action)
      .all<{ actor: string; target: string | null }>()
  ).results;

const save = (to: string, from: string, e: Env = withEmail) => apiWithEnv<View & ApiError>(e, "PUT", PATH, { to, from });
const sendTest = (e: Env = withEmail) => apiWithEnv<{ ok: boolean; code?: string } & ApiError>(e, "POST", `${PATH}/test`);

/** Moves the last test's stamp 21 s back, so the next test is not refused as too soon. */
const allowNextTest = async () => {
  await env.DB.prepare("UPDATE app_settings SET value = CAST(CAST(value AS INTEGER) - 21000 AS TEXT) WHERE key = ?")
    .bind(KEYS.testAt)
    .run();
};

describe("GET /api/settings/notifications", () => {
  it("GET on a fresh database: off, nulls, failed 0, binding true; with the plain env binding false", async () => {
    const res = await apiWithEnv<View>(withEmail, "GET", PATH);
    expect(res.status, res.text).toBe(200);
    expect(res.json).toEqual({ binding: true, to: null, from: null, on: false, lastError: null, lastSentAt: null, failed: 0 });

    const plain = await api<View>("GET", PATH);
    expect(plain.status, plain.text).toBe(200);
    expect(plain.json).toEqual({ binding: false, to: null, from: null, on: false, lastError: null, lastSentAt: null, failed: 0 });
  });

  it("counts the failed rows only; saved addresses without the binding are not on", async () => {
    const now = Date.now();
    await env.DB.batch(
      (["failed", "failed", "pending", "sent", "dropped"] as const).map((status, i) =>
        env.DB.prepare("INSERT INTO notifications (dedupe_key, kind, status, created_at, next_try_at) VALUES (?1, 'run', ?2, ?3, ?3)").bind(
          `t:${i}`,
          status,
          now,
        ),
      ),
    );
    expect((await save(TO, FROM)).status).toBe(200);
    const plain = await api<View>("GET", PATH);
    expect(plain.json).toMatchObject({ binding: false, to: TO, from: FROM, on: false, failed: 2 });
    expect((await apiWithEnv<View>(withEmail, "GET", PATH)).json).toMatchObject({ binding: true, on: true, failed: 2 });
  });

  it("counts only the failed rows made since the last email sent (review M3): the count falls once an email goes out", async () => {
    const sentAt = Date.now() - 60_000;
    const failedRow = (key: string, at: number) =>
      env.DB.prepare("INSERT INTO notifications (dedupe_key, kind, status, created_at, next_try_at) VALUES (?1, 'run', 'failed', ?2, ?2)").bind(
        key,
        at,
      );
    // Two before the last email sent, one made in that send's tick, two after it.
    await env.DB.batch([
      failedRow("t:old1", sentAt - 2000),
      failedRow("t:old2", sentAt - 1000),
      failedRow("t:same", sentAt),
      failedRow("t:new1", sentAt + 1000),
      failedRow("t:new2", sentAt + 2000),
    ]);
    expect((await save(TO, FROM)).status).toBe(200);
    // Nothing sent yet: every failed row counts.
    expect((await apiWithEnv<View>(withEmail, "GET", PATH)).json).toMatchObject({ lastSentAt: null, failed: 5 });
    await env.DB.batch(putSettingsStmts(env.DB, { [KEYS.lastSentAt]: String(sentAt) }, sentAt));
    expect((await apiWithEnv<View>(withEmail, "GET", PATH)).json).toMatchObject({ lastSentAt: sentAt, failed: 3 });
    // The setup fixed: an email that goes out (here the test email) brings it back to 0.
    expect((await sendTest()).json).toEqual({ ok: true });
    const after = (await apiWithEnv<View>(withEmail, "GET", PATH)).json;
    expect(after.lastSentAt).toBeGreaterThan(sentAt);
    expect(after.failed).toBe(0);
  });
});

describe("PUT /api/settings/notifications", () => {
  it("PUT saves both, stores the origin and since, audits settings.notifications with no target", async () => {
    const before = Date.now();
    const res = await save(TO, FROM);
    expect(res.status, res.text).toBe(200);
    expect(res.json).toEqual({ binding: true, to: TO, from: FROM, on: true, lastError: null, lastSentAt: null, failed: 0 });
    expect(await setting(KEYS.to)).toBe(TO);
    expect(await setting(KEYS.from)).toBe(FROM);
    expect(await setting(KEYS.origin)).toBe(APP);
    const since = Number(await setting(KEYS.since));
    expect(since).toBeGreaterThanOrEqual(before);
    expect(since).toBeLessThanOrEqual(Date.now());
    expect(await auditOf("settings.notifications")).toEqual([{ actor: ACTOR, target: null }]);
    // Neither saved address in any audit row (the actor is the signed-in person's).
    const rows = JSON.stringify((await env.DB.prepare("SELECT * FROM audit WHERE action LIKE 'settings.notifications%'").all()).results);
    expect(rows).not.toContain(TO);
    expect(rows).not.toContain(FROM);
  });

  it("a second PUT keeps since (and may change the addresses)", async () => {
    expect((await save(TO, FROM)).status).toBe(200);
    await env.DB.prepare("UPDATE app_settings SET value = '1000' WHERE key = ?").bind(KEYS.since).run();
    const res = await save("other@example.com", FROM);
    expect(res.status, res.text).toBe(200);
    expect(res.json.to).toBe("other@example.com");
    expect(await setting(KEYS.since)).toBe("1000");
    expect(await auditOf("settings.notifications")).toHaveLength(2);
  });

  it("PUT with both empty turns off and deletes since; turning on again sets a new since", async () => {
    expect((await save(TO, FROM)).status).toBe(200);
    await env.DB.prepare("UPDATE app_settings SET value = '1000' WHERE key = ?").bind(KEYS.since).run();
    const res = await save("", "");
    expect(res.status, res.text).toBe(200);
    expect(res.json).toEqual({ binding: true, to: null, from: null, on: false, lastError: null, lastSentAt: null, failed: 0 });
    expect(await setting(KEYS.to)).toBeNull();
    expect(await setting(KEYS.from)).toBeNull();
    expect(await setting(KEYS.since)).toBeNull();
    expect(await auditOf("settings.notifications")).toHaveLength(2);

    expect((await save(TO, FROM)).status).toBe(200);
    expect(Number(await setting(KEYS.since))).toBeGreaterThan(1000);
  });

  it("one empty → 400", async () => {
    for (const [to, from] of [
      [TO, ""],
      ["", FROM],
    ] as const) {
      const res = await save(to, from);
      expect(res.status, res.text).toBe(400);
      expect(res.json.error).toEqual({ code: "invalid_notifications", message: "enter both addresses, or clear both" });
    }
    expect(await setting(KEYS.to)).toBeNull();
    expect(await auditOf("settings.notifications")).toEqual([]);
  });

  it("an address that is not one plain address → 400, for To and for From; nothing saved", async () => {
    for (const bad of ["a@b", "a b@c.de", "x@y.z, q@y.z", "Name <x@y.z>", "x@y.z\r\nBcc: q@y.z"]) {
      const to = await save(bad, FROM);
      expect(to.status, bad).toBe(400);
      expect(to.json.error).toEqual({ code: "invalid_notifications", message: "to must be one email address" });
      const from = await save(TO, bad);
      expect(from.status, bad).toBe(400);
      expect(from.json.error).toEqual({ code: "invalid_notifications", message: "from must be one email address" });
    }
    // Not strings, or missing.
    for (const body of [{ to: 1, from: FROM }, { from: FROM }, { to: TO, from: null }]) {
      const res = await apiWithEnv<ApiError>(withEmail, "PUT", PATH, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.json.error.code).toBe("invalid_notifications");
    }
    expect(await setting(KEYS.to)).toBeNull();
    expect(await auditOf("settings.notifications")).toEqual([]);
  });

  it("a stored address the API would refuse (written straight to app_settings) reads as off", async () => {
    expect((await save(TO, FROM)).status).toBe(200);
    expect(await notifyConfig(env.DB)).toMatchObject({ to: TO, from: FROM, origin: APP });
    for (const [key, bad] of [
      [KEYS.to, "x@y.z\r\nBcc: q@example.com"],
      [KEYS.to, "a@b"],
      [KEYS.from, "Name <storagerelay@example.com>"],
      [KEYS.from, "x@y.z, q@y.z"],
    ] as const) {
      await env.DB.batch(putSettingsStmts(env.DB, { [KEYS.to]: TO, [KEYS.from]: FROM, [key]: bad }, Date.now()));
      expect(await notifyConfig(env.DB), bad).toBeNull();
      const view = await apiWithEnv<View>(withEmail, "GET", PATH);
      expect(view.json.on, bad).toBe(false);
      const test = await sendTest();
      expect(test.status, bad).toBe(409);
      expect(test.json.error.code).toBe("notifications_off");
    }
    expect(email.sent).toEqual([]);
  });

  it("a PUT from another origin is refused by the CSRF guard as every write is", async () => {
    for (const headers of [
      { origin: "https://evil.example", "content-type": "application/json" },
      { origin: APP, "content-type": "text/plain" },
    ]) {
      const req = await authedRequest(`${APP}${PATH}`, { method: "PUT", headers, body: JSON.stringify({ to: TO, from: FROM }) });
      const res = await exports.default.fetch(req);
      expect(res.status, JSON.stringify(headers)).toBe(403);
      expect(((await res.json()) as ApiError).error.code).toBe("csrf");
      const test = await exports.default.fetch(await authedRequest(`${APP}${PATH}/test`, { method: "POST", headers, body: "{}" }));
      expect(test.status).toBe(403);
    }
    expect(await setting(KEYS.to)).toBeNull();
  });
});

describe("POST /api/settings/notifications/test", () => {
  it("test before saving → 409 notifications_off", async () => {
    const res = await sendTest();
    expect(res.status, res.text).toBe(409);
    expect(res.json.error).toEqual({ code: "notifications_off", message: "enter and save both addresses first" });
    expect(email.sent).toEqual([]);
    expect(await setting(KEYS.testAt)).toBeNull();
  });

  it("test sends one email to To from From with the test subject and a body that holds the saved origin", async () => {
    expect((await save(TO, FROM)).status).toBe(200);
    const res = await sendTest();
    expect(res.status, res.text).toBe(200);
    expect(res.json).toEqual({ ok: true });
    expect(email.sent).toHaveLength(1);
    const [sent] = email.sent;
    expect(sent).toMatchObject({ to: TO, from: FROM, subject: "StorageRelay: test email" });
    expect(sent?.text).toContain(`Open the app: ${APP}/`);
    expect(sent?.text).toContain(`${APP}/settings#notifications`);
    expect(await auditOf("settings.notifications_test")).toEqual([{ actor: ACTOR, target: null }]);
    const view = await apiWithEnv<View>(withEmail, "GET", PATH);
    expect(view.json.lastSentAt).toEqual(expect.any(Number));
    expect(view.json.lastError).toBeNull();
  });

  it("a second test within 20 s → 429 and nothing sent", async () => {
    expect((await save(TO, FROM)).status).toBe(200);
    expect((await sendTest()).json).toEqual({ ok: true });
    const again = await sendTest();
    expect(again.status, again.text).toBe(429);
    expect(again.json.error.code).toBe("too_soon");
    expect(email.sent).toHaveLength(1);
    expect(await auditOf("settings.notifications_test")).toHaveLength(1);

    await allowNextTest();
    expect((await sendTest()).json).toEqual({ ok: true });
    expect(email.sent).toHaveLength(2);
  });

  it("a refused send answers ok false with the code and GET then shows lastError (no message anywhere)", async () => {
    expect((await save(TO, FROM)).status).toBe(200);
    email.failWith("E_RECIPIENT_NOT_ALLOWED");
    const before = Date.now();
    const res = await sendTest();
    expect(res.status, res.text).toBe(200);
    expect(res.json).toEqual({ ok: false, code: "E_RECIPIENT_NOT_ALLOWED" });
    const view = await apiWithEnv<View>(withEmail, "GET", PATH);
    expect(view.json.lastError?.code).toBe("E_RECIPIENT_NOT_ALLOWED");
    expect(view.json.lastError?.at).toBeGreaterThanOrEqual(before);
    expect(view.json.lastSentAt).toBeNull();
    expect(res.text).not.toContain(FAKE_EMAIL_SECRET_MESSAGE);
    const settings = (await env.DB.prepare("SELECT * FROM app_settings").all()).results;
    expect(JSON.stringify(settings)).not.toContain("secret");
  });

  it("a successful test clears lastError", async () => {
    expect((await save(TO, FROM)).status).toBe(200);
    email.failWith("E_SENDER_NOT_VERIFIED");
    expect((await sendTest()).json).toEqual({ ok: false, code: "E_SENDER_NOT_VERIFIED" });
    expect((await apiWithEnv<View>(withEmail, "GET", PATH)).json.lastError?.code).toBe("E_SENDER_NOT_VERIFIED");

    await allowNextTest();
    email.failWith(null);
    expect((await sendTest()).json).toEqual({ ok: true });
    const view = await apiWithEnv<View>(withEmail, "GET", PATH);
    expect(view.json.lastError).toBeNull();
    expect(view.json.lastSentAt).toEqual(expect.any(Number));
  });

  it("a PUT clears lastError", async () => {
    expect((await save(TO, FROM)).status).toBe(200);
    email.failWith("E_RECIPIENT_NOT_ALLOWED");
    expect((await sendTest()).json.ok).toBe(false);
    expect((await save(TO, FROM)).json.lastError).toBeNull();
  });

  it("without the binding: ok false, binding_missing; stamped and audited, but the last error is left as it was", async () => {
    expect((await save(TO, FROM)).status).toBe(200);
    const res = await sendTest(env);
    expect(res.status, res.text).toBe(200);
    expect(res.json).toEqual({ ok: false, code: "binding_missing" });
    // Not stored: the card shows the missing binding from `binding: false` (Task 4's sender too).
    expect((await api<View>("GET", PATH)).json.lastError).toBeNull();
    expect(await setting(KEYS.lastError)).toBeNull();
    expect(await setting(KEYS.testAt)).not.toBeNull();
    expect(await auditOf("settings.notifications_test")).toHaveLength(1);

    // An earlier refusal stays as it was.
    await allowNextTest();
    email.failWith("E_SENDER_NOT_VERIFIED");
    expect((await sendTest()).json).toEqual({ ok: false, code: "E_SENDER_NOT_VERIFIED" });
    const stored = await setting(KEYS.lastError);
    expect(stored).not.toBeNull();
    await allowNextTest();
    expect((await sendTest(env)).json).toEqual({ ok: false, code: "binding_missing" });
    expect(await setting(KEYS.lastError)).toBe(stored);
    expect(await auditOf("settings.notifications_test")).toHaveLength(3);
  });

  it("two tests at once: one is sent (200), the other is too soon (429); one email, one audit row", async () => {
    expect((await save(TO, FROM)).status).toBe(200);
    const results = await Promise.all([sendTest(), sendTest()]);
    expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 429]);
    const sent = results.find((r) => r.status === 200);
    expect(sent?.json).toEqual({ ok: true });
    expect(results.find((r) => r.status === 429)?.json.error.code).toBe("too_soon");
    expect(email.sent).toHaveLength(1);
    expect(await auditOf("settings.notifications_test")).toHaveLength(1);
  });

  it("a runtime that refuses the call (TypeError) → E_ARGUMENT", async () => {
    expect((await save(TO, FROM)).status).toBe(200);
    email.failWith("TypeError");
    expect((await sendTest()).json).toEqual({ ok: false, code: "E_ARGUMENT" });
  });
});
