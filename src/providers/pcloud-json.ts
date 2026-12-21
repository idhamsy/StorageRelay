/**
 * The one reader of pCloud's JSON answers (pCloud plan R5; Task 4, revision 7.3: one reader of
 * ids). Both the adapter (src/providers/pcloud.ts, which re-exports it) and the OAuth exchange
 * (src/oauth/pcloud.ts) parse with it; it lives in its own module so that neither imports the
 * other (no import cycle).
 *
 * pCloud writes its ids and hashes as bare JSON numbers of up to 20 digits (G10: a `hash` of 20
 * digits; the fake writes 19 or 20), which `JSON.parse` would round through a JavaScript number.
 * So the numbers of the keys in PCLOUD_ID_KEYS are turned into JSON strings before `JSON.parse`,
 * and a reader then checks each as decimal text.
 *
 * Why the pattern cannot be fooled by the same text inside a string value: inside a JSON string
 * every `"` is escaped (`\"`), and the pattern's closing quote follows the key's last letter
 * directly, so it is always a real end of a string; a string followed by `:` is a key. A match is
 * therefore always the value of a key whose text ends in one of the names (another key whose text
 * ends so, such as `a\"hash`, only has its own number turned into a string, which nothing reads).
 * A key with an escape in its own text (a backslash and `u0068` for the "h") is not matched: its
 * value stays a number, and a reader that needs it as text refuses the answer. Only a whole JSON
 * number followed by `,`, `}` or `]` is matched, so the text stays valid JSON exactly when it was.
 */

/** The keys whose numbers are kept as decimal strings (R5). */
export const PCLOUD_ID_KEYS = ["hash", "fileid", "folderid", "parentfolderid", "uploadid", "uid", "userid", "deletedfileid"] as const;

const ID_NUMBER = new RegExp(
  `("(?:${PCLOUD_ID_KEYS.join("|")})"\\s*:\\s*)(-?(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)(?=\\s*[,}\\]])`,
  "g",
);

/**
 * `text` parsed as JSON, with the numbers of PCLOUD_ID_KEYS (at any depth: `contents` included)
 * as strings of the same characters. A value that is already a string is left as it is. Throws
 * what `JSON.parse` throws for text that is not JSON.
 */
export function parsePcloudJson(text: string): unknown {
  return JSON.parse(text.replace(ID_NUMBER, '$1"$2"')) as unknown;
}
