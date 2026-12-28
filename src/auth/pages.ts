// Static HTML for requests that do not get through Cloudflare Access. No configured value ever
// goes into these pages, and only one value from the request does: the signed-in
// person's email on the "Not allowed" page (the visitor's own), trimmed, cut and HTML-escaped. The
// "Setup required" page may say how many entries ALLOWED_EMAILS holds (a number the parser
// counted, when it is more than one), never which. The CSP forbids inline style and script, so
// they are plain markup styled by one same-origin stylesheet, /setup.css (web/public), the only
// file of the web UI the Worker answers before the Access check (src/auth/access.ts).

import { type AllowedEmailsProblem, MAX_EMAIL_LENGTH } from "./allowed-emails.js";

/**
 * Whether one required var or secret is set or, for `ACCESS` (listed instead of the two Access
 * variables when neither is set), whether Cloudflare Access let this request through. Only the
 * fixed names below are ever listed. A set
 * but malformed ALLOWED_EMAILS carries its `problem` (and, for two or more entries, their
 * `count`); an entry of it is never shown.
 */
export interface SetupCheck {
  name: "ACCESS" | "ACCESS_TEAM_DOMAIN" | "ACCESS_AUD" | "ALLOWED_EMAILS" | "MASTER_KEY" | "APP_SECRET";
  ok: boolean;
  problem?: Exclude<AllowedEmailsProblem, "missing">;
  /** Only with `more_than_one`: how many entries, never one of them. */
  count?: number;
}

const HINTS: Record<Exclude<SetupCheck["name"], "ACCESS">, string> = {
  ACCESS_TEAM_DOMAIN: "variable: your Zero Trust team domain, like myteam.cloudflareaccess.com (no https://, no path)",
  ACCESS_AUD: "variable: the Application Audience (AUD) tag of the Access application",
  ALLOWED_EMAILS:
    "secret or variable: the one email address that may use this app, the address you sign in to Cloudflare with (a whole address: no wildcards, no domains, no second address)",
  MASTER_KEY: "secret: base64 of 32 random bytes (openssl rand -base64 32); keep a copy, it decrypts your backups",
  APP_SECRET: "secret: base64 of 32 random bytes (openssl rand -base64 32)",
};

/**
 * What is wrong with a set ALLOWED_EMAILS, in fixed words: an entry itself is never shown.
 * `more_than_one` is not here: its text carries the count (`moreThanOneText`).
 */
const PROBLEMS: Record<Exclude<NonNullable<SetupCheck["problem"]>, "more_than_one">, string> = {
  empty_item: "there is an empty entry, remove the extra comma",
  wildcard: "an entry contains *, write the whole address instead",
  space:
    "an entry has a space, a line break or an invisible character inside; the variable holds one address and nothing else",
  not_an_address: "an entry is not a whole email address (name@domain); a domain alone is not accepted",
  too_long: "an entry is longer than 254 characters",
};

/** The `more_than_one` text: the number of entries (a safe integer the parser counted), nothing else. */
function moreThanOneText(count: number | undefined): string {
  const lists =
    count !== undefined && Number.isSafeInteger(count)
      ? `it lists ${String(count)} addresses`
      : "it lists more than one address";
  return `${lists}, and this app has exactly one user: keep one address and remove the others`;
}

/** Platform mode's refusal, on the 401 page and in the API's answer (owner-approved 2026-12-22; Bypass sentence 2026-12-28). */
export const NO_PERSON =
  "Cloudflare Access did not confirm a signed-in person with an email address. Reload the page to sign in again. If you are not asked to sign in, remove any Bypass rule for this app.";

/** The five characters that matter in HTML text and attribute values. */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function setupRow(c: SetupCheck): string {
  if (c.name === "ACCESS") {
    return c.ok
      ? "<li>✓ Cloudflare Access is on for this address</li>"
      : "<li>✗ Cloudflare Access is not on for this address (turn it on with the scope <strong>All traffic</strong>: steps below)</li>";
  }
  let state = c.ok ? "set" : "missing";
  if (c.problem === "more_than_one") state = `not valid: ${moreThanOneText(c.count)}`;
  else if (c.problem !== undefined) state = `not valid: ${PROBLEMS[c.problem]}`;
  return `<li>${c.ok ? "✓" : "✗"} <code>${c.name}</code> ${state} (${HINTS[c.name]})</li>`;
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<link rel="stylesheet" href="/setup.css">
</head>
<body>
${body}
</body>
</html>
`;
}

/** The 503 page shown while Access or the secrets are not configured (spec §7, §10 step 3). */
export function setupPage(checks: readonly SetupCheck[]): string {
  const rows = checks.map(setupRow).join("\n");
  // The two Access variables are listed only while one of them is set: a ✗ on either is a half or
  // malformed pair.
  const brokenPair = checks.some((c) => (c.name === "ACCESS_TEAM_DOMAIN" || c.name === "ACCESS_AUD") && !c.ok);
  const pairNote = brokenPair
    ? "\n<p><code>ACCESS_TEAM_DOMAIN</code> and <code>ACCESS_AUD</code> are optional and go together: set both or delete both.</p>"
    : "";
  return page(
    "StorageRelay: setup required",
    `<h1>Setup required</h1>
<p>StorageRelay stays closed until Cloudflare Access protects it, the one address that may use it is set, and its secrets are set.
Nothing but this page and its stylesheet is reachable until then.</p>
<h2>Configuration</h2>
<ul>
${rows}
</ul>${pairNote}
<h2>Turn on Cloudflare Access</h2>
<ol>
<li>In the Cloudflare dashboard, open <strong>Workers &amp; Pages</strong> and select this Worker. (If Zero
Trust is not set up on your account yet, the dashboard first walks you through it; the free plan is enough.)</li>
<li>Open the <strong>Security</strong> tab and click <strong>Enable access</strong>.</li>
<li>In <strong>Manage Worker access</strong>, set <strong>Scope</strong> to <strong>All traffic</strong>. Not
&quot;Previews only&quot;: that leaves the app itself without Access, so it stays on this page.</li>
<li>Under <strong>Authentication policy</strong>, choose <strong>Cloudflare account</strong>, then click
<strong>Apply Access</strong>. Never choose <strong>Email domain</strong> with a public mail domain such as
gmail.com or outlook.com: it lets in everyone with an address there.</li>
<li>If <code>ALLOWED_EMAILS</code> is missing above: open <strong>Settings &gt; Variables and Secrets</strong>,
add a secret named <code>ALLOWED_EMAILS</code> with the email address you sign in to Cloudflare with, and click
<strong>Deploy</strong>. Only that address gets in, whatever the Access policy allows. If
<code>MASTER_KEY</code> or <code>APP_SECRET</code> is missing, add it as a secret too.</li>
<li>Open this page again in a private browser window. Access asks you to sign in, and then the app's
<strong>Setup</strong> checklist appears.</li>
</ol>
<p>Access turned on this way covers every address that serves this Worker: its workers.dev address, routes
and custom domains.</p>`,
  );
}

/**
 * The 401 page. In token mode: a missing, expired or otherwise invalid Access token. In platform
 * mode: Access let the request through, but Cloudflare named no person with an email address.
 */
export function accessDeniedPage(mode: "token" | "platform" = "token"): string {
  if (mode === "platform") {
    return page(
      "StorageRelay: sign-in required",
      `<h1>Sign-in required</h1>
<p>${NO_PERSON}</p>`,
    );
  }
  return page(
    "StorageRelay: sign-in required",
    `<h1>Sign-in required</h1>
<p>This app only answers requests that carry a valid Cloudflare Access token. Your session may
have expired: reload the page to sign in through Cloudflare Access again.</p>
<p>If this keeps happening, check that the Access application in front of this Worker uses the
audience (AUD) tag set in <code>ACCESS_AUD</code>.</p>`,
  );
}

/**
 * The 403 page for a valid Access sign-in whose email is not the one address in ALLOWED_EMAILS.
 * It shows that email (the visitor's own: trimmed, cut to MAX_EMAIL_LENGTH characters with …
 * appended when cut, HTML-escaped), says the app has one user, and links to sign out. The
 * configured address is never shown.
 */
export function notAllowedPage(email: string): string {
  const trimmed = email.trim();
  const shown = trimmed.length > MAX_EMAIL_LENGTH ? `${trimmed.slice(0, MAX_EMAIL_LENGTH)}…` : trimmed;
  return page(
    "StorageRelay: not allowed",
    `<h1>Not allowed</h1>
<p>You are signed in as <strong>${escapeHtml(shown)}</strong>. This app has one user, and it is not that address.</p>
<p>If this deployment is yours, check the address in <code>ALLOWED_EMAILS</code> (the Worker's Variables and Secrets): it holds exactly one, the
address you sign in with. To use another account, <a href="/cdn-cgi/access/logout">sign out</a> and sign in again.</p>`,
  );
}
