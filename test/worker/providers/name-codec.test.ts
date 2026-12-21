// The per-storage name codecs (plan 2026-11-17-name-encoding, Task 1): example tables in both
// directions, exhaustive round-trip and domain loops over small alphabets, reserved names, and
// the rule that a set never reads another set's escape (spec §5.3.11).
import { describe, expect, it } from "vitest";
import { hasNameSet, NAME_CODECS, type NameCodec, type NameSet } from "../../../src/providers/name-codec.js";
import { restrictedNameError } from "../../../src/engine/paths.js";
import { isReservedVersionsName, isVersionsDir } from "../../../src/engine/versions.js";
import { isTempName } from "../../../src/engine/streams.js";

const SETS: NameSet[] = ["s3", "gdrive", "onedrive"];

/** Every string over `alphabet` of length min..max. */
function allStrings(alphabet: readonly string[], min: number, max: number): string[] {
  const out: string[] = [];
  let level = [""];
  for (let len = 0; len <= max; len++) {
    if (len >= min) for (const s of level) out.push(s);
    if (len < max) level = level.flatMap((s) => alphabet.map((c) => s + c));
  }
  return out;
}

/** Standard form for one segment: no "/", not "", ".", "..". */
function isStandard(s: string): boolean {
  return !s.includes("/") && s !== "" && s !== "." && s !== "..";
}

/** What OneDrive accepts, written from the provider's rules, independently of the codec. */
function accepted(n: string): boolean {
  return (
    restrictedNameError(n) === null &&
    !/^~\$/.test(n) &&
    !/^(desktop\.ini|\.lock)$/i.test(n) &&
    !/_vti_/i.test(n) &&
    n !== "" &&
    n !== "." &&
    n !== ".."
  );
}

const ONEDRIVE_TEMPLATES: string[] = [];
for (let k = 0; k <= 3; k++) {
  for (const base of [
    "con",
    "CON",
    "con.txt",
    "nul.tar.gz",
    "com1",
    "lpt9",
    "conx",
    "~$a",
    "desktop.ini",
    ".lock",
    "a_vti_b",
    "_vti_vti_",
    "_‛vti_",
  ]) {
    for (const suffix of ["", ".", " ", ":"]) ONEDRIVE_TEMPLATES.push("‛".repeat(k) + base + suffix);
  }
}

interface Domains {
  native: string[];
  standard: string[];
  inNativeDomain(n: string): boolean;
}

function domains(set: NameSet): Domains {
  if (set === "s3") {
    const all = allStrings(["‛", "a", ".", "／"], 0, 5);
    const inNativeDomain = (n: string) => n !== "." && n !== "..";
    return { native: all.filter(inNativeDomain), standard: all.filter(isStandard), inNativeDomain };
  }
  if (set === "gdrive") {
    const all = allStrings(["‛", "/", "／", ".", "a"], 0, 5);
    return { native: all, standard: all.filter(isStandard), inNativeDomain: () => true };
  }
  const all = [...allStrings(["‛", ":", "：", ".", " ", "␠", "．", "a"], 1, 5), ...ONEDRIVE_TEMPLATES];
  return { native: all.filter(accepted), standard: all.filter(isStandard), inNativeDomain: accepted };
}

/** Runs `check` over `items` and returns the first failures (an empty list when all pass). */
function failures(items: readonly string[], check: (x: string) => boolean): string[] {
  const bad: string[] = [];
  for (const x of items) {
    if (!check(x)) {
      bad.push(x);
      if (bad.length >= 20) break;
    }
  }
  return bad;
}

const S3_CASES: Array<[string, string]> = [
  ["", "‛"],
  ["‛", "‛‛"],
  ["‛‛", "‛‛‛"],
];
const S3_UNCHANGED = ["a", "‛a", "a／b", "a‛", "con.txt", "a:b"];

const GDRIVE_CASES: Array<[string, string]> = [
  ["2023/24", "2023／24"],
  ["Invoice 01/2024.pdf", "Invoice 01／2024.pdf"],
  ["/", "／"],
  ["a／b", "a‛／b"],
  ["a‛/b", "a‛‛／b"],
  ["a‛／b", "a‛‛‛／b"],
  ["", "‛"],
  [".", "‛."],
  ["..", "‛.."],
  ["‛.", "‛‛."],
];
const GDRIVE_UNCHANGED = ["‛x", "...", "a:b", "a‛"];

/** [standard, native] */
const ONEDRIVE_CASES: Array<[string, string]> = [
  ["12:30 notes.txt", "12：30 notes.txt"],
  ["What?.md", "What？.md"],
  ["a\\b", "a＼b"],
  ["Icon\r", "Icon␍"],
  ["draft.", "draft．"],
  ["a..", "a.．"],
  ["name ", "name␠"],
  [" lead", "␠lead"],
  [" ", "␠"],
  ["CON", "‛CON"],
  ["con.txt", "‛con.txt"],
  ["aux.tar.gz", "‛aux.tar.gz"],
  ["LPT1", "‛LPT1"],
  ["COM0", "‛COM0"],
  ["~$Report.docx", "‛~$Report.docx"],
  ["Desktop.INI", "‛Desktop.INI"],
  [".lock", "‛.lock"],
  ["my_vti_file", "my_‛vti_file"],
  ["_vti_vti_", "_‛vti_‛vti_"],
  ["a：b", "a‛：b"],
  ["a‛:b", "a‛‛：b"],
  ["x．", "x‛．"],
  ["‛CON", "‛‛CON"],
  ["‛␠x", "‛‛␠x"],
];
const ONEDRIVE_UNCHANGED = ["‛ x", "console.txt", "a.b", "a／b", "‛"];

describe("name codec: s3", () => {
  const c = NAME_CODECS.s3;
  it.each(S3_CASES)("native %j ↔ standard %j", (native, standard) => {
    expect(c.toStandard(native)).toBe(standard);
    expect(c.toNative(standard)).toBe(native);
  });
  it.each(S3_UNCHANGED)("%j is unchanged", (x) => {
    expect(c.toStandard(x)).toBe(x);
    expect(c.toNative(x)).toBe(x);
  });
});

describe("name codec: gdrive", () => {
  const c = NAME_CODECS.gdrive;
  it.each(GDRIVE_CASES)("native %j ↔ standard %j", (native, standard) => {
    expect(c.toStandard(native)).toBe(standard);
    expect(c.toNative(standard)).toBe(native);
  });
  it.each(GDRIVE_UNCHANGED)("%j is unchanged", (x) => {
    expect(c.toStandard(x)).toBe(x);
    expect(c.toNative(x)).toBe(x);
  });
});

describe("name codec: onedrive", () => {
  const c = NAME_CODECS.onedrive;
  it.each(ONEDRIVE_CASES)("standard %j ↔ native %j", (standard, native) => {
    expect(c.toNative(standard)).toBe(native);
    expect(c.toStandard(native)).toBe(standard);
  });
  it.each(ONEDRIVE_UNCHANGED)("%j is unchanged", (x) => {
    expect(c.toStandard(x)).toBe(x);
    expect(c.toNative(x)).toBe(x);
  });
  it("gives `.` and `..` (standard `‛.`, `‛..`) the trailing-dot substitute", () => {
    expect(c.toNative("‛.")).toBe("．");
    expect(c.toNative("‛..")).toBe(".．");
    expect(c.toStandard("．")).toBe("‛.");
    expect(c.toStandard(".．")).toBe("‛..");
    expect(c.toNative("‛‛.")).toBe("‛‛．");
    expect(c.toNative("．")).toBe("‛．");
  });
});

describe.each(SETS)("name codec properties: %s", (set) => {
  const c: NameCodec = NAME_CODECS[set];
  const d = domains(set);

  it("round-trips every native name", () => {
    expect(failures(d.native, (n) => c.toNative(c.toStandard(n)) === n)).toEqual([]);
  });
  it("round-trips every standard name", () => {
    expect(failures(d.standard, (s) => c.toStandard(c.toNative(s)) === s)).toEqual([]);
  });
  it("maps every native name to a standard one", () => {
    expect(failures(d.native, (n) => isStandard(c.toStandard(n)))).toEqual([]);
  });
  it("maps every standard name to one the storage holds", () => {
    expect(failures(d.standard, (s) => d.inNativeDomain(c.toNative(s)))).toEqual([]);
  });
});

describe("name codec rules", () => {
  it("reserved names are the same on every set", () => {
    for (const set of SETS) {
      const c = NAME_CODECS[set];
      for (const x of [".ecs-versions", ".ecs-tmp-1a2b3c4d-0123456789abcdef"]) {
        expect(c.toNative(x), `${set} toNative ${x}`).toBe(x);
        expect(c.toStandard(x), `${set} toStandard ${x}`).toBe(x);
      }
    }
  });

  it("no other name becomes a reserved name", () => {
    const names = [
      ".ECS-Versions",
      ".ecs-versions.",
      ".ecs-versions ",
      ".ecs-versions:",
      "‛.ecs-versions",
      ".ecs-versions／",
      "．ecs-versions",
      ".ecs-tmp-1a2b3c4d-0123456789abcde:",
    ];
    for (const set of SETS) {
      const c = NAME_CODECS[set];
      for (const s of names) {
        const n = c.toNative(s);
        if (isReservedVersionsName(n)) expect(isReservedVersionsName(s), `${set} ${JSON.stringify(s)}`).toBe(true);
        if (isTempName(n)) expect(isTempName(s), `${set} ${JSON.stringify(s)}`).toBe(true);
      }
    }
  });

  it("(final wave, Task 1) reading back: no native name becomes a reserved standard name unless it is one", () => {
    // The toStandard direction (a listing): a name the storage holds must never read as the
    // versions folder or a temp name the app made, or the scan would hide or skip a user's file.
    const natives = [
      ".ecs-versions",
      ".ecs-versions．",
      ".ecs-versions‛．",
      ".ecs-versions‛",
      "‛.ecs-versions",
      ".ecs-versions／",
      ".ecs-versions‛／",
      ".ecs-versions␠",
      ".ECS-VERSIONS",
      "．ecs-versions",
      ".ecs-tmp-1a2b3c4d-0123456789abcdef",
      ".ecs-tmp-1a2b3c4d-0123456789abcde：",
      ".ecs-tmp-1a2b3c4d-0123456789abcdef‛",
      "‛.ecs-tmp-1a2b3c4d-0123456789abcdef",
      ".ecs-tmp-1a2b3c4d-0123456789abcdef．",
    ];
    for (const set of SETS) {
      const c = NAME_CODECS[set];
      for (const n of natives) {
        const s = c.toStandard(n);
        const label = `${set} ${JSON.stringify(n)} → ${JSON.stringify(s)}`;
        expect(isVersionsDir(s), label).toBe(isVersionsDir(n));
        if (isTempName(s)) expect(isTempName(n), label).toBe(true);
      }
    }
    // OneDrive's trailing-dot substitute: ".ecs-versions．" reads as ".ecs-versions." and
    // ".ecs-versions‛．" as a literal "．". Both fold to the versions name (refused RESERVED_NAME by
    // the scan, as the native name itself would fold), and neither is taken for the folder.
    const od = NAME_CODECS.onedrive;
    expect(od.toStandard(".ecs-versions．")).toBe(".ecs-versions.");
    expect(od.toStandard(".ecs-versions‛．")).toBe(".ecs-versions．");
    for (const n of [".ecs-versions．", ".ecs-versions‛．"]) {
      const s = od.toStandard(n);
      expect(isReservedVersionsName(s), n).toBe(true);
      expect(isVersionsDir(s), n).toBe(false);
      expect(od.toNative(s), n).toBe(n);
    }
  });

  it("toStandard of OneDrive's reserved spellings: .ecs-versions． and .ecs-versions‛． map back to the names toNative made them from", () => {
    const od = NAME_CODECS.onedrive;
    // [standard, native]: the trailing dot gets the substitute; a literal substitute gains a ‛.
    const pairs: Array<[string, string]> = [
      [".ecs-versions.", ".ecs-versions．"],
      [".ecs-versions．", ".ecs-versions‛．"],
    ];
    for (const [standard, native] of pairs) {
      expect(od.toNative(standard), standard).toBe(native);
      expect(od.toStandard(native), native).toBe(standard);
    }
    // The reserved names themselves are fixed points of both directions.
    for (const x of [".ecs-versions", ".ecs-tmp-1a2b3c4d-0123456789abcdef"]) {
      expect(od.toStandard(od.toNative(x))).toBe(x);
      expect(od.toNative(od.toStandard(x))).toBe(x);
    }
  });

  it("the OneDrive alphabet round-trips _ ~ $ and every control character U+0001 to U+001F", () => {
    const od = NAME_CODECS.onedrive;
    const check = (all: readonly string[]) => {
      const standard = all.filter(isStandard);
      const native = all.filter(accepted);
      expect(failures(standard, (s) => od.toStandard(od.toNative(s)) === s)).toEqual([]);
      expect(failures(standard, (s) => accepted(od.toNative(s)))).toEqual([]);
      expect(failures(native, (n) => od.toNative(od.toStandard(n)) === n)).toEqual([]);
      expect(failures(native, (n) => isStandard(od.toStandard(n)))).toEqual([]);
    };
    // `_` (the _vti_ rule), `~` and `$` (the ~$ rule), with Q and a plain letter.
    check([...allStrings(["_", "~", "$", "‛", "a"], 1, 5), ...allStrings(["_", "vti", "‛", "~$"], 1, 4)]);
    // Each control character with its substitute (U+2401 to U+241F), Q and a plain letter.
    for (let code = 0x01; code <= 0x1f; code++) {
      const ctl = String.fromCharCode(code);
      const sub = String.fromCharCode(0x2400 + code);
      expect(od.toNative(ctl)).toBe(sub);
      expect(od.toStandard(sub)).toBe(ctl);
      check(allStrings([ctl, sub, "‛", "a"], 1, 3));
    }
  });

  it("a set never reads another set's escape", () => {
    expect(NAME_CODECS.s3.toNative("a／b")).toBe("a／b");
    expect(NAME_CODECS.gdrive.toNative("a：b")).toBe("a：b");
    expect(NAME_CODECS.onedrive.toStandard("‛")).toBe("‛");
    expect(NAME_CODECS.s3.toNative("‛.")).toBe("‛.");
  });

  it("display", () => {
    expect(NAME_CODECS.s3.display("‛")).toBe("‛");
    expect(NAME_CODECS.s3.display("‛‛")).toBe("‛");
    expect(NAME_CODECS.gdrive.display("2023／24")).toBe("2023/24");
    expect(NAME_CODECS.gdrive.display("‛.")).toBe("‛.");
    expect(NAME_CODECS.onedrive.display("a:b")).toBe("a:b");
  });

  it("NUL and lone surrogates pass through", () => {
    for (const set of SETS) {
      const c = NAME_CODECS[set];
      expect(c.toStandard("a\u0000b")).toBe("a\u0000b");
      expect(c.toStandard("a\uD800")).toBe("a\uD800");
    }
  });

  it("hasNameSet", () => {
    for (const t of ["s3", "gdrive", "onedrive"]) expect(hasNameSet(t)).toBe(true);
    for (const t of ["webdav", "sftp", "toString"]) expect(hasNameSet(t)).toBe(false);
  });
});
