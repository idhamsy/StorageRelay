import { describe, expect, it } from "vitest";
import { NOTIFICATIONS_ANCHOR } from "../../web/src/components/NotificationsCard.js";
import { parseRoute } from "../../web/src/router.js";

/** The Settings page's source, as text (inlined by Vite at test time). */
const settings = Object.values(
  import.meta.glob("../../web/src/pages/Settings.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>,
)[0];
/** The shared documentation links (links.ts), as text. */
const links = Object.values(
  import.meta.glob("../../web/src/links.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>,
)[0];
/** The Run page's source, as text. */
const runPage = Object.values(
  import.meta.glob("../../web/src/pages/Run.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>,
)[0];

describe("Settings documentation links", () => {
  it("Settings links the security policy in the repository's docs", () => {
    expect(settings).toBeDefined();
    const source = settings ?? "";
    expect(links ?? "").toContain('export const REPO = "https://github.com/idhamsy/StorageRelay";');
    expect(source).toContain('import { REPO } from "../links.js";');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the expected text is a line of source code that holds a template literal
    expect(source).toContain("const SECURITY_DOC = `${REPO}/blob/main/docs/SECURITY.md`;");
    // Same attributes as the other documentation links (a new tab, no opener, no referrer).
    expect(source).toMatch(
      /<a href=\{SECURITY_DOC\} target="_blank" rel="noopener noreferrer">\s*Security policy and how to report a vulnerability\s*<\/a>/,
    );
    expect(source).toMatch(/<a href=\{FORMAT_DOC\} target="_blank" rel="noopener noreferrer">/);
  });

  it("the Run page links the Limits guide's section that explains the item messages", () => {
    expect(links ?? "").toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the expected text is a line of source code that holds a template literal
      "export const ITEM_MESSAGES_DOC = `${REPO}/blob/main/docs/limits.md#names-and-files-the-app-cannot-copy`;",
    );
    const source = runPage ?? "";
    expect(source).toContain('import { ITEM_MESSAGES_DOC } from "../links.js";');
    expect(source).toMatch(
      /What these messages mean:\{" "\}\s*<a href=\{ITEM_MESSAGES_DOC\} target="_blank" rel="noopener noreferrer">\s*Limits guide → Names and files the app cannot copy\s*<\/a>/,
    );
  });

  it("Settings links the recovery guide", () => {
    const source = settings ?? "";
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the expected text is a line of source code that holds a template literal
    expect(source).toContain("const RECOVERY_GUIDE = `${REPO}/blob/main/docs/recovery.md`;");
    expect(source).toMatch(/<a href=\{RECOVERY_GUIDE\} target="_blank" rel="noopener noreferrer">\s*Recovery guide\s*<\/a>/);
  });
});

/** The notification card's source, as text. */
const notificationsCard = Object.values(
  import.meta.glob("../../web/src/components/NotificationsCard.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>,
)[0];

// Gate B of the Dropbox plan, FINDING 11: every email's footer links to
// <origin>/settings#notifications (src/notify/texts.ts footer, pinned in test/worker/notify).
describe("the emails' link to Settings → Notifications", () => {
  it("the notification card carries the anchor the emails link to", () => {
    expect(NOTIFICATIONS_ANCHOR).toBe("notifications");
    expect(notificationsCard ?? "").toMatch(/<section id=\{NOTIFICATIONS_ANCHOR\} aria-labelledby=\{titleId\} className="editor-card">/);
  });

  it("the router takes /settings#notifications to Settings: the fragment is not part of the path", () => {
    const url = new URL("https://app.example.com/settings#notifications");
    expect(url.pathname).toBe("/settings");
    expect(parseRoute(url.pathname)).toEqual({ page: "settings" });
  });

  it("Settings scrolls to the card once it is on the page (it renders after the settings load, too late for the browser's own jump)", () => {
    const source = settings ?? "";
    expect(source).toContain('import { NOTIFICATIONS_ANCHOR, NotificationsCard } from "../components/NotificationsCard.js";');
    expect(source).toMatch(/location\.hash !== `#\$\{NOTIFICATIONS_ANCHOR\}`/);
    expect(source).toContain("const card = document.getElementById(NOTIFICATIONS_ANCHOR);");
    expect(source).toContain("card?.scrollIntoView();");
  });

  // Review of 2a61807, M5: the jump scrolled but left the focus at the top of the page, so a
  // keyboard or screen-reader user arriving from the email started there.
  it("the jump moves the focus to the card's heading, which can take it", () => {
    const source = settings ?? "";
    expect(source).toContain('card?.querySelector<HTMLElement>("h2")?.focus({ preventScroll: true });');
    expect(notificationsCard ?? "").toMatch(/<h2 id=\{titleId\} tabIndex=\{-1\} className="editor-card-title">\s*Notifications\s*<\/h2>/);
  });
});
