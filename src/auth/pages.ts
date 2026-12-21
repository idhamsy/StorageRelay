// Static HTML for requests that do not get through Cloudflare Access. No configured value ever
// goes into these pages, and only one value from the request does: the verified Access token's
// email on the "Not allowed" page (the visitor's own), trimmed, cut and HTML-escaped. The
// "Setup required" page may say how many entries ALLOWED_EMAILS holds (a number the parser
// counted, when it is more than one), never which. The CSP forbids inline style and script, so
// they are plain markup styled by one same-origin stylesheet, /setup.css (web/public), the only
// file the Worker answers before the Access check (src/auth/access.ts).

import { type AllowedEmailsProblem, MAX_EMAIL_LENGTH } from "./allowed-emails.js";

/**
 * Whether one required var or secret is set. Only the fixed names below are ever listed. A set
 * but malformed ALLOWED_EMAILS carries its `problem` (and, for two or more entries, their
 * `count`); an entry of it is never shown.
 */
export interface SetupCheck {
  name: "ACCESS_TEAM_DOMAIN" | "ACCESS_AUD" | "ALLOWED_EMAILS" | "MASTER_KEY" | "APP_SECRET";
  ok: boolean;
  problem?: Exclude<AllowedEmailsProblem, "missing">;
  /** Only with `more_than_one`: how many entries, never one of them. */
  count?: number;
}

const HINTS: Record<SetupCheck["name"], string> = {
  ACCESS_TEAM_DOMAIN: "variable: your Zero Trust team domain, like myteam.cloudflareaccess.com (no https://, no path)",
  ACCESS_AUD: "variable: the Application Audience (AUD) tag of the Access application",
  ALLOWED_EMAILS:
    "variable: the one email address that may use this app (a whole address: no wildcards, no domains, no second address)",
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
  return page(
    "StorageRelay: setup required",
    `<h1>Setup required</h1>
<p>StorageRelay stays closed until Cloudflare Access protects it, the one address that may use it is set, and its secrets are set.
Nothing but this page and its stylesheet is reachable until then.</p>
<h2>Configuration</h2>
<ul>
${rows}
</ul>
<h2>Protect it with Cloudflare Access</h2>
<ol>
<li>In the Cloudflare dashboard, open <strong>Workers &amp; Pages</strong> and select this Worker. (If Zero
Trust is not set up on your account yet, the dashboard first walks you through it; the free plan is enough.)</li>
<li>Open the <strong>Access</strong> tab and click <strong>Protect this Worker behind Access</strong>.</li>
<li>Choose <strong>All traffic</strong>. Not &quot;Previews only&quot;: that leaves the app itself without Access,
so it refuses every request.</li>
<li>Under <strong>Authentication policy</strong>, choose <strong>Cloudflare account</strong> (fine while you are
the only member of your Cloudflare account), then click <strong>Apply Access</strong>. Never choose
<strong>Email domain</strong> with a public mail domain such as gmail.com or outlook.com: it lets in everyone
with an address there.</li>
<li>Before you set the app's variables, narrow the policy to your own address: open the new application in
<strong>Zero Trust &gt; Access &gt; Applications</strong>, edit its policy so that it includes only
<strong>Emails</strong> &gt; your email address (remove the Cloudflare account rule), and save.</li>
<li>On that application's overview in <strong>Zero Trust &gt; Access &gt; Applications</strong>, copy the
<strong>Application Audience (AUD) Tag</strong>.</li>
<li>Find your <strong>team domain</strong> in <strong>Zero Trust &gt; Settings</strong> (Team name and domain).
It looks like myteam.cloudflareaccess.com.</li>
<li>Back in the Worker, open <strong>Settings &gt; Variables and Secrets</strong> and add three variables of type
<strong>Text</strong>: <code>ACCESS_TEAM_DOMAIN</code>, the team domain without https:// and without a path;
<code>ACCESS_AUD</code>, the AUD tag; and <code>ALLOWED_EMAILS</code>, the one email address that may use this app
(yours). Only that address gets in, whatever the Access policy allows. Click <strong>Deploy</strong>
to apply them. If <code>MASTER_KEY</code> or <code>APP_SECRET</code> is missing, add it as a secret
(<code>wrangler secret put MASTER_KEY</code>).</li>
<li>Open this page again in a private browser window. Access asks you to sign in, and then the app's
<strong>Setup</strong> checklist appears.</li>
</ol>
<p>Protecting the Worker this way covers every address that serves it: its workers.dev address, routes,
custom domains and previews, under one AUD tag. Do not create a separate Access application for one of those
hostnames: it takes precedence and has a different AUD tag, so the app would answer &quot;Sign-in required&quot;
there.</p>`,
  );
}

/** The 401 page for a missing, expired or otherwise invalid Access token. */
export function accessDeniedPage(): string {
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
<p>If this deployment is yours, check the address in <code>ALLOWED_EMAILS</code> (the Worker's Variables and Secrets): it holds exactly one.
To use another account, <a href="/cdn-cgi/access/logout">sign out</a> and sign in again.</p>`,
  );
}
