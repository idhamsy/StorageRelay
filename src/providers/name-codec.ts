/**
 * Per-storage name codecs (spec 2026-11-17 §5.2, §5.3.11). A codec maps one name as a storage
 * holds it ("native") to one segment of the engine's standard path form and back. Standard form
 * is today's path model: non-empty, not `.` or `..`, no `/`, NUL or lone surrogate.
 *
 * Every codec is a bijection between its storage's native names and standard segments, built
 * from small rules. Each rule is itself a bijection between a "free" side, which can hold some
 * form, and a "restricted" side, which cannot: `encode` maps free → restricted and `decode` is
 * its exact inverse. The quote character Q = `‛` (U+201B) keeps every rule injective: a run of
 * Q directly before a substitute counts, so a literal substitute (or a literal Q before one)
 * still decodes to itself.
 *
 * A codec is an ordered list of steps from the standard side to the native side: `toNative`
 * applies the list forward, `toStandard` backward. For S3 and Google Drive the native side is
 * the free side (the storage holds more than standard form); for OneDrive the standard side is
 * free (OneDrive refuses characters and names that standard form allows), except its first
 * step, the dot step, which is native-free: OneDrive's tail rule reads its names `．` and `.．`
 * as `.` and `..`, which standard form lacks, so the dot step gives them the standard names `‛.`
 * and `‛..`.
 *
 * Sets never read another set's escape: a `：` on S3 or a lone `‛` on OneDrive is just a
 * character. WebDAV and SFTP have no set (§5.3.12). Pure: no imports.
 */

/** The quote character, U+201B. */
export const QUOTE = "‛";

export type NameSet = "s3" | "gdrive" | "onedrive";

export interface NameCodec {
  readonly set: NameSet;
  /** A name as the storage holds it → one standard segment. Total, never throws. */
  toStandard(native: string): string;
  /** One standard segment → the name the storage holds. Total, never throws. */
  toNative(standard: string): string;
  /** What to show a person for a standard segment. */
  display(standard: string): string;
}

/** A bijection between a free side (can hold the form) and a restricted side (cannot). */
interface Rule {
  encode(free: string): string;
  decode(restricted: string): string;
}

/** A rule placed in a codec: which way is native. */
interface Step {
  toNative(s: string): string;
  toStandard(n: string): string;
}

const Q = QUOTE;
const QS = "\\u201B";

/** A regex character-class body holding exactly `chars` (each escaped as \uXXXX; all BMP). */
function classOf(chars: readonly string[]): string {
  return chars.map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
}

/** The length of the run of Q at the start of `name`. */
function leadingQuotes(name: string): number {
  let k = 0;
  while (k < name.length && name.charCodeAt(k) === 0x201b) k++;
  return k;
}

/** Q^k c → Q^2k c′ and Q^k c′ → Q^(2k+1) c′, for the pair whose characters are `ch`. */
function encodeRun(k: number, ch: string, toSub: ReadonlyMap<string, string>): string {
  const sub = toSub.get(ch);
  return sub !== undefined ? Q.repeat(2 * k) + sub : Q.repeat(2 * k + 1) + ch;
}

/** Q^m c′ → m even: Q^(m/2) c; m odd: Q^((m−1)/2) c′. */
function decodeRun(m: number, sub: string, fromSub: ReadonlyMap<string, string>): string {
  const orig = fromSub.get(sub) ?? sub;
  return m % 2 === 0 ? Q.repeat(m / 2) + orig : Q.repeat((m - 1) / 2) + sub;
}

/**
 * pair (or tail, with `tailOnly`): every Q-run directly before a character c or its substitute
 * c′ (tail: only when that character is the last of the name). Free side: any string; restricted
 * side: no c (tail: not ending in c).
 */
function pairs(table: ReadonlyArray<readonly [string, string]>, tailOnly = false): Rule {
  const toSub = new Map(table.map(([c, s]) => [c, s] as const));
  const fromSub = new Map(table.map(([c, s]) => [s, c] as const));
  const end = tailOnly ? "$" : "";
  const flags = tailOnly ? "" : "g";
  const both = new RegExp(`(${QS}*)([${classOf([...toSub.keys(), ...fromSub.keys()])}])${end}`, flags);
  const subs = new RegExp(`(${QS}*)([${classOf([...fromSub.keys()])}])${end}`, flags);
  return {
    encode: (name) => name.replace(both, (_m, run: string, ch: string) => encodeRun(run.length, ch, toSub)),
    decode: (name) => name.replace(subs, (_m, run: string, sub: string) => decodeRun(run.length, sub, fromSub)),
  };
}

/**
 * head(c, c′): the first character after the leading Q-run. Skipped when nothing follows that
 * character (the name is Q^k c or Q^k c′), which the tail rule of the same pair handles.
 * Free: any string; restricted: not starting with c.
 */
function head(c: string, sub: string): Rule {
  return {
    encode(name) {
      const k = leadingQuotes(name);
      if (k + 1 >= name.length) return name;
      const ch = name.charAt(k);
      const rest = name.slice(k + 1);
      if (ch === c) return k === 0 ? sub + rest : name;
      if (ch === sub) return Q.repeat(k + 1) + sub + rest;
      return name;
    },
    decode(name) {
      const m = leadingQuotes(name);
      if (m + 1 >= name.length) return name;
      if (name.charAt(m) !== sub) return name;
      const rest = name.slice(m + 1);
      return m === 0 ? c + rest : Q.repeat(m - 1) + sub + rest;
    },
  };
}

/**
 * form(P): a whole name Q^k + x, x not starting with Q, P(x) true, gains one Q. Free: any
 * string; restricted: no name x with P(x) unquoted.
 */
function form(p: (x: string) => boolean): Rule {
  return {
    encode(name) {
      const k = leadingQuotes(name);
      return p(name.slice(k)) ? Q + name : name;
    },
    decode(name) {
      const m = leadingQuotes(name);
      return m >= 1 && p(name.slice(m)) ? name.slice(1) : name;
    },
  };
}

/** vti: every `_` Q^k directly before `vti_` (any case) gains one Q. Restricted: no `_vti_`. */
const VTI_ANY = /_(\u201B*)(?=vti_)/gi;
const VTI_QUOTED = /_(\u201B+)(?=vti_)/gi;
const vti: Rule = {
  encode: (name) => name.replace(VTI_ANY, (_m, run: string) => `_${run}${Q}`),
  decode: (name) => name.replace(VTI_QUOTED, (_m, run: string) => `_${run.slice(1)}`),
};

/** The storage side is free: it holds more names than standard form. */
function nativeFree(rule: Rule): Step {
  return { toStandard: rule.encode, toNative: rule.decode };
}

/** The standard side is free: the storage refuses names standard form allows. */
function standardFree(rule: Rule): Step {
  return { toNative: rule.encode, toStandard: rule.decode };
}

function makeCodec(set: NameSet, steps: readonly Step[], display: (standard: string, native: string) => string): NameCodec {
  const toNative = (standard: string): string => steps.reduce((s, step) => step.toNative(s), standard);
  const toStandard = (native: string): string => steps.reduceRight((s, step) => step.toStandard(s), native);
  return Object.freeze({
    set,
    toNative,
    toStandard,
    display: (standard: string) => display(standard, toNative(standard)),
  });
}

/** For S3 and Drive: the native name, unless standard form exists only because it cannot hold it. */
function nativeUnlessUnsafe(standard: string, native: string): string {
  return native === "" || native === "." || native === ".." ? standard : native;
}

const isEmpty = (x: string): boolean => x === "";
const isDotName = (x: string): boolean => x === "" || x === "." || x === "..";
const isDots = (x: string): boolean => x === "." || x === "..";

const DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const ONEDRIVE_FILE = /^(desktop\.ini|\.lock)$/i;
/** A name OneDrive refuses as a whole: a device name before any extension, `~$…`, `desktop.ini`, `.lock`. */
function onedriveRefusedName(x: string): boolean {
  const dot = x.indexOf(".");
  return DEVICE.test(dot < 0 ? x : x.slice(0, dot)) || x.startsWith("~$") || ONEDRIVE_FILE.test(x);
}

const ONEDRIVE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['"', "＂"],
  ["*", "＊"],
  [":", "："],
  ["<", "＜"],
  [">", "＞"],
  ["?", "？"],
  ["\\", "＼"],
  ["|", "｜"],
  ...Array.from({ length: 0x1f }, (_v, i) => [String.fromCharCode(i + 1), String.fromCharCode(0x2401 + i)] as const),
];

const SPACE_SUB = "␠";

export const NAME_CODECS: Readonly<Record<NameSet, NameCodec>> = Object.freeze({
  // Native: any key segment but `.`/`..` (the Worker's URL parser resolves those, so they can
  // never be requested). The empty segment is the only native name standard form lacks.
  s3: makeCodec("s3", [nativeFree(form(isEmpty))], nativeUnlessUnsafe),
  // Native: any name. toStandard is pair(/, ／) then form("", ".", "..").
  gdrive: makeCodec("gdrive", [nativeFree(form(isDotName)), nativeFree(pairs([["/", "／"]]))], nativeUnlessUnsafe),
  // toNative: the standard escapes of `.`/`..` (`‛.`, `‛..`) first, so that OneDrive's `．` and
  // `.．` (which the tail rule would otherwise decode to `.`/`..`, not standard) have a standard
  // name; then OneDrive's own set.
  onedrive: makeCodec(
    "onedrive",
    [
      nativeFree(form(isDots)),
      standardFree(pairs(ONEDRIVE_PAIRS)),
      standardFree(pairs([[".", "．"]], true)),
      standardFree(pairs([[" ", SPACE_SUB]], true)),
      standardFree(head(" ", SPACE_SUB)),
      standardFree(vti),
      standardFree(form(onedriveRefusedName)),
    ],
    (standard) => standard,
  ),
});

/**
 * Whether a remote's config has "Encode special names" on: only a stored `true` is on (absent,
 * as in a config stored before the option existed, is off).
 */
export const encodesNames = (config: { encodeNames?: unknown }): boolean => config.encodeNames === true;

/** Whether a remote type has a name set (WebDAV and SFTP do not). */
export function hasNameSet(type: string): type is NameSet {
  return type === "s3" || type === "gdrive" || type === "onedrive";
}
