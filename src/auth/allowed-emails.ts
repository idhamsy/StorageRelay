/**
 * `ALLOWED_EMAILS`: the one email address that may use a deployment. A deployment has one user:
 * there are no accounts, roles or per-person data, so a second address would share every remote,
 * job and backup rather than get its own. The variable keeps its plural name (renaming it would
 * put every deployment on "Setup required"), but a value that lists two or more entries is
 * refused with how many it found.
 *
 * Matching is on the whole address only, after trimming ASCII spaces, tabs and line breaks and
 * lowercasing ASCII A-Z on both sides (the one entry and the Access token's `email`): no
 * wildcards, no `@domain` or domain-only entries. Nothing beyond ASCII is folded, so a lookalike
 * letter (the Kelvin sign U+212A for K) never becomes the ASCII letter it resembles.
 * A value that breaks any rule is refused as a whole, with the problem named; nothing is guessed.
 * Each entry is checked first and the first entry's problem wins; only a value whose entries are
 * all whole addresses is then refused for holding more than one. Entries are counted as written:
 * the same address twice is two entries.
 * An entry that would look right but could never match (an invisible character, a non-ASCII
 * space, double quotes, angle brackets, `mailto:`, a trailing `;`) is refused rather than kept.
 * An apostrophe is allowed: it is legal in a real address (`o'brien@example.com`).
 *
 * Nothing here ever returns or logs an entry of a refused value: a problem is reported by its
 * kind only and, for `more_than_one`, by the number of entries.
 */

export const MAX_EMAIL_LENGTH = 254;

export type AllowedEmailsProblem =
  | "missing"
  | "empty_item"
  | "wildcard"
  | "space"
  | "not_an_address"
  | "too_long"
  | "more_than_one";

/** What one entry can break: never "missing" (the whole value) or "more_than_one" (the count). */
type EntryProblem = Exclude<AllowedEmailsProblem, "missing" | "more_than_one">;

export type AllowedEmails =
  | { ok: true; email: string } // normalizeEmail of the one entry
  | { ok: false; problem: Exclude<AllowedEmailsProblem, "more_than_one"> }
  | { ok: false; problem: "more_than_one"; count: number }; // entries as written, 2 or more

/**
 * Whitespace of any kind (ASCII or not: `\s` with the `u` flag covers NBSP, U+FEFF and the
 * Unicode space separators), a line or paragraph separator, a control character, or an invisible
 * format character (zero-width space, joiners, bidi marks, soft hyphen).
 */
const SPACE_OR_INVISIBLE = /[\s\p{Cc}\p{Cf}\p{Zs}\p{Zl}\p{Zp}]/u;

/**
 * Characters that never belong in the allowed address as typed here: double quotes, angle
 * brackets, parentheses, square brackets, `;`, `:` and backslash (`"me@x.com"`, `<me@x.com>`,
 * `mailto:me@x.com`, `me@x.com;`). Not the apostrophe: `o'brien@example.com` is a real address.
 */
const ADDRESS_PUNCTUATION = /["<>()[\];:\\]/;

/** ASCII spaces, tabs and line breaks at either end: the only characters ever trimmed. */
const ASCII_EDGE_SPACE = /^[ \t\r\n]+|[ \t\r\n]+$/g;

function trimAscii(text: string): string {
  return text.replace(ASCII_EDGE_SPACE, "");
}

/**
 * Trimmed of ASCII spaces, tabs and line breaks only, and lowercased for ASCII A-Z only. Unlike
 * `toLowerCase`, nothing outside ASCII is folded (U+212A, the Kelvin sign, stays U+212A), and
 * unlike `trim`, a non-ASCII space (NBSP, U+FEFF) stays, so it can never quietly match.
 */
export function normalizeEmail(email: string): string {
  return trimAscii(email).replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/**
 * A control character, an invisible format character, or whitespace beyond ASCII (NBSP, U+FEFF,
 * the Unicode space, line and paragraph separators). An Access token's email holding one is
 * refused by the middleware like an address other than the allowed one. ASCII space is not
 * counted: it is trimmed from the edges by `normalizeEmail`, and inside an address it can never
 * match the one entry. `[^\S\t\n\v\f\r ]` is whitespace other than the six ASCII whitespace
 * characters.
 */
const INVISIBLE_OR_NON_ASCII_SPACE = /[\p{Cc}\p{Cf}]|[^\S\t\n\v\f\r ]/u;

export function hasInvisibleCharacter(email: string): boolean {
  return INVISIBLE_OR_NON_ASCII_SPACE.test(email);
}

/** The first rule an entry breaks, or `null` when it is a whole address. */
function entryProblem(item: string): EntryProblem | null {
  if (item === "") return "empty_item";
  if (item.includes("*")) return "wildcard";
  if (SPACE_OR_INVISIBLE.test(item)) return "space";
  if (ADDRESS_PUNCTUATION.test(item)) return "not_an_address";
  const parts = item.split("@");
  if (parts.length !== 2 || parts[0] === "" || parts[1] === "") return "not_an_address";
  if (item.length > MAX_EMAIL_LENGTH) return "too_long";
  return null;
}

export function parseAllowedEmails(raw: string | undefined): AllowedEmails {
  if (raw === undefined || trimAscii(raw) === "") return { ok: false, problem: "missing" };
  // Only ASCII space is trimmed: an NBSP or U+FEFF at an entry's edge stays and is refused below.
  const items = raw.split(",").map(trimAscii);
  // Every entry first: a mixed mistake ("a@x.com, *") names the entry's problem, not the count.
  for (const item of items) {
    const problem = entryProblem(item);
    if (problem !== null) return { ok: false, problem };
  }
  const [only, ...rest] = items;
  // Unreachable (split always returns one item); it keeps the result closed without a `!`.
  if (only === undefined) return { ok: false, problem: "missing" };
  // Counted as written: the same address twice, in any capitals, is two entries.
  if (rest.length > 0) return { ok: false, problem: "more_than_one", count: items.length };
  return { ok: true, email: normalizeEmail(only) };
}
