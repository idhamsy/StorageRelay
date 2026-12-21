/**
 * The one rule for a notification address (Settings → Notifications, email notifications v1
 * Task 3), shared by the Worker (src/notify/config.ts, which refuses a PUT) and the web form
 * (web/src/notify-form.ts), so the two cannot drift. Plain code: no imports, no runtime APIs.
 *
 * One bare address only: no display name (`Name <x@y.z>`), no list, nothing a mail header could
 * be split on (CR, LF, comma, semicolon, colon, angle brackets), so a saved address cannot add a
 * recipient or a header to an email.
 */

/** Characters an address may not hold even though they are printable ASCII. */
const FORBIDDEN = /[<>()[\],;:\\"]/;
/** Printable ASCII without space: U+0021 to U+007E. */
const PRINTABLE = /^[\x21-\x7e]+$/;

/**
 * True for one plain email address: 3 to 254 characters, printable ASCII without space, exactly
 * one `@`, a non-empty local part, a domain of at least two dot-separated labels, each label
 * non-empty and neither starting nor ending with a hyphen (so the domain has no leading or
 * trailing dot or hyphen), and none of `< > ( ) [ ] , ; : \ "`.
 */
export function isAddress(s: string): boolean {
  if (s.length < 3 || s.length > 254 || !PRINTABLE.test(s) || FORBIDDEN.test(s)) return false;
  const at = s.indexOf("@");
  if (at <= 0 || at !== s.lastIndexOf("@")) return false;
  const labels = s.slice(at + 1).split(".");
  return labels.length >= 2 && labels.every((l) => l !== "" && !l.startsWith("-") && !l.endsWith("-"));
}
