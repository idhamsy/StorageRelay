/**
 * The closed instance (no Access vars, no secrets, no dev bypass): every page is the 503 setup
 * page, styled by /setup.css under the unchanged CSP (pre-release Task 2), and the API answers
 * 503 too. CSP violations are collected from the console and from `securitypolicyviolation`.
 */
import { type Browser, expect, type Page, test } from "@playwright/test";
import { readState } from "./state.js";

/** The body's computed font family: the stylesheet's, never the browser's default serif. */
async function expectStyledFont(page: Page): Promise<void> {
  const fontFamily = await page.evaluate(() => getComputedStyle(document.body).fontFamily);
  expect(fontFamily).toContain("system-ui");
  expect(fontFamily).not.toMatch(/^\s*"?(Times|serif)/i);
}

/** A context in `colorScheme`, with every CSP violation it reports pushed to `violations`. */
async function openPage(browser: Browser, colorScheme: "light" | "dark", violations: string[]): Promise<Page> {
  const context = await browser.newContext({ colorScheme });
  await context.exposeBinding("__e2eCspViolation", (_source, text: string) => {
    violations.push(`${colorScheme}: ${text}`);
  });
  await context.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => {
      const report = (window as unknown as { __e2eCspViolation?: (text: string) => void }).__e2eCspViolation;
      report?.(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  context.on("console", (msg) => {
    if (/Content[- ]Security[- ]Policy/i.test(msg.text())) violations.push(`${colorScheme}: ${msg.text()}`);
  });
  return context.newPage();
}

/** The body's computed background as [r, g, b]; it must be opaque (a transparent body would pass any channel check). */
async function background(page: Page): Promise<number[]> {
  const color = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  // Chromium writes an opaque colour as rgb(…) and anything with alpha below 1 as rgba(…).
  expect(color, "an opaque body background").toMatch(/^rgb\(/);
  const rgb = (color.match(/\d+(\.\d+)?/g) ?? []).slice(0, 3).map(Number);
  expect(rgb, `background ${color}`).toHaveLength(3);
  return rgb;
}

test("the closed instance shows the styled setup page and nothing else", async ({ browser }) => {
  const { closedUrl } = readState();
  const violations: string[] = [];

  const page = await openPage(browser, "light", violations);
  const response = await page.goto(`${closedUrl}/`);
  expect(response?.status()).toBe(503);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Setup required");

  // Styled: not the browser's default serif, and a column with a maximum width.
  await expectStyledFont(page);
  expect(await page.evaluate(() => getComputedStyle(document.body).maxWidth)).not.toBe("none");
  for (const channel of await background(page)) expect(channel).toBeGreaterThan(200);

  const css = await page.request.get(`${closedUrl}/setup.css`);
  expect(css.status()).toBe(200);
  expect(css.headers()["content-type"]).toMatch(/^text\/css/);

  // Nothing else: another page is the same setup page, and the API answers 503.
  const other = await page.request.get(`${closedUrl}/jobs`);
  expect(other.status()).toBe(503);
  expect(await other.text()).toContain("Setup required");
  const health = await page.request.get(`${closedUrl}/api/health`);
  expect(health.status()).toBe(503);

  // The dark theme of the same stylesheet.
  const dark = await openPage(browser, "dark", violations);
  const darkResponse = await dark.goto(`${closedUrl}/`);
  expect(darkResponse?.status()).toBe(503);
  await expect(dark.getByRole("heading", { level: 1 })).toHaveText("Setup required");
  await expectStyledFont(dark);
  for (const channel of await background(dark)) expect(channel).toBeLessThan(64);

  await page.context().close();
  await dark.context().close();
  expect(violations, "CSP violations").toEqual([]);
});
