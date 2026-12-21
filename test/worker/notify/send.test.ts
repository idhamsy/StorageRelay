// src/notify/send.ts sendEmail (plan Task 3): what reaches the binding, and how a refusal becomes a
// code without the error's message; src/notify/texts.ts renderTest.
import { afterEach, describe, expect, it, vi } from "vitest";
import { sendEmail } from "../../../src/notify/send.js";
import { FOOTER, footer, renderTest } from "../../../src/notify/texts.js";
import { FAKE_EMAIL_SECRET_MESSAGE, fakeEmail } from "../../fakes/fake-email.js";

const CFG = { to: "you@example.com", from: "storagerelay@example.com" };
const EMAIL = { subject: "StorageRelay: subject", text: "Body." };

afterEach(() => {
  vi.restoreAllMocks();
});

/** A binding whose send rejects with `err`. */
const rejecting = (err: unknown) => ({ send: () => Promise.reject(err) });

describe("sendEmail", () => {
  it("sends to, from, subject and text to the binding", async () => {
    const email = fakeEmail();
    expect(await sendEmail({ EMAIL: email }, CFG, EMAIL)).toEqual({ ok: true });
    expect(email.sent).toEqual([{ to: CFG.to, from: CFG.from, subject: EMAIL.subject, text: EMAIL.text }]);
  });

  it("no binding → binding_missing", async () => {
    expect(await sendEmail({}, CFG, EMAIL)).toEqual({ ok: false, code: "binding_missing" });
  });

  it("an Error with code E_RECIPIENT_NOT_ALLOWED → that code", async () => {
    const email = fakeEmail();
    email.failWith("E_RECIPIENT_NOT_ALLOWED");
    expect(await sendEmail({ EMAIL: email }, CFG, EMAIL)).toEqual({ ok: false, code: "E_RECIPIENT_NOT_ALLOWED" });
    expect(email.sent).toEqual([]);
  });

  it("a code with a digit, E_SMTP_550, is kept", async () => {
    const email = fakeEmail();
    email.failWith("E_SMTP_550");
    expect(await sendEmail({ EMAIL: email }, CFG, EMAIL)).toEqual({ ok: false, code: "E_SMTP_550" });
  });

  it("a code that is not E_… → E_UNKNOWN", async () => {
    for (const code of ["ERR_X", "e_lower", "E_", "E_has space", `E_${"A".repeat(61)}`, "E_X\nBcc: q@example.com"]) {
      const email = fakeEmail();
      email.failWith(code);
      expect(await sendEmail({ EMAIL: email }, CFG, EMAIL), code).toEqual({ ok: false, code: "E_UNKNOWN" });
    }
    // Not an Error at all, or an Error with a code that is not a string.
    expect(await sendEmail({ EMAIL: rejecting("E_STRING") }, CFG, EMAIL)).toEqual({ ok: false, code: "E_UNKNOWN" });
    expect(await sendEmail({ EMAIL: rejecting({ code: "E_PLAIN_OBJECT" }) }, CFG, EMAIL)).toEqual({ ok: false, code: "E_UNKNOWN" });
    expect(await sendEmail({ EMAIL: rejecting(Object.assign(new Error("x"), { code: 550 })) }, CFG, EMAIL)).toEqual({
      ok: false,
      code: "E_UNKNOWN",
    });
  });

  it("a TypeError → E_ARGUMENT, also when send throws before returning a promise", async () => {
    const email = fakeEmail();
    email.failWith("TypeError");
    expect(await sendEmail({ EMAIL: email }, CFG, EMAIL)).toEqual({ ok: false, code: "E_ARGUMENT" });
    const throwing = {
      send: () => {
        throw new TypeError("bad argument");
      },
    };
    expect(await sendEmail({ EMAIL: throwing }, CFG, EMAIL)).toEqual({ ok: false, code: "E_ARGUMENT" });
  });

  it("the result never holds the error's message, and nothing is logged", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    for (const code of ["E_RECIPIENT_NOT_ALLOWED", "NOT_A_CODE", "TypeError"]) {
      const email = fakeEmail();
      email.failWith(code);
      const result = await sendEmail({ EMAIL: email }, CFG, EMAIL);
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain("secret");
      expect(JSON.stringify(result)).not.toContain(FAKE_EMAIL_SECRET_MESSAGE);
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

describe("renderTest", () => {
  // Review of 2a61807, M6: with the footer's link to /settings#notifications, the first link
  // opens the app itself, so the email does not hold two near-identical links to Settings.
  it("the test email: its subject, and three paragraphs with the link to the app and the footer", () => {
    expect(renderTest("https://app.example.com")).toEqual({
      subject: "StorageRelay: test email",
      text: [
        "This is a test email from StorageRelay.",
        "If you can read it, notifications work. Open the app: https://app.example.com/",
        footer("https://app.example.com"),
      ].join("\n\n"),
    });
    expect(renderTest("https://app.example.com").text.match(/https:\/\/app\.example\.com\/settings/g)).toHaveLength(1);
    expect(FOOTER).toBe("You get this email because notifications are on in StorageRelay (Settings → Notifications).");
    expect(footer("https://app.example.com")).toBe(`${FOOTER}\nChange them: https://app.example.com/settings#notifications`);
  });
});
