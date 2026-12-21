import { describe, expect, it } from "vitest";
import { isAddress } from "../../shared/email-address.js";
import { BINDING_MISSING_HINT, failedText, notifyStatus, sendErrorHint, validateNotify } from "../../web/src/notify-form.js";

describe("isAddress (shared by the Worker and the form)", () => {
  it("one plain address", () => {
    for (const ok of ["you@example.com", "a@b.co", "first.last+tag@mail.example.com", "x_y-z@sub-domain.example.org", "o'neil@example.com"]) {
      expect(isAddress(ok), ok).toBe(true);
    }
  });

  it("anything else", () => {
    for (const bad of [
      "",
      "a@",
      "@b.c",
      "a@b",
      "a b@c.de",
      "x@y.z, q@y.z",
      "x@y.z;q@y.z",
      "Name <x@y.z>",
      "<x@y.z>",
      "x@y.z\r\nBcc: q@y.z",
      "x@y.z\n",
      "a@@b.c",
      "a@b@c.d",
      "a@.b.c",
      "a@b.c.",
      "a@b..c",
      "a@-b.c",
      "a@b.c-",
      "a@b-.c",
      '"a"@b.c',
      "a(comment)@b.c",
      "a@[1.2.3.4]",
      "a\\b@c.d",
      "a:b@c.d",
      "jö@example.com",
      `${"a".repeat(250)}@b.cd`,
    ]) {
      expect(isAddress(bad), JSON.stringify(bad)).toBe(false);
    }
    // 254 characters is the most.
    expect(isAddress(`${"a".repeat(248)}@b.cde`)).toBe(true);
  });
});

describe("validateNotify", () => {
  it("both empty is valid (notifications off); both set and plain is valid; values are checked trimmed", () => {
    expect(validateNotify("", "")).toEqual({});
    expect(validateNotify("  ", " ")).toEqual({});
    expect(validateNotify("you@example.com", "storagerelay@example.com")).toEqual({});
    expect(validateNotify(" you@example.com ", "storagerelay@example.com\t")).toEqual({});
  });

  it("one empty: that field says to enter both or clear both", () => {
    expect(validateNotify("you@example.com", "")).toEqual({ from: "Enter both addresses, or clear both" });
    expect(validateNotify("", "storagerelay@example.com")).toEqual({ to: "Enter both addresses, or clear both" });
    // The other field is still checked.
    expect(validateNotify("", "not an address")).toEqual({
      to: "Enter both addresses, or clear both",
      from: "From must be one email address",
    });
  });

  it("an address that is not one plain address, on each field", () => {
    for (const bad of ["a@b", "a b@c.de", "x@y.z, q@y.z", "Name <x@y.z>", "x@y.z\r\nBcc: q@y.z"]) {
      expect(validateNotify(bad, "storagerelay@example.com"), bad).toEqual({ to: "To must be one email address" });
      expect(validateNotify("you@example.com", bad), bad).toEqual({ from: "From must be one email address" });
      expect(validateNotify(bad, bad), bad).toEqual({ to: "To must be one email address", from: "From must be one email address" });
    }
  });
});

describe("notifyStatus and failedText", () => {
  it("the status line: the missing binding first, else On or Off", () => {
    expect(notifyStatus({ binding: false, on: false })).toBe(BINDING_MISSING_HINT);
    expect(notifyStatus({ binding: true, on: false })).toBe("Off");
    expect(notifyStatus({ binding: true, on: true })).toBe("On");
  });

  it("the failed count, only above 0", () => {
    expect(failedText(0)).toBeNull();
    expect(failedText(1)).toBe("1 email could not be sent");
    expect(failedText(3)).toBe("3 emails could not be sent");
  });
});

describe("sendErrorHint", () => {
  it("each row of the hint table", () => {
    expect(sendErrorHint("binding_missing")).toBe(
      'This Worker has no email binding. Add the send_email line to wrangler.jsonc and deploy again (see "Set it up" in docs/notifications.md).',
    );
    expect(BINDING_MISSING_HINT).toBe(sendErrorHint("binding_missing"));
    expect(sendErrorHint("E_RECIPIENT_NOT_ALLOWED")).toBe(
      "Cloudflare refused the To address. Confirm it under Email Routing → Destination addresses, or onboard the From address's domain under Email Sending to send to any address.",
    );
    expect(sendErrorHint("E_RECIPIENT_PLAN_RESTRICTED")).toBe(
      "Cloudflare refused the To address. On the Workers Free plan, email goes only to addresses confirmed under Email Routing → Destination addresses.",
    );
    for (const code of ["E_SENDER_NOT_VERIFIED", "E_SENDER_DOMAIN_NOT_AVAILABLE", "E_SENDER_DOMAIN_NOT_CONFIGURED"]) {
      expect(sendErrorHint(code), code).toBe(
        "Cloudflare refused the From address. It must be on a domain of this account with Email Routing turned on or onboarded under Email Sending.",
      );
    }
    expect(sendErrorHint("E_EMAIL_SENDING_NOT_READY")).toBe("Cloudflare is still setting up the domain. Try again in a few minutes.");
    for (const code of ["E_RATE_LIMIT_EXCEEDED", "E_DAILY_LIMIT_EXCEEDED"]) {
      expect(sendErrorHint(code), code).toBe("Cloudflare's sending limit was reached. The email is tried again later.");
    }
    for (const code of ["E_INTERNAL_SERVER_ERROR", "E_DELIVERY_FAILED", "E_ARGUMENT", "E_UNKNOWN"]) {
      expect(sendErrorHint(code), code).toBe(`Cloudflare could not send the email (${code}).`);
    }
  });
});
