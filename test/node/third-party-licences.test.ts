import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "./repo-files.js";

/**
 * Every package the app is built from has a licence this project may ship under Apache-2.0, and
 * THIRD-PARTY-NOTICES.md lists exactly the third-party packages that ship, at their locked
 * versions. Reads package-lock.json and the notices from disk, no network. A new or upgraded
 * dependency fails here until its licence is reviewed and the notices are updated
 * (CONTRIBUTING.md, "Dependencies").
 */

interface LockEntry {
  version?: string;
  license?: string;
  dev?: boolean;
  link?: boolean;
  resolved?: string;
}
interface Lockfile {
  packages: Record<string, LockEntry>;
}

/** Permissive licences (SPDX ids): none asks anything of the app beyond keeping the notice. */
const ALLOWED = new Set(["MIT", "BSD-2-Clause", "BSD-3-Clause", "ISC", "Apache-2.0", "0BSD", "Unlicense", "CC0-1.0"]);

/**
 * Lockfile entries without a `license` field, each reviewed by hand. A registry package's entry
 * names the version whose licence file was read: after an upgrade the check fails until the new
 * version's licence is read again. An entry that is no longer needed (the field appeared, or the
 * entry is gone) fails the check too, so none goes stale.
 */
const EXCEPTIONS: Record<string, Exception> = {
  "node_modules/ssh2": {
    version: "1.17.0",
    license: "MIT",
    reason: "its package.json has no license field; its LICENSE file is the MIT licence (Copyright Brian White)",
  },
};
interface Exception {
  /** Required for a `node_modules/` entry: the version whose licence was reviewed. */
  version?: string;
  license: string;
  reason: string;
}

/**
 * Non-dev packages that are installed but never built into the app, so not in the notices. Each
 * must still have an allowed licence, and must still be in the lockfile.
 */
const NOT_BUNDLED: Record<string, string> = {
  nan: "C++ headers for ssh2's native add-on, which is never built; no JavaScript loads it (CI's bundle check lists the Worker's packages)",
};

/** "MIT", or an SPDX OR of allowed ids such as "(MIT OR Apache-2.0)". AND and WITH are refused. */
function allowedLicence(expression: string): boolean {
  const inner = expression.trim().replace(/^\((.*)\)$/, "$1");
  return inner.split(" OR ").every((id) => ALLOWED.has(id.trim()));
}

/** Entries that ship: everything the lockfile does not mark `"dev": true`. */
const shipping = (lock: Lockfile): [string, LockEntry][] => Object.entries(lock.packages).filter(([, entry]) => entry.dev !== true);

/** One line per licence problem in `lock`; empty when every shipping entry is allowed. */
function licenceProblems(lock: Lockfile, exceptions = EXCEPTIONS): string[] {
  const problems: string[] = [];
  for (const [key, entry] of shipping(lock)) {
    // A link (a workspace package, the vendor/ stub) has no licence of its own: its target entry,
    // keyed by the target path, is checked in this same loop.
    if (entry.link === true) {
      if (entry.resolved === undefined || lock.packages[entry.resolved] === undefined) problems.push(`${key}: links to no lockfile entry`);
      continue;
    }
    const exception = exceptions[key];
    if (entry.license !== undefined && exception !== undefined) problems.push(`${key}: has a license field, so its exception is stale`);
    if (exception !== undefined && key.startsWith("node_modules/") && exception.version !== entry.version) {
      const reviewed = exception.version === undefined ? "names no reviewed version" : `was reviewed for ${exception.version}`;
      problems.push(`${key}: locked at ${entry.version}, but its exception ${reviewed}; read this version's licence`);
    }
    const licence = entry.license ?? exception?.license;
    if (licence === undefined) problems.push(`${key}: no license field and no reviewed exception`);
    else if (!allowedLicence(licence)) problems.push(`${key}: licence "${licence}" is not on the allowed list`);
  }
  for (const key of Object.keys(exceptions)) {
    if (lock.packages[key] === undefined) problems.push(`${key}: exception for an entry that is not in the lockfile`);
  }
  return problems;
}

/** The package a `node_modules/` key installs (its last `node_modules/` segment). */
const packageName = (key: string): string => key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length);

/** The licence the lockfile gives an entry, or its reviewed exception's. */
const licenceOf = (key: string, entry: LockEntry, exceptions: Record<string, Exception>): string | undefined =>
  entry.license ?? exceptions[key]?.license;

/**
 * A phrase every copy of each allowed licence holds, so a section's text is checked to be that
 * licence and not another one (or another package's notice of another licence).
 */
const LICENCE_PHRASE: Record<string, string> = {
  MIT: "Permission is hereby granted, free of charge",
  "BSD-2-Clause": "Redistribution and use in source and binary forms",
  "BSD-3-Clause": "Redistribution and use in source and binary forms",
  ISC: "Permission to use, copy, modify, and",
  "0BSD": "Permission to use, copy, modify, and/or distribute this software for any purpose",
  "Apache-2.0": "Apache License",
  Unlicense: "released into the public domain",
  "CC0-1.0": "CC0",
};
/** Dedications to the public domain carry no copyright line; every other licence text does. */
const PUBLIC_DOMAIN = new Set(["Unlicense", "CC0-1.0"]);
/** Shorter than any full licence text above (the shortest, ISC-style, is about 700 characters). */
const MIN_TEXT = 300;

/** The problems with one section's licence text, for a package under `licence`. */
function textProblems(id: string, licence: string, text: string): string[] {
  const problems: string[] = [];
  if (text.trim().length < MIN_TEXT) problems.push(`${id}: the licence text is ${text.trim().length} characters, too short to be the full text`);
  const ids = licence.replace(/^\((.*)\)$/, "$1").split(" OR ").map((part) => part.trim());
  const phrases = ids.map((part) => LICENCE_PHRASE[part]).filter((phrase) => phrase !== undefined);
  if (!phrases.some((phrase) => text.includes(phrase))) problems.push(`${id}: the licence text is not the ${licence} text`);
  if (ids.every((part) => PUBLIC_DOMAIN.has(part))) {
    if (!/public domain/i.test(text)) problems.push(`${id}: the licence text has no public-domain dedication`);
  } else if (!/^.*\bCopyright\b.*\S.*$/m.test(text)) {
    problems.push(`${id}: the licence text has no copyright line`);
  }
  return problems;
}

/** One `## <name> <version>` section: its lines outside code, and its fenced blocks' contents. */
interface Section {
  heading: string;
  lines: string[];
  blocks: string[];
}

/** The notices' lines outside fenced blocks, and their sections (a `## ` line inside a block is text). */
function readNotices(text: string): { prose: string[]; sections: Section[] } {
  const prose: string[] = [];
  const sections: Section[] = [];
  let fence: string | null = null;
  let block: string[] = [];
  for (const line of text.split("\n")) {
    const marker = /^(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence !== null) {
      if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) {
        sections.at(-1)?.blocks.push(block.join("\n"));
        fence = null;
      } else {
        block.push(line);
      }
      continue;
    }
    if (marker !== undefined) {
      fence = marker;
      block = [];
      continue;
    }
    prose.push(line);
    if (line.startsWith("## ")) sections.push({ heading: line, lines: [], blocks: [] });
    else sections.at(-1)?.lines.push(line);
  }
  return { prose, sections };
}

/**
 * One line per difference between the third-party packages that ship (registry packages, not
 * links, not dev, not NOT_BUNDLED) and THIRD-PARTY-NOTICES.md. Its table rows and its
 * `## <name> <version>` sections must both name exactly those packages at the locked versions
 * and licences; each section needs a "- Source:" line with an https link and exactly one fenced
 * block holding the full licence text: of the stated licence, with a copyright line (a
 * public-domain dedication for the Unlicense or CC0). Whether that text is word for word the
 * package's own is checked by hand, before each release and on every upgrade.
 */
function noticesProblems(lock: Lockfile, notices: string, exceptions = EXCEPTIONS, notBundled = NOT_BUNDLED): string[] {
  const problems: string[] = [];
  const expected = new Map<string, string | undefined>();
  for (const [key, entry] of shipping(lock)) {
    // Entries outside node_modules/ (the workspace packages, the vendor/ stubs) are this
    // project's own code and need no notice; third-party code copied under vendor/ would, by hand.
    if (!key.startsWith("node_modules/") || entry.link === true) continue;
    const name = packageName(key);
    if (notBundled[name] !== undefined) continue;
    expected.set(`${name} ${entry.version}`, licenceOf(key, entry, exceptions));
  }
  for (const name of Object.keys(notBundled)) {
    if (!shipping(lock).some(([key, entry]) => key.startsWith("node_modules/") && entry.link !== true && packageName(key) === name)) {
      problems.push(`${name}: listed as not bundled but not a non-dev lockfile entry`);
    }
  }
  const { prose, sections: parsed } = readNotices(notices);
  const sections = new Map<string, Section>();
  for (const section of parsed) {
    const heading = /^## (\S+) (\S+)$/.exec(section.heading);
    if (heading === null) problems.push(`notices: a section heading is not "## <name> <version>": ${section.heading}`);
    else sections.set(`${heading[1]} ${heading[2]}`, section);
  }
  const rows = new Map<string, string>();
  for (const line of prose) {
    const row = /^\| \[(\S+)\]\(#[^)]+\) \| (\S+) \| ([^|]+?) \|/.exec(line);
    if (row !== null) rows.set(`${row[1]} ${row[2]}`, row[3] as string);
  }
  for (const [id, licence] of expected) {
    const rowLicence = rows.get(id);
    if (rowLicence === undefined) problems.push(`${id}: ships but has no row in the notices table`);
    else if (rowLicence !== licence) problems.push(`${id}: the notices table says licence "${rowLicence}", the lockfile "${licence}"`);
    const section = sections.get(id);
    if (section === undefined) {
      problems.push(`${id}: ships but has no section in the notices`);
      continue;
    }
    const stated = section.lines.map((line) => /^- Licence: (.+)$/.exec(line)?.[1]).find((value) => value !== undefined);
    if (stated !== licence) problems.push(`${id}: the notices say licence "${stated}", the lockfile "${licence}"`);
    if (!section.lines.some((line) => /^- Source: .*\(https:\/\/[^)\s]+\)/.test(line))) {
      problems.push(`${id}: the section has no "- Source:" line with an https link`);
    }
    const [text, ...more] = section.blocks;
    if (text === undefined) problems.push(`${id}: the section has no fenced licence text`);
    else if (more.length > 0) problems.push(`${id}: the section has ${section.blocks.length} fenced blocks, not one`);
    else if (licence !== undefined) problems.push(...textProblems(id, licence, text));
  }
  for (const id of new Set([...rows.keys(), ...sections.keys()])) {
    if (!expected.has(id)) problems.push(`${id}: in the notices but not a package that ships at that version`);
  }
  return problems;
}

const read = (path: string): string => readFileSync(join(REPO_ROOT, path), "utf8");

describe("third-party licences", () => {
  const lock = JSON.parse(read("package-lock.json")) as Lockfile;

  it("every package that ships has an allowed licence", () => {
    // Positive control: the lockfile was read, and its runtime packages are among the entries checked.
    const checked = shipping(lock).map(([key]) => key);
    expect(checked).toContain("node_modules/hono");
    expect(checked).toContain("node_modules/ssh2");
    expect(checked).toContain("vendor/cpu-features-stub");
    expect(lock.packages["node_modules/vite"]?.dev).toBe(true);
    expect(licenceProblems(lock)).toEqual([]);
  });

  it("THIRD-PARTY-NOTICES.md lists exactly the third-party packages that ship, at their locked versions", () => {
    const notices = read("THIRD-PARTY-NOTICES.md");
    expect(notices).toContain(`## hono ${lock.packages["node_modules/hono"]?.version}`);
    expect(notices).toContain("Copyright Brian White");
    expect(noticesProblems(lock, notices)).toEqual([]);
  });

  it("every exception and not-bundled entry gives its reason", () => {
    for (const [key, { reason }] of Object.entries(EXCEPTIONS)) expect(reason.length, key).toBeGreaterThan(20);
    for (const [name, reason] of Object.entries(NOT_BUNDLED)) expect(reason.length, name).toBeGreaterThan(20);
  });
});

describe("the licence check itself", () => {
  const lockOf = (packages: Record<string, LockEntry>): Lockfile => ({ packages: { "": { license: "Apache-2.0" }, ...packages } });
  const none = {};

  it("accepts allowed ids and ORs of them, and refuses the rest", () => {
    for (const ok of ["MIT", "Apache-2.0", "Unlicense", "MIT OR Apache-2.0", "(MIT OR CC0-1.0)", "(BSD-2-Clause OR MIT OR Apache-2.0)"]) {
      expect(allowedLicence(ok), ok).toBe(true);
    }
    for (const bad of ["GPL-3.0", "LGPL-3.0-or-later", "MPL-2.0", "MIT OR GPL-2.0", "MIT AND GPL-2.0", "(MIT AND ISC)", "Apache-2.0 WITH LLVM-exception",
      "MIT OR (ISC AND GPL-2.0)", "SEE LICENSE IN LICENSE", "", "mit"]) {
      expect(allowedLicence(bad), bad).toBe(false);
    }
  });

  it("catches a GPL package and a package without a licence; ignores dev packages", () => {
    const lock = lockOf({
      "node_modules/ok": { version: "1.0.0", license: "MIT" },
      "node_modules/copyleft": { version: "1.0.0", license: "GPL-3.0-only" },
      "node_modules/nested/node_modules/unlabelled": { version: "2.0.0" },
      "node_modules/dev-copyleft": { version: "1.0.0", license: "GPL-3.0-only", dev: true },
    });
    expect(licenceProblems(lock, none)).toEqual([
      'node_modules/copyleft: licence "GPL-3.0-only" is not on the allowed list',
      "node_modules/nested/node_modules/unlabelled: no license field and no reviewed exception",
    ]);
  });

  it("an exception covers a missing licence, and a stale exception fails", () => {
    const lock = lockOf({ "node_modules/unlabelled": { version: "2.0.0" }, "node_modules/labelled": { version: "1.0.0", license: "MIT" } });
    const reason = "reviewed: the LICENSE file is MIT";
    expect(licenceProblems(lock, { "node_modules/unlabelled": { version: "2.0.0", license: "MIT", reason } })).toEqual([]);
    expect(licenceProblems(lock, { "node_modules/unlabelled": { version: "2.0.0", license: "GPL-2.0", reason } })).toEqual([
      'node_modules/unlabelled: licence "GPL-2.0" is not on the allowed list',
    ]);
    expect(
      licenceProblems(lock, {
        "node_modules/unlabelled": { version: "2.0.0", license: "MIT", reason },
        "node_modules/labelled": { version: "1.0.0", license: "MIT", reason },
        "node_modules/gone": { version: "1.0.0", license: "MIT", reason },
      }),
    ).toEqual(["node_modules/labelled: has a license field, so its exception is stale", "node_modules/gone: exception for an entry that is not in the lockfile"]);
  });

  it("an exception reviewed for another version (or for none) fails after an upgrade", () => {
    const lock = lockOf({ "node_modules/unlabelled": { version: "2.1.0" } });
    const reason = "reviewed: the LICENSE file is MIT";
    expect(licenceProblems(lock, { "node_modules/unlabelled": { version: "2.0.0", license: "MIT", reason } })).toEqual([
      "node_modules/unlabelled: locked at 2.1.0, but its exception was reviewed for 2.0.0; read this version's licence",
    ]);
    expect(licenceProblems(lock, { "node_modules/unlabelled": { license: "MIT", reason } })).toEqual([
      "node_modules/unlabelled: locked at 2.1.0, but its exception names no reviewed version; read this version's licence",
    ]);
  });

  it("follows a link to its target and fails a dangling one", () => {
    const lock = lockOf({
      "node_modules/stub": { link: true, resolved: "vendor/stub" },
      "vendor/stub": { version: "0.0.1", license: "GPL-2.0" },
      "node_modules/dangling": { link: true, resolved: "vendor/missing" },
    });
    expect(licenceProblems(lock, none)).toEqual([
      'vendor/stub: licence "GPL-2.0" is not on the allowed list',
      "node_modules/dangling: links to no lockfile entry",
    ]);
  });

  const MIT_TEXT = [
    "Copyright (c) 2020 Example Author",
    "",
    "Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated",
    "documentation files (the \"Software\"), to deal in the Software without restriction, including without limitation",
    "the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software.",
    "",
    "THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND.",
  ].join("\n");
  const ISC_TEXT = [
    "Copyright (c) 2020 Example Author",
    "",
    "Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby",
    "granted, provided that the above copyright notice and this permission notice appear in all copies.",
    "",
    "THE SOFTWARE IS PROVIDED \"AS IS\" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE.",
  ].join("\n");
  const UNLICENSE_TEXT = [
    "This is free and unencumbered software released into the public domain.",
    "",
    "Anyone is free to copy, modify, publish, use, compile, sell, or distribute this software, either in source code",
    "form or as a compiled binary, for any purpose, commercial or non-commercial, and by any means.",
    "",
    "THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND.",
  ].join("\n");
  const TEXTS: Record<string, string> = { MIT: MIT_TEXT, ISC: ISC_TEXT, Unlicense: UNLICENSE_TEXT };

  const notices = (rows: string, sections: string): string => `# Notices\n\n| Package | Version | Licence |\n|---|---|---|\n${rows}\n${sections}`;
  const row = (name: string, version: string, licence: string): string => `| [${name}](#x) | ${version} | ${licence} |\n`;
  const section = (name: string, version: string, licence: string, text = TEXTS[licence] ?? ""): string =>
    `## ${name} ${version}\n\n- Licence: ${licence}\n- Source: [https://example.invalid/${name}](https://example.invalid/${name})\n\n\`\`\`text\n## not a heading\n${text}\n\`\`\`\n\n`;

  it("catches notices that are missing a package, list another version or licence, or list one that does not ship", () => {
    const lock = lockOf({
      "node_modules/a": { version: "1.0.0", license: "MIT" },
      "node_modules/b": { version: "2.0.0", license: "ISC" },
      "node_modules/headers": { version: "3.0.0", license: "MIT" },
      "node_modules/tool": { version: "9.0.0", license: "MIT", dev: true },
      "node_modules/stub": { link: true, resolved: "vendor/stub" },
      "vendor/stub": { version: "0.0.1", license: "Apache-2.0" },
    });
    const notBundled = { headers: "never loaded by any JavaScript" };
    const good = notices(row("a", "1.0.0", "MIT") + row("b", "2.0.0", "ISC"), section("a", "1.0.0", "MIT") + section("b", "2.0.0", "ISC"));
    expect(noticesProblems(lock, good, none, notBundled)).toEqual([]);

    const missing = notices(row("a", "1.0.0", "MIT"), section("a", "1.0.0", "MIT"));
    expect(noticesProblems(lock, missing, none, notBundled)).toEqual([
      "b 2.0.0: ships but has no row in the notices table",
      "b 2.0.0: ships but has no section in the notices",
    ]);

    const oldVersion = notices(row("a", "1.0.0", "MIT") + row("b", "1.9.0", "ISC"), section("a", "1.0.0", "MIT") + section("b", "1.9.0", "ISC"));
    expect(noticesProblems(lock, oldVersion, none, notBundled)).toEqual([
      "b 2.0.0: ships but has no row in the notices table",
      "b 2.0.0: ships but has no section in the notices",
      "b 1.9.0: in the notices but not a package that ships at that version",
    ]);

    const wrongLicence = notices(
      row("a", "1.0.0", "MIT") + row("b", "2.0.0", "MIT") + row("tool", "9.0.0", "MIT"),
      section("a", "1.0.0", "MIT") + section("b", "2.0.0", "MIT"),
    );
    expect(noticesProblems(lock, wrongLicence, none, notBundled)).toEqual([
      'b 2.0.0: the notices table says licence "MIT", the lockfile "ISC"',
      'b 2.0.0: the notices say licence "MIT", the lockfile "ISC"',
      "b 2.0.0: the licence text is not the ISC text",
      "tool 9.0.0: in the notices but not a package that ships at that version",
    ]);

    // Without the not-bundled entry, "headers" must be listed; a not-bundled name that is not
    // installed is itself a problem.
    expect(noticesProblems(lock, good, none, {})).toEqual([
      "headers 3.0.0: ships but has no row in the notices table",
      "headers 3.0.0: ships but has no section in the notices",
    ]);
    expect(noticesProblems(lock, good, none, { ...notBundled, gone: "removed long ago" })).toEqual([
      "gone: listed as not bundled but not a non-dev lockfile entry",
    ]);
  });

  it("catches a section without its source, without its licence text, or with a text that is short, of another licence or without its copyright line", () => {
    const lock = lockOf({
      "node_modules/a": { version: "1.0.0", license: "MIT" },
      "node_modules/pd": { version: "0.1.0", license: "Unlicense" },
      "node_modules/either": { version: "4.0.0", license: "(ISC OR Apache-2.0)" },
    });
    const rows = row("a", "1.0.0", "MIT") + row("pd", "0.1.0", "Unlicense") + row("either", "4.0.0", "(ISC OR Apache-2.0)");
    const pd = section("pd", "0.1.0", "Unlicense");
    const either = section("either", "4.0.0", "(ISC OR Apache-2.0)", ISC_TEXT);
    const check = (a: string): string[] => noticesProblems(lock, notices(rows, a + pd + either), none, {});

    // The good case: an MIT text with its copyright line, the Unlicense's dedication (no
    // copyright line), and an OR licence whose text is one of its alternatives.
    expect(check(section("a", "1.0.0", "MIT"))).toEqual([]);

    expect(check(section("a", "1.0.0", "MIT").replace(/^- Source: .*\n/m, ""))).toEqual([
      'a 1.0.0: the section has no "- Source:" line with an https link',
    ]);
    expect(check(section("a", "1.0.0", "MIT").replace("https://example.invalid/a)", "http://example.invalid/a)"))).toEqual([
      'a 1.0.0: the section has no "- Source:" line with an https link',
    ]);
    expect(check("## a 1.0.0\n\n- Licence: MIT\n- Source: [x](https://example.invalid/a)\n\n")).toEqual([
      "a 1.0.0: the section has no fenced licence text",
    ]);
    // An unclosed fence (last in the file, so it swallows no other section) holds no complete block.
    const unclosed = `## a 1.0.0\n\n- Licence: MIT\n- Source: [x](https://example.invalid/a)\n\n\`\`\`text\n${MIT_TEXT}\n`;
    expect(noticesProblems(lock, notices(rows, pd + either + unclosed), none, {})).toEqual(["a 1.0.0: the section has no fenced licence text"]);
    expect(check(section("a", "1.0.0", "MIT").replace("\n\n```text", `\n\n\`\`\`text\n${MIT_TEXT}\n\`\`\`\n\n\`\`\`text`))).toEqual([
      "a 1.0.0: the section has 2 fenced blocks, not one",
    ]);
    expect(check(section("a", "1.0.0", "MIT", "MIT License\n\nCopyright (c) 2020 Example Author"))).toEqual([
      "a 1.0.0: the licence text is 63 characters, too short to be the full text",
      "a 1.0.0: the licence text is not the MIT text",
    ]);
    expect(check(section("a", "1.0.0", "MIT", MIT_TEXT.replace("Copyright (c) 2020 Example Author", "")))).toEqual([
      "a 1.0.0: the licence text has no copyright line",
    ]);
    expect(check(section("a", "1.0.0", "MIT", UNLICENSE_TEXT))).toEqual([
      "a 1.0.0: the licence text is not the MIT text",
      "a 1.0.0: the licence text has no copyright line",
    ]);
    const noDedication = section("pd", "0.1.0", "Unlicense", UNLICENSE_TEXT.replace("released into the public domain", "released freely"));
    expect(noticesProblems(lock, notices(rows, section("a", "1.0.0", "MIT") + noDedication + either), none, {})).toEqual([
      "pd 0.1.0: the licence text is not the Unlicense text",
      "pd 0.1.0: the licence text has no public-domain dedication",
    ]);
  });
});
