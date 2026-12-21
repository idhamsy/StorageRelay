/**
 * Where each section of the old, long README went (docs-map.test.ts), and every documentation link
 * a released version of the app or the CLI shipped. Plain data, no imports.
 */

/**
 * The topic guides the README links to, in the order its "Guides" table lists them. The one list
 * of guides: NOT_YET_REWRITTEN below is made from it, and tools/readme-facts must list the same
 * files (its test compares them).
 */
export const GUIDES: readonly string[] = [
  "docs/deploy.md",
  "docs/using.md",
  "docs/notifications.md",
  "docs/limits.md",
  "docs/cost.md",
  "docs/recovery.md",
  "docs/tested.md",
  "docs/development.md",
];

/**
 * The README and the guides already rewritten as short bullets. Each rewrite adds its file here;
 * when every file is here, this list and NOT_YET_REWRITTEN go.
 */
export const REWRITTEN: readonly string[] = ["README.md", "docs/tested.md"];

/**
 * Files still word for word as moved out of the old README (or, for README.md, not yet
 * shortened): the length rules of docs-style.test.ts skip them, and so do the checks of
 * docs-map.test.ts that need the short README.
 */
export const NOT_YET_REWRITTEN: readonly string[] = ["README.md", ...GUIDES].filter((file) => !REWRITTEN.includes(file));

/** One heading of the old README: its text, its anchor there, and where its text is now. */
export interface Moved {
  /** The heading's text in the old README. */
  heading: string;
  /** Its anchor in the old README. Only the README's own headings keep it; no link may use the others. */
  old: string;
  /** The file that holds the section now. */
  to: string;
  /** The section's anchor in that file. */
  anchor: string;
}

/** Every heading of the old README (41), in its order there. */
export const MOVED: readonly Moved[] = [
  { heading: "StorageRelay", old: "storagerelay", to: "README.md", anchor: "storagerelay" },
  { heading: "Requirements", old: "requirements", to: "docs/deploy.md", anchor: "requirements" },
  { heading: "Your encryption key", old: "your-encryption-key", to: "docs/deploy.md", anchor: "your-encryption-key" },
  { heading: "Deploy", old: "deploy", to: "docs/deploy.md", anchor: "deploy" },
  {
    heading: "With the Deploy to Cloudflare button",
    old: "with-the-deploy-to-cloudflare-button",
    to: "docs/deploy.md",
    anchor: "with-the-deploy-to-cloudflare-button",
  },
  { heading: "Manually, from your computer", old: "manually-from-your-computer", to: "docs/deploy.md", anchor: "manually-from-your-computer" },
  {
    heading: "Protect it with Cloudflare Access",
    old: "protect-it-with-cloudflare-access",
    to: "docs/deploy.md",
    anchor: "protect-it-with-cloudflare-access",
  },
  { heading: "One user", old: "one-user", to: "docs/deploy.md", anchor: "one-user" },
  {
    heading: "If you add a custom domain or a route",
    old: "if-you-add-a-custom-domain-or-a-route",
    to: "docs/deploy.md",
    anchor: "if-you-add-a-custom-domain-or-a-route",
  },
  { heading: "Local preview", old: "local-preview", to: "docs/development.md", anchor: "local-preview" },
  { heading: "Provider guides", old: "provider-guides", to: "README.md", anchor: "guides" },
  { heading: "What has been tested", old: "what-has-been-tested", to: "docs/tested.md", anchor: "what-has-been-tested" },
  {
    heading: "Mirror deletions and previous versions",
    old: "mirror-deletions-and-previous-versions",
    to: "docs/using.md",
    anchor: "mirror-deletions-and-previous-versions",
  },
  { heading: "Mirror deletions", old: "mirror-deletions", to: "docs/using.md", anchor: "mirror-deletions" },
  { heading: "Previous versions", old: "previous-versions", to: "docs/using.md", anchor: "previous-versions" },
  { heading: "Browse, restore and verify", old: "browse-restore-and-verify", to: "docs/using.md", anchor: "browse-restore-and-verify" },
  { heading: "Browse", old: "browse", to: "docs/using.md", anchor: "browse" },
  { heading: "Previous versions in Browse", old: "previous-versions-in-browse", to: "docs/using.md", anchor: "previous-versions-in-browse" },
  { heading: "Verify", old: "verify", to: "docs/using.md", anchor: "verify" },
  { heading: "Settings export and import", old: "settings-export-and-import", to: "docs/using.md", anchor: "settings-export-and-import" },
  { heading: "Progress, speed and time left", old: "progress-speed-and-time-left", to: "docs/using.md", anchor: "progress-speed-and-time-left" },
  { heading: "How long a run takes", old: "how-long-a-run-takes", to: "docs/using.md", anchor: "how-long-a-run-takes" },
  { heading: "Retry failed files", old: "retry-failed-files", to: "docs/using.md", anchor: "retry-failed-files" },
  { heading: "Email notifications", old: "email-notifications", to: "docs/notifications.md", anchor: "email-notifications" },
  { heading: "What is emailed", old: "what-is-emailed", to: "docs/notifications.md", anchor: "what-is-emailed" },
  {
    heading: "Without email: what the app shows",
    old: "without-email-what-the-app-shows",
    to: "docs/notifications.md",
    anchor: "without-email-what-the-app-shows",
  },
  { heading: "Set it up", old: "set-it-up", to: "docs/notifications.md", anchor: "set-it-up" },
  { heading: "Limits on emails", old: "limits-on-emails", to: "docs/notifications.md", anchor: "limits-on-emails" },
  { heading: "Limits in this version", old: "limits-in-this-version", to: "docs/limits.md", anchor: "limits" },
  {
    heading: "Names and files the app cannot copy",
    old: "names-and-files-the-app-cannot-copy",
    to: "docs/limits.md",
    anchor: "names-and-files-the-app-cannot-copy",
  },
  { heading: "Encode special names", old: "encode-special-names", to: "docs/limits.md", anchor: "encode-special-names" },
  { heading: "SFTP", old: "sftp", to: "docs/limits.md", anchor: "sftp" },
  { heading: "Google Drive and OneDrive", old: "google-drive-and-onedrive", to: "docs/limits.md", anchor: "google-drive-and-onedrive" },
  { heading: "Dropbox", old: "dropbox", to: "docs/limits.md", anchor: "dropbox" },
  { heading: "Cost", old: "cost", to: "docs/cost.md", anchor: "cost" },
  { heading: "D1 rows written", old: "d1-rows-written", to: "docs/cost.md", anchor: "d1-rows-written" },
  {
    heading: "Recovering a backup without the app",
    old: "recovering-a-backup-without-the-app",
    to: "docs/recovery.md",
    anchor: "recovering-a-backup-without-the-app",
  },
  { heading: "Development", old: "development", to: "docs/development.md", anchor: "commands-and-checks" },
  {
    heading: "Dependency install scripts never run",
    old: "dependency-install-scripts-never-run",
    to: "docs/development.md",
    anchor: "dependency-install-scripts-never-run",
  },
  {
    heading: "How `ssh2` runs inside a Worker",
    old: "how-ssh2-runs-inside-a-worker",
    to: "docs/development.md",
    anchor: "how-ssh2-runs-inside-a-worker",
  },
  { heading: "License", old: "license", to: "README.md", anchor: "license" },
];

/** A documentation link the app or the CLI shows: a published file and, when there is one, an anchor in it. */
export interface ShippedLink {
  /** The release that shipped it, or "unreleased" for a link only the current source has so far. */
  version: string;
  path: string;
  /** "" for a link to the file itself. */
  anchor: string;
}

/**
 * Every documentation link the app or the CLI shows. A deployed copy keeps its links for ever, so
 * a link a released version shipped must keep resolving: an entry with a version is never
 * removed. At each release, the "unreleased" entries take that version; an "unreleased" entry may
 * go when the code stops using it. 0.1.0 shipped the six below.
 */
export const SHIPPED_LINKS: readonly ShippedLink[] = [
  // Settings (web/src/pages/Settings.tsx).
  { version: "0.1.0", path: "docs/FORMAT.md", anchor: "" },
  { version: "0.1.0", path: "docs/SECURITY.md", anchor: "" },
  { version: "0.1.0", path: "docs/recovery.md", anchor: "" },
  // The Run page (web/src/links.ts).
  { version: "0.1.0", path: "docs/limits.md", anchor: "names-and-files-the-app-cannot-copy" },
  // The Dropbox remote form (web/src/oauth-form.ts).
  { version: "0.1.0", path: "docs/providers/dropbox.md", anchor: "" },
  // The pCloud remote form (web/src/oauth-form.ts).
  { version: "0.1.0", path: "docs/providers/pcloud.md", anchor: "" },
];
