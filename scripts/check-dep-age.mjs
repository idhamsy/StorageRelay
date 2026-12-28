#!/usr/bin/env node
// Dependency age audit: every package in package-lock.json must have been published more
// than `--days` (default 14) × 24 h before "now" (exactly 14.000 days old is still too new).
// Freshly published versions are the main supply-chain attack window. "Now" is the current time, or with `--as-of YYYY-MM-DD` the
// first instant of that UTC day (00:00:00Z) — the strict reading, where packages look
// youngest. CI runs without --as-of, i.e. against the real clock.
//
//   node scripts/check-dep-age.mjs [--days 14] [--as-of YYYY-MM-DD] [--lock path/to/package-lock.json]
//   node scripts/check-dep-age.mjs --self-test
//
// `--self-test` must be the only argument: combined with any other, the usage line is printed
// and the script exits 2.
//
// `--lock` audits another lockfile (e.g. a separate project's own path/to/package-lock.json); a
// relative path resolves against the current directory. Default: the repo root lockfile.
//
// Prints every offending name@version and exits 1 if there is any (or if a publish time
// cannot be determined — the audit fails closed). Exits 0 when clean.
//
// Publish times come straight from the public registry's packument
// (`GET https://registry.npmjs.org/<name>`) with `fetch`, all inside this one process. (It used
// to spawn `npm view <name> time` per package: a full npm CLI boot each, which pegged every
// core for a ~170-package lockfile.) Each request, body included, is cut after 30 s, it is
// tried at most 3 times, and no request starts more than 300 s after the first: an unreachable
// registry makes the audit fail closed ("publish time unavailable (... timed out ...)"), never
// hang.
//
// npm's effective registry (`npm config get registry`, always asked of npm, run in the audited
// lockfile's directory with this process's environment; local, no network) must be `https://`
// (plain `http://` only for localhost) and exactly https://registry.npmjs.org/: that value
// covers every place npm reads it from (the environment, ~/.npmrc, the project's and the global
// .npmrc). npm never reads the registry from package-lock.json, so the lockfile cannot
// influence it. The `.npmrc` allowlist and the npm-shrinkwrap.json check below run first (as
// plain file reads, so npm never parses an unvetted `.npmrc`), then this check, all before the
// lockfile is read and before any registry request; any problem there ends the run at once
// (exit 1, "refused before any registry request").
//
// Not honoured, unlike `npm view`: per-scope registries and auth tokens. Every name is looked
// up on the public registry, anonymously; a registry that wants auth answers 401 and the audit
// fails closed. This repository uses only the public registry.
//
// Every lockfile entry must also resolve to https://registry.npmjs.org/:
// `resolved` must be exactly the registry tarball of the entry's own name and version. A git
// URL, a tarball elsewhere (including a look-alike host such as `registry.npmjs.org.evil`), or a
// missing `resolved` is a violation: the publish date of that name on the registry says nothing
// about what was really installed.
//
// What is bound, per entry: the name (the last `node_modules/` segment of its key; it must look
// like a registry package name, so no `.`/`..` segment can make the tarball URL point
// elsewhere), the version, the tarball URL (exactly
// `<registry><name>/-/<name without scope>-<version>.tgz`, nothing before or after it) and the
// integrity (exactly one `sha512-` value, and exactly the `dist.integrity` the public
// registry's packument gives for that version, so the content is bound to the public registry
// whatever a proxy, a CA setting or a mirror did to the download). Why: `npm ci` installs whatever tarball and whatever
// link the lockfile names, and `ignore-scripts` does not help, since the code runs when it is
// imported, inside the Worker that holds the keys. Without the binding, an entry could keep an
// old name@version (which passes the age check) and name a freshly published tarball of
// another package. Links and keys without `node_modules/` (the root and the local sources) are
// allowlisted for this repository's own lockfile: only `@storagerelay/cli` -> `packages/cli`,
// `@storagerelay/crypto` -> `packages/crypto` and `cpu-features` -> `vendor/cpu-features-stub`.
// With `--lock` (another project's lockfile) there is no allowlist and the audit fails closed:
// every link and every local key except the root is a violation.
//
// Everything this repository's lockfile does not use is refused rather than reasoned about
// (fail closed): an aliased entry (`name` differs from its key), a bundled entry (`inBundle`;
// with `--lock` one is accepted only when nested under its parent's node_modules and carrying
// no `resolved` or `integrity` of its own), a local or root entry with `resolved`, `integrity`,
// `inBundle` or `link`, a lockfileVersion other than 3, an `npm-shrinkwrap.json` beside the
// audited lockfile (npm would install from it instead), and any line of the `.npmrc` beside it
// that is not blank, a comment or exactly `ignore-scripts=true` (an allowlist: `.npmrc` can
// move or unverify the download without naming a registry, e.g. `https-proxy=`,
// `strict-ssl=false`, `ca=`, `cafile=`, and npm's ini accepts spellings a key scan would miss;
// lines end at `\r\n`, `\r` or `\n`, as for npm). For this repository's own lockfile the
// `.npmrc` must also exist and hold `ignore-scripts=true`: deleting either would turn every
// dependency's install script back on with the gate green.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const DAY_MS = 86_400_000;
const CONCURRENCY = 8;

function usage(message) {
  if (message) console.error(`check-dep-age: ${message}`);
  console.error(
    "usage: node scripts/check-dep-age.mjs [--days N] [--as-of YYYY-MM-DD] [--lock PATH] | --self-test",
  );
  process.exit(2);
}

const DEFAULT_LOCK = fileURLToPath(new URL("../package-lock.json", import.meta.url));

/** The lockfile to audit: `--lock PATH` resolved against `cwd`, else the repo root lockfile. */
function lockPathFor(lockArg, cwd) {
  return lockArg === null ? DEFAULT_LOCK : resolve(cwd, lockArg);
}

function parseArgs(argv) {
  let days = 14;
  let asOf = null;
  let lock = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = argv[i + 1];
    if (arg === "--days") {
      if (value === undefined || !/^\d+$/.test(value)) usage("--days needs a whole number");
      days = Number(value);
      i++;
    } else if (arg === "--as-of") {
      if (value === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(value)) usage("--as-of needs YYYY-MM-DD");
      asOf = value;
      i++;
    } else if (arg === "--lock") {
      if (value === undefined || value.startsWith("--")) usage("--lock needs a path");
      lock = value;
      i++;
    } else {
      usage(`unknown argument ${arg}`);
    }
  }
  const lockPath = lockPathFor(lock, process.cwd());
  if (asOf === null) {
    const nowMs = Date.now();
    return { days, nowMs, label: new Date(nowMs).toISOString(), lockPath };
  }
  const nowMs = asOfInstant(asOf);
  if (Number.isNaN(nowMs)) usage(`invalid date ${asOf}`);
  return { days, nowMs, label: new Date(nowMs).toISOString(), lockPath };
}

/** "Now" for `--as-of YYYY-MM-DD`: the start of that UTC day (strict), or NaN if invalid. */
function asOfInstant(asOf) {
  const ms = Date.parse(`${asOf}T00:00:00Z`);
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== asOf) return NaN;
  return ms;
}

/**
 * True unless a version published at `publishedMs` is more than `days` × 24 h old at `nowMs`:
 * exactly `days` × 24 h is still too new (the rule is *more than* 14 days).
 */
function tooNew(publishedMs, nowMs, days) {
  return nowMs - publishedMs <= days * DAY_MS;
}

const PUBLIC_REGISTRY = "https://registry.npmjs.org/";

/** This repository's lockfile only: link keys and their one allowed target. */
const KNOWN_LINKS = new Map([
  ["node_modules/@storagerelay/cli", "packages/cli"],
  ["node_modules/@storagerelay/crypto", "packages/crypto"],
  ["node_modules/cpu-features", "vendor/cpu-features-stub"],
]);
/** This repository's lockfile only: keys without node_modules/ (the root and the three local sources). */
const KNOWN_LOCAL_KEYS = new Set(["", "packages/cli", "packages/crypto", "vendor/cpu-features-stub"]);
/** The allowlists above, for this repository's own lockfile. */
const KNOWN = { links: KNOWN_LINKS, localKeys: KNOWN_LOCAL_KEYS };
/** Exactly one sha512 value (88 base64 characters), nothing else in the field. */
const SHA512_INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;
/**
 * A registry package name: an optional `@scope/` and one name, neither starting with `.` or
 * `_`, URL-safe characters only. No other `/`, no `.`/`..` segment, no `%`, `?` or `#`, so the
 * tarball URL built from it cannot be steered to another path.
 */
const PACKAGE_NAME = /^(?:@[A-Za-z0-9~-][A-Za-z0-9._~-]*\/)?[A-Za-z0-9~-][A-Za-z0-9._~-]*$/;
/** A version as it appears in a tarball name: semver characters only (no `/`, `%`, `?`, `#`). */
const PACKAGE_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/;

/** The package a lockfile key installs: its last `node_modules/` segment (aliases are refused). */
function keyName(path) {
  return path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
}

/** Fields that would make a local or root entry install something other than its own source. */
const NOT_ON_LOCAL_ENTRIES = ["resolved", "integrity", "inBundle", "link"];

/** The public registry's tarball URL of `name@version`. */
function tarballUrl(name, version) {
  return `${PUBLIC_REGISTRY}${name}/-/${name.slice(name.indexOf("/") + 1)}-${version}.tgz`;
}

/**
 * Why this lockfile entry cannot be judged by its name's publish dates, or null. `known` is
 * { links: Map, localKeys: Set } for the repository's own lockfile, or null for a `--lock` file
 * (then every link, every bundled entry not nested under its parent or carrying a source of its
 * own, and every non-root local key is a problem). Whatever this repository's lockfile does not
 * use (aliases, bundled entries) is refused rather than reasoned about.
 */
function entryProblem(path, entry, known) {
  if (!path.includes("node_modules/")) {
    // The root ("") of any lockfile, and this repository's own local sources: never a tarball,
    // a bundle or a link.
    if (!(path === "" || known?.localKeys.has(path))) return "unexpected local entry in the lockfile";
    if (NOT_ON_LOCAL_ENTRIES.some((field) => Object.hasOwn(entry, field))) {
      return "local entry with a `resolved`, `integrity`, `inBundle` or `link` field";
    }
    return null;
  }
  if (entry.link) {
    if (typeof entry.resolved === "string" && known?.links.get(path) === entry.resolved) return null;
    return `link to ${entry.resolved} is not one this repository allows`;
  }
  if (!entry.version) throw new Error(`${path} has no version in package-lock.json`);
  const name = keyName(path);
  // An alias installs `entry.name` under another key; this lockfile has none, so refuse it.
  if (Object.hasOwn(entry, "name") && entry.name !== name) return "aliased entry (its `name` differs from its key)";
  if (entry.inBundle) {
    // Comes inside its parent's tarball, which the parent's entry binds. This repository's
    // lockfile has none; another one's must be nested under its parent and carry no source.
    if (known !== null) return "bundled entry (this repository's lockfile has none)";
    if (Object.hasOwn(entry, "resolved") || Object.hasOwn(entry, "integrity")) {
      return "bundled entry with its own `resolved` or `integrity`";
    }
    if (path.indexOf("node_modules/") === path.lastIndexOf("node_modules/")) {
      return "bundled entry not nested under its parent's node_modules";
    }
    return null;
  }
  if (!PACKAGE_NAME.test(name)) return "not a registry package name";
  if (typeof entry.version !== "string" || !PACKAGE_VERSION.test(entry.version)) return "not a registry package version";
  if (typeof entry.resolved !== "string" || entry.resolved === "") return "no `resolved` in the lockfile";
  if (entry.resolved !== tarballUrl(name, entry.version)) {
    return `resolved from ${entry.resolved}, not the registry tarball of ${name}@${entry.version}`;
  }
  if (typeof entry.integrity !== "string" || !SHA512_INTEGRITY.test(entry.integrity)) {
    return "no sha512 integrity in the lockfile";
  }
  return null;
}

/** Why a parsed lockfile cannot be audited at all, or null: lockfileVersion 3 with a `packages` map only. */
function lockShapeError(lock) {
  if (lock === null || typeof lock !== "object" || lock.lockfileVersion !== 3) {
    return "package-lock.json must have lockfileVersion 3";
  }
  if (lock.packages === null || typeof lock.packages !== "object") return "package-lock.json has no `packages` map";
  return null;
}

/**
 * An `npm-shrinkwrap.json` beside the audited lockfile, which npm would install from instead
 * (`exists` is injectable for the self-test), or null.
 */
function shrinkwrapProblem(lockPath, exists = existsSync) {
  const shrinkwrap = join(dirname(lockPath), "npm-shrinkwrap.json");
  if (shrinkwrap === lockPath || !exists(shrinkwrap)) return null;
  return { spec: shrinkwrap, problem: "npm installs from this file, not from the audited lockfile" };
}

/** The one setting the `.npmrc` beside the lockfile may hold. */
const NPMRC_ALLOWED_LINE = "ignore-scripts=true";

/**
 * The 1-based numbers of the `.npmrc` lines that are not blank, not a comment (`#`, `;`) and not
 * exactly `ignore-scripts=true`. An allowlist, not a parser: `.npmrc` can move the tarballs
 * without naming a registry (`https-proxy=`, `strict-ssl=false`, `ca=`, `cafile=`), and npm's
 * `ini` accepts spellings (quoted keys, `[]`, `${VAR}`) a scan for keys would miss. Lines end at
 * `\r\n`, `\r` or `\n`, as for npm's `ini` (a bare `\r` must not hide a setting behind a
 * comment). Line numbers, never values, are returned: a value may carry credentials.
 */
function npmrcRefusedLines(text) {
  const lines = [];
  for (const [i, raw] of text.split(/\r\n|\r|\n/).entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";") || line === NPMRC_ALLOWED_LINE) continue;
    lines.push(i + 1);
  }
  return lines;
}

/**
 * Problems with `.npmrc` text (null: no such file) found at `npmrcPath`. With `required` (this
 * repository's own lockfile) the file must exist and hold `ignore-scripts=true`: deleting it, or
 * the line, would turn every dependency's install script back on with the gate green.
 */
function npmrcProblems(npmrcPath, text, required) {
  if (text === null) {
    return required ? [{ spec: npmrcPath, problem: `missing; it must hold the line ${NPMRC_ALLOWED_LINE}` }] : [];
  }
  const problems = npmrcRefusedLines(text).map((n) => ({
    spec: `${npmrcPath}:${n}`,
    problem: `only blank lines, comments and ${NPMRC_ALLOWED_LINE} are allowed`,
  }));
  const hasLine = text.split(/\r\n|\r|\n/).some((line) => line.trim() === NPMRC_ALLOWED_LINE);
  if (required && !hasLine) problems.push({ spec: npmrcPath, problem: `has no line ${NPMRC_ALLOWED_LINE}` });
  return problems;
}

/**
 * The effective registry (npm's configured one, see `checkRegistry`) unless it is exactly the
 * public registry: then publish dates and tarballs could both come from another host.
 */
function registryProblem(registry) {
  if (registry === PUBLIC_REGISTRY) return null;
  return { spec: "npm registry", problem: `npm's configured registry is not ${PUBLIC_REGISTRY}` };
}

/**
 * name -> Map(version -> Set(integrity)) for every registry package in the parsed lockfile that
 * passed entryProblem, and every entry that did not (those are not looked up).
 */
function lockedPackages(lock, known) {
  const shapeError = lockShapeError(lock);
  if (shapeError !== null) throw new Error(shapeError);
  const byName = new Map();
  const sourceProblems = [];
  for (const [path, entry] of Object.entries(lock.packages)) {
    // Throws for a registry entry without a version, so every one below has one.
    const problem = entryProblem(path, entry, known);
    // "" is the root; paths without node_modules/ are local sources; links point at them.
    const registryEntry = path.includes("node_modules/") && !entry.link;
    if (problem !== null) {
      // Already a violation: its publish date is not looked up.
      sourceProblems.push({ spec: registryEntry ? `${keyName(path)}@${entry.version} (${path})` : path, problem });
    } else if (registryEntry) {
      const name = keyName(path);
      if (!byName.has(name)) byName.set(name, new Map());
      const versions = byName.get(name);
      if (!versions.has(entry.version)) versions.set(entry.version, new Set());
      versions.get(entry.version).add(entry.integrity);
    }
  }
  return { byName, sourceProblems };
}

/**
 * The configured registry as a URL ending in "/". Throws unless it is `https://`, or `http://`
 * on a loopback host (a local test registry): the publish dates must not come over plain http.
 */
function checkRegistry(configured) {
  let url;
  try {
    url = new URL(configured);
  } catch {
    throw new Error(`registry ${JSON.stringify(configured)} is not a URL`);
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!(url.protocol === "https:" || (url.protocol === "http:" && loopback))) {
    throw new Error(`registry ${configured} refused: only https:// (or http:// on localhost) is allowed`);
  }
  return configured.endsWith("/") ? configured : `${configured}/`;
}

/** Packument URL for `name`; a scoped name keeps its `@` and escapes the `/` (`@img%2fsharp`). */
function packumentUrl(registry, name) {
  return `${registry}${name.replaceAll("/", "%2f")}`;
}

const FETCH_TIMEOUT_MS = 30_000;
const FETCH_ATTEMPTS = 3;
/** No packument request starts later than this after the first one: the audit cannot hang. */
const AUDIT_DEADLINE_MS = 300_000;
const NPM_CONFIG_TIMEOUT_MS = 30_000;

/**
 * What to do with an HTTP answer to attempt number `attempt` (1-based): "ok" for 2xx; "retry" for
 * 429 or 5xx while attempts remain; else "fail" (401/403/404 and the like are never retried).
 */
function httpVerdict(status, attempt) {
  if (status >= 200 && status < 300) return "ok";
  const retryable = status === 429 || status >= 500;
  return retryable && attempt < FETCH_ATTEMPTS ? "retry" : "fail";
}

/** Back-off before attempt `attempt + 1`, after a network error or a retryable status. */
const retryDelayMs = (attempt) => 1000 * attempt;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The full packument of `name` on the public registry (the only one an audit fetches from: a
 * run whose effective registry is another stops before any request). Each request,
 * body included, is cut after FETCH_TIMEOUT_MS; no attempt starts after `deadlineMs`. Both fail
 * closed with a fixed text.
 */
async function fetchPackument(name, deadlineMs) {
  const url = packumentUrl(PUBLIC_REGISTRY, name);
  for (let attempt = 1; ; attempt++) {
    if (Date.now() > deadlineMs) throw new Error(`GET ${url}: audit deadline of ${AUDIT_DEADLINE_MS / 1000} s passed`);
    let res;
    try {
      // The full packument: the abbreviated (corgi) form has no `time` field.
      res = await fetch(url, {
        redirect: "error",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      if (attempt >= FETCH_ATTEMPTS) throw new Error(`GET ${url}: ${fetchFailure(err)}`);
      await sleep(retryDelayMs(attempt));
      continue;
    }
    const verdict = httpVerdict(res.status, attempt);
    if (verdict === "ok") {
      try {
        return await res.json();
      } catch (err) {
        throw new Error(`GET ${url}: ${fetchFailure(err)}`);
      }
    }
    await res.body?.cancel();
    if (verdict === "fail") throw new Error(`GET ${url}: HTTP ${res.status}`);
    await sleep(retryDelayMs(attempt));
  }
}

/** Why a request failed: a fixed text for the timeout, else the network error's own message. */
function fetchFailure(err) {
  if (err?.name === "TimeoutError") return `timed out after ${FETCH_TIMEOUT_MS / 1000} s`;
  return err?.cause?.message ?? err?.message ?? String(err);
}

/** Packuments already requested, by name (one request per name per run). */
const packumentCache = new Map();
/** The real inputs of an audit: npm's configuration, the file system and the registry. */
const REAL_IO = {
  /**
   * npm's effective registry for the project in `dir`: `npm config get registry` run there
   * (local, no network; it reads the environment and every .npmrc npm would).
   */
  async configuredRegistry(dir) {
    const { stdout } = await run("npm", ["config", "get", "registry"], { cwd: dir, timeout: NPM_CONFIG_TIMEOUT_MS });
    return stdout.trim();
  },
  /** A text file's content, or null when it does not exist. */
  async readText(path) {
    try {
      return await readFile(path, "utf8");
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
  },
  exists: existsSync,
  /** The full packument of `name` on the public registry, fetched once per name. */
  packument(name, deadlineMs) {
    if (!packumentCache.has(name)) packumentCache.set(name, fetchPackument(name, deadlineMs));
    return packumentCache.get(name);
  },
};

/**
 * The whole audit, its inputs injected (`io`, see REAL_IO; the self-test passes fakes). Order,
 * each step ending the audit at once (`early: true`) on any problem, before the lockfile is read
 * and before any registry request: (1) the `.npmrc` beside the lockfile and an
 * npm-shrinkwrap.json, read as files, so npm never parses an unvetted `.npmrc`; (2) npm's
 * effective registry. Then the lockfile's entries, then the packuments of the entries that
 * passed. Throws when the audit cannot run (exit 2).
 */
async function audit({ days, nowMs, label, lockPath }, io) {
  const known = lockPath === DEFAULT_LOCK ? KNOWN : null;
  const npmrc = join(dirname(lockPath), ".npmrc");
  const files = npmrcProblems(npmrc, await io.readText(npmrc), known !== null);
  const shrinkwrap = shrinkwrapProblem(lockPath, io.exists);
  if (shrinkwrap !== null) files.push(shrinkwrap);
  if (files.length > 0) return { early: true, violations: files, versionCount: 0, packageCount: 0 };
  const registry = registryProblem(checkRegistry(await io.configuredRegistry(dirname(lockPath))));
  if (registry !== null) return { early: true, violations: [registry], versionCount: 0, packageCount: 0 };

  const lockText = await io.readText(lockPath);
  if (lockText === null) throw new Error(`${lockPath} not found`);
  const { byName, sourceProblems } = lockedPackages(JSON.parse(lockText), known);
  const names = [...byName.keys()].sort();
  const deadlineMs = Date.now() + AUDIT_DEADLINE_MS;
  const checked = await mapLimit(names, CONCURRENCY, async (name) => {
    const out = [];
    let packument;
    try {
      packument = await io.packument(name, deadlineMs);
    } catch (err) {
      for (const version of byName.get(name).keys()) {
        out.push({ spec: `${name}@${version}`, problem: `publish time unavailable (${err.message.split("\n")[0]})` });
      }
      return out;
    }
    const times = packument !== null && typeof packument === "object" ? packument.time : undefined;
    for (const [version, integrities] of byName.get(name)) {
      const age = judgeVersion(times, version, nowMs, days, label);
      if (age !== null) out.push({ spec: `${name}@${version}`, problem: age });
      for (const integrity of integrities) {
        const content = judgeIntegrity(packument, version, integrity);
        if (content !== null) out.push({ spec: `${name}@${version}`, problem: content });
      }
    }
    return out;
  });
  const versionCount = [...byName.values()].reduce((n, versions) => n + versions.size, 0);
  return { early: false, violations: [...sourceProblems, ...checked.flat()], versionCount, packageCount: names.length };
}

/**
 * The verdict on one locked version, given the packument's `time` map (anything, as received):
 * null when it is old enough, else the problem. Fails closed: no `time` map, no entry for this
 * version, or a date that does not parse is "publish time unavailable".
 */
function judgeVersion(times, version, nowMs, days, label) {
  const published = times !== null && typeof times === "object" ? times[version] : undefined;
  const publishedMs = typeof published === "string" ? Date.parse(published) : NaN;
  if (Number.isNaN(publishedMs)) return "publish time unavailable";
  if (!tooNew(publishedMs, nowMs, days)) return null;
  const age = ((nowMs - publishedMs) / DAY_MS).toFixed(1);
  return `published ${published} (${age} days before ${label})`;
}

/**
 * The verdict on one locked integrity, given the packument (anything, as received): null when
 * the registry's `versions[version].dist.integrity` is exactly the lockfile's value, else the
 * problem. This binds the tarball's content to the public registry, whatever `.npmrc`, a proxy
 * or a CA setting did to the download. Fails closed: no packument, version, dist or integrity.
 */
function judgeIntegrity(packument, version, integrity) {
  const versions = packument !== null && typeof packument === "object" ? packument.versions : undefined;
  const meta = versions !== null && typeof versions === "object" && Object.hasOwn(versions, version) ? versions[version] : undefined;
  const dist = meta !== null && typeof meta === "object" ? meta.dist : undefined;
  const registryIntegrity = dist !== null && typeof dist === "object" ? dist.integrity : undefined;
  if (typeof registryIntegrity !== "string") return "the registry gives no integrity for this version";
  if (registryIntegrity !== integrity) return "integrity differs from the registry's";
  return null;
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function selfTest() {
  const now = Date.parse("2026-11-05T12:00:00Z");
  const cases = [
    // [age in days, expected tooNew]
    [13.5, true],
    [13.999, true],
    [14.1, false],
    [0, true],
    [-1, true], // published "in the future" (clock skew) is never old enough
    [400, false],
  ];
  let failed = 0;
  for (const [ageDays, expected] of cases) {
    const got = tooNew(now - ageDays * DAY_MS, now, 14);
    const ok = got === expected;
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} published ${ageDays} days ago -> ${got ? "violation" : "allowed"}`);
  }
  // The boundary in milliseconds: exactly 14 × 24 h old is a violation (the rule is *more
  // than* 14 days); one millisecond older is allowed.
  for (const [ageMs, expected] of [
    [14 * DAY_MS, true],
    [14 * DAY_MS + 1, false],
  ]) {
    const got = tooNew(now - ageMs, now, 14);
    const ok = got === expected;
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} published ${ageMs} ms ago -> ${got ? "violation" : "allowed"}`);
  }
  // --as-of resolves to the start of that UTC day (strict): at 2026-11-05T00:00:00Z a version
  // from 2026-10-22T00:00:00Z is exactly 14 days old (too new: the rule is more than 14 days);
  // one second earlier is allowed, and anything published later is too new.
  const asOfStart = asOfInstant("2026-11-05");
  if (asOfStart !== Date.parse("2026-11-05T00:00:00Z") || !Number.isNaN(asOfInstant("2026-02-30"))) {
    failed++;
    console.log("FAIL --as-of parsing");
  }
  for (const [published, expected] of [
    ["2026-10-21T23:59:59Z", false],
    ["2026-10-22T00:00:00Z", true],
    ["2026-10-22T00:00:01Z", true],
    ["2026-10-22T23:59:59Z", true],
  ]) {
    const got = tooNew(Date.parse(published), asOfStart, 14);
    const ok = got === expected;
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} published ${published}, as-of 2026-11-05 -> ${got ? "violation" : "allowed"}`);
  }
  // --lock: default is the repo root lockfile; a relative path resolves against the cwd,
  // an absolute one is used as given.
  for (const [arg, cwd, expected] of [
    [null, "/anywhere", DEFAULT_LOCK],
    ["spikes/sftp/package-lock.json", "/repo", "/repo/spikes/sftp/package-lock.json"],
    ["../x/package-lock.json", "/repo/scripts", "/repo/x/package-lock.json"],
    ["/abs/package-lock.json", "/repo", "/abs/package-lock.json"],
  ]) {
    const got = lockPathFor(arg, cwd);
    const ok = got === expected;
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} --lock ${arg ?? "(default)"} in ${cwd} -> ${got}`);
  }
  // Packument URLs: scoped names escape only the slash.
  for (const [name, expected] of [
    ["lodash", "https://registry.npmjs.org/lodash"],
    ["@img/sharp-linux-x64", "https://registry.npmjs.org/@img%2fsharp-linux-x64"],
  ]) {
    const got = packumentUrl("https://registry.npmjs.org/", name);
    const ok = got === expected;
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} packument ${name} -> ${got}`);
  }
  // HTTP answers: 2xx is used; 429/5xx are retried while attempts remain; anything else fails
  // at once. A failure becomes "publish time unavailable" for every version of that name.
  for (const [status, attempt, expected] of [
    [200, 1, "ok"],
    [401, 1, "fail"],
    [403, 1, "fail"],
    [404, 1, "fail"],
    [304, 1, "fail"],
    [429, 1, "retry"],
    [500, 2, "retry"],
    [503, FETCH_ATTEMPTS, "fail"],
    [429, FETCH_ATTEMPTS, "fail"],
  ]) {
    const got = httpVerdict(status, attempt);
    const ok = got === expected;
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} HTTP ${status} on attempt ${attempt} -> ${got}`);
  }
  if (!(retryDelayMs(1) > 0 && retryDelayMs(2) > retryDelayMs(1))) {
    failed++;
    console.log("FAIL retry back-off must be positive and growing");
  }
  // The per-version judgement fails closed: a missing `time` map, a missing version or an
  // unparseable date is a violation, never a pass.
  const UNAVAILABLE = "publish time unavailable";
  for (const [what, times, expected] of [
    ["old enough", { "1.0.0": "2026-01-01T00:00:00Z" }, null],
    ["too new", { "1.0.0": "2026-11-01T00:00:00Z" }, "published"],
    ["no time map", undefined, UNAVAILABLE],
    ["time map is null", null, UNAVAILABLE],
    ["time map is a string", "2026-01-01T00:00:00Z", UNAVAILABLE],
    ["version missing", { "0.9.0": "2026-01-01T00:00:00Z" }, UNAVAILABLE],
    ["date unparseable", { "1.0.0": "yesterday" }, UNAVAILABLE],
    ["date not a string", { "1.0.0": 1700000000000 }, UNAVAILABLE],
  ]) {
    const got = judgeVersion(times, "1.0.0", now, 14, "now");
    const ok = expected === null ? got === null : typeof got === "string" && got.startsWith(expected);
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} judge: ${what} -> ${got ?? "allowed"}`);
  }
  // Registries: https only, plain http only on loopback.
  for (const [configured, expected] of [
    ["https://registry.npmjs.org/", "https://registry.npmjs.org/"],
    ["https://registry.npmjs.org", "https://registry.npmjs.org/"],
    ["http://localhost:4873", "http://localhost:4873/"],
    ["http://127.0.0.1:4873/", "http://127.0.0.1:4873/"],
    ["http://registry.npmjs.org/", null],
    ["http://localhost.evil.example/", null],
    ["ftp://registry.example/", null],
    ["not a url", null],
  ]) {
    let got;
    try {
      got = checkRegistry(configured);
    } catch {
      got = null;
    }
    const ok = got === expected;
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} registry ${configured} -> ${got ?? "refused"}`);
  }
  // Lockfile sources: only the public registry. This repository's lockfile has no bundled
  // entry, so one is refused (see the entry cases for `--lock`).
  const R = PUBLIC_REGISTRY;
  const I = `sha512-${"A".repeat(86)}==`;
  for (const [what, entry, allowed] of [
    ["public registry", { resolved: "https://registry.npmjs.org/a/-/a-1.0.0.tgz" }, true],
    ["bundled", { inBundle: true }, false],
    ["no resolved", {}, false],
    ["git", { resolved: "git+ssh://git@github.com/x/a.git#abc" }, false],
    ["other tarball", { resolved: "https://example.com/a-1.0.0.tgz" }, false],
    ["look-alike host", { resolved: "https://registry.npmjs.org.evil.example/a/-/a-1.0.0.tgz" }, false],
    ["plain http", { resolved: "http://registry.npmjs.org/a/-/a-1.0.0.tgz" }, false],
  ]) {
    const got = entryProblem("node_modules/a", { version: "1.0.0", integrity: I, ...entry }, KNOWN) === null;
    const ok = got === allowed;
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} source: ${what} -> ${got ? "allowed" : "violation"}`);
  }
  // Each entry is bound to its own registry tarball and a sha512 integrity: an old
  // name@version cannot name another package's (or another version's) tarball. Links and
  // local keys are allowlisted for this repository's lockfile; `--lock` (known = null) allows
  // neither, except the root.
  const hono = (extra) => ({ version: "4.13.16", resolved: `${R}hono/-/hono-4.13.16.tgz`, integrity: I, ...extra });
  const biome = (resolved) => ({ version: "2.6.4", resolved, integrity: I });
  for (const [what, path, entry, known, allowed] of [
    ["hono, its own tarball", "node_modules/hono", hono(), KNOWN, true],
    ["hono naming another package", "node_modules/hono", hono({ resolved: `${R}evil/-/evil-1.0.0.tgz` }), KNOWN, false],
    ["hono naming another version", "node_modules/hono", hono({ resolved: `${R}hono/-/hono-4.13.15.tgz` }), KNOWN, false],
    ["hono tarball with a query", "node_modules/hono", hono({ resolved: `${R}hono/-/hono-4.13.16.tgz?x=1` }), KNOWN, false],
    ["hono on a look-alike host", "node_modules/hono", hono({ resolved: "https://registry.npmjs.org.evil/hono/-/hono-4.13.16.tgz" }), KNOWN, false],
    ["scoped, its own tarball", "node_modules/@biomejs/biome", biome(`${R}@biomejs/biome/-/biome-2.6.4.tgz`), KNOWN, true],
    ["scoped, another scope", "node_modules/@biomejs/biome", biome(`${R}@other/biome/-/biome-2.6.4.tgz`), KNOWN, false],
    ["scoped, another name", "node_modules/@biomejs/biome", biome(`${R}@biomejs/biome/-/cli-2.6.4.tgz`), KNOWN, false],
    ["nested", "node_modules/a/node_modules/hono", hono(), KNOWN, true],
    // Aliases are refused (this lockfile has none), whichever tarball they name.
    ["alias, its target's tarball", "node_modules/foo", hono({ name: "hono" }), KNOWN, false],
    ["alias, the alias's tarball", "node_modules/foo", hono({ name: "hono", resolved: `${R}foo/-/foo-4.13.16.tgz` }), KNOWN, false],
    ["alias under --lock", "node_modules/foo", hono({ name: "hono" }), null, false],
    ["name equal to its key", "node_modules/hono", hono({ name: "hono" }), KNOWN, true],
    ["name not a string", "node_modules/hono", hono({ name: 42 }), KNOWN, false],
    ["alias with dot segments", "node_modules/foo", hono({ name: "hono/../evil", resolved: `${R}hono/../evil/-/../evil-4.13.16.tgz` }), KNOWN, false],
    ["key with dot segments", "node_modules/@x/../hono", hono({ resolved: `${R}@x/../hono/-/../hono-4.13.16.tgz` }), KNOWN, false],
    ["version with a slash", "node_modules/hono", hono({ version: "4.13.16/../../evil", resolved: `${R}hono/-/hono-4.13.16/../../evil.tgz` }), KNOWN, false],
    ["resolved not a string", "node_modules/hono", hono({ resolved: 42 }), KNOWN, false],
    ["integrity missing", "node_modules/hono", hono({ integrity: undefined }), KNOWN, false],
    ["integrity sha1", "node_modules/hono", hono({ integrity: `sha1-${"A".repeat(27)}=` }), KNOWN, false],
    ["integrity short", "node_modules/hono", hono({ integrity: "sha512-short" }), KNOWN, false],
    ["integrity with a second hash", "node_modules/hono", hono({ integrity: `${I} sha1-AAAA` }), KNOWN, false],
    ["allowed link", "node_modules/cpu-features", { link: true, resolved: "vendor/cpu-features-stub" }, KNOWN, true],
    ["allowed link, other target", "node_modules/cpu-features", { link: true, resolved: "vendor/other" }, KNOWN, false],
    ["link not on the list", "node_modules/evil", { link: true, resolved: "packages/cli" }, KNOWN, false],
    ["link under --lock", "node_modules/cpu-features", { link: true, resolved: "vendor/cpu-features-stub" }, null, false],
    ["unknown local key", "packages/evil", { version: "1.0.0" }, KNOWN, false],
    ["known local key", "packages/cli", { name: "@storagerelay/cli", version: "0.1.0" }, KNOWN, true],
    ["local key under --lock", "packages/cli", { name: "@storagerelay/cli", version: "0.1.0" }, null, false],
    ["root under --lock", "", { name: "x", version: "1.0.0" }, null, true],
    // Local and root entries never carry a tarball, a bundle flag or a link.
    ["known local key with resolved", "packages/cli", { name: "@storagerelay/cli", version: "0.1.0", resolved: `${R}hono/-/hono-4.13.16.tgz` }, KNOWN, false],
    ["known local key with integrity", "packages/crypto", { version: "0.1.0", integrity: I }, KNOWN, false],
    ["known local key with inBundle", "vendor/cpu-features-stub", { version: "0.0.10", inBundle: true }, KNOWN, false],
    ["root with link", "", { name: "x", link: true, resolved: "elsewhere" }, KNOWN, false],
    ["root with link only", "", { name: "x", link: true }, KNOWN, false],
    ["root with resolved under --lock", "", { name: "x", resolved: `${R}hono/-/hono-4.13.16.tgz` }, null, false],
    // Bundled entries: none in this repository's lockfile; under --lock only nested and sourceless.
    ["bundled in this lockfile", "node_modules/a/node_modules/b", { version: "1.0.0", inBundle: true }, KNOWN, false],
    ["bundled under --lock", "node_modules/a/node_modules/b", { version: "1.0.0", inBundle: true }, null, true],
    ["bundled with a foreign resolved", "node_modules/a/node_modules/b", { version: "1.0.0", inBundle: true, resolved: `${R}evil/-/evil-1.0.0.tgz` }, null, false],
    ["bundled with integrity", "node_modules/a/node_modules/b", { version: "1.0.0", inBundle: true, integrity: I }, null, false],
    ["bundled, not nested", "node_modules/b", { version: "1.0.0", inBundle: true }, null, false],
  ]) {
    const got = entryProblem(path, entry, known);
    const ok = (got === null) === allowed;
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} entry: ${what} -> ${got ?? "allowed"}`);
  }
  // A registry entry without a version cannot be judged at all: the audit stops.
  let threw = false;
  try {
    entryProblem("node_modules/hono", hono({ version: undefined }), KNOWN);
  } catch {
    threw = true;
  }
  if (!threw) failed++;
  console.log(`${threw ? "ok  " : "FAIL"} entry: no version -> ${threw ? "error" : "no error"}`);
  // The lockfile itself: lockfileVersion 3 with a packages map, nothing else.
  for (const [what, lock, allowed] of [
    ["version 3", { lockfileVersion: 3, packages: {} }, true],
    ["version 2", { lockfileVersion: 2, packages: {} }, false],
    ["version as a string", { lockfileVersion: "3", packages: {} }, false],
    ["no version", { packages: {} }, false],
    ["no packages map", { lockfileVersion: 3 }, false],
    ["not an object", null, false],
  ]) {
    const got = lockShapeError(lock);
    const ok = (got === null) === allowed;
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} lockfile: ${what} -> ${got ?? "allowed"}`);
  }
  // npm-shrinkwrap.json beside the audited lockfile wins over it: refused.
  const present = (p) => p === "/repo/npm-shrinkwrap.json";
  for (const [what, lockPath, allowed] of [
    ["shrinkwrap beside the lockfile", "/repo/package-lock.json", false],
    ["no shrinkwrap", "/other/package-lock.json", true],
    ["auditing the shrinkwrap itself", "/repo/npm-shrinkwrap.json", true],
  ]) {
    const got = shrinkwrapProblem(lockPath, present);
    const ok = (got === null) === allowed;
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} ${what} -> ${got === null ? "allowed" : got.problem}`);
  }
  // .npmrc: an allowlist. Only blank lines, comments and exactly `ignore-scripts=true`.
  const REPO_NPMRC =
    "# No dependency's lifecycle script runs: preinstall, install, postinstall and prepare are all\n" +
    "# skipped, for every package.\n" +
    "# `npm run <script>` still runs the script you name.\n" +
    "ignore-scripts=true\n";
  for (const [what, text, allowed] of [
    ["this repository's .npmrc (comments and ignore-scripts=true)", REPO_NPMRC, true],
    ["blank and comment lines only", "\n  \n# a\n; b\n   # c\r\n", true],
    ["https-proxy", "ignore-scripts=true\nhttps-proxy=http://attacker.example:8080\n", false],
    ["proxy", "proxy=http://attacker.example:8080\n", false],
    ["strict-ssl off", "strict-ssl=false\n", false],
    ["cafile", "cafile=./ca.pem\n", false],
    ["ca", "ca=-----BEGIN CERTIFICATE-----\n", false],
    ["quoted registry key", '"registry"=https://example.invalid/\n', false],
    ["exact public registry line", "registry=https://registry.npmjs.org/\n", false],
    ["env-expanded key", `\${X}=https://example.invalid/\n`, false],
    ["auth token line", "//registry.npmjs.org/:_authToken=x\n", false],
    ["ignore-scripts off", "ignore-scripts=false\n", false],
    ["ignore-scripts spaced", "ignore-scripts = true\n", false],
    ["setting behind a bare CR", "# x\rhttps-proxy=http://127.0.0.1:9", false],
    ["comment, bare CR, ignore-scripts", "# x\rignore-scripts=true\r", true],
  ]) {
    const got = npmrcRefusedLines(text);
    const ok = (got.length === 0) === allowed;
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} .npmrc: ${what} -> ${got.length === 0 ? "allowed" : `line ${got.join(", ")}`}`);
  }
  // This repository's .npmrc is required: it must exist and hold ignore-scripts=true.
  for (const [what, text, required, wantProblems] of [
    ["repo .npmrc, required", REPO_NPMRC, true, 0],
    ["missing, required", null, true, 1],
    ["missing, --lock", null, false, 0],
    ["comments only, required", "# nothing\n", true, 1],
    ["comments only, --lock", "# nothing\n", false, 0],
    ["ignore-scripts only in a comment, required", "# ignore-scripts=true\n", true, 1],
    ["refused line and no ignore-scripts, required", "strict-ssl=false\n", true, 2],
  ]) {
    const got = npmrcProblems("/r/.npmrc", text, required);
    const ok = got.length === wantProblems;
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} .npmrc file: ${what} -> ${got.length} problem(s)`);
  }
  // The effective registry must be exactly the public one.
  for (const [registry, allowed] of [
    [PUBLIC_REGISTRY, true],
    ["https://npm.example.test/", false],
    ["https://registry.npmjs.org.evil/", false],
    ["http://localhost:4873/", false],
  ]) {
    const got = registryProblem(registry);
    const ok = (got === null) === allowed;
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} effective registry ${registry} -> ${got === null ? "allowed" : "violation"}`);
  }
  // Content: the lockfile's integrity must equal the public registry's for that version.
  const packumentWith = (integrity) => ({
    time: { "4.13.16": "2020-01-01T00:00:00Z" },
    versions: { "4.13.16": { dist: integrity === undefined ? {} : { integrity } } },
  });
  const J = `sha512-${"B".repeat(86)}==`;
  for (const [what, packument, allowed] of [
    ["equal", packumentWith(I), true],
    ["different", packumentWith(J), false],
    ["registry has no integrity", packumentWith(undefined), false],
    ["registry has only a sha1", packumentWith(`sha1-${"A".repeat(27)}=`), false],
    ["version missing", { time: {}, versions: {} }, false],
    ["no versions map", { time: {} }, false],
    ["packument not an object", "nope", false],
    ["version inherited, not own", { versions: Object.create({ "4.13.16": { dist: { integrity: I } } }) }, false],
  ]) {
    const got = judgeIntegrity(packument, "4.13.16", I);
    const ok = (got === null) === allowed;
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} integrity: ${what} -> ${got ?? "allowed"}`);
  }
  // The audit's order: a refused registry, shrinkwrap or .npmrc ends it before the lockfile is
  // read and before any registry request; a refused lockfile entry is not looked up; a looked-up
  // entry is judged on age and on integrity (fake inputs; `fetched` records every lookup).
  const lockOf = (entry) => JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "x" }, "node_modules/hono": entry } });
  const lockText = lockOf(hono());
  const fakeLock = "/t/package-lock.json";
  for (const [what, configured, files, packument, wantEarly, wantViolations, wantFetched, wantAsked] of [
    ["registry not public", "https://example.invalid/", { [fakeLock]: lockText }, packumentWith(I), true, 1, 0, 1],
    ["registry plain-http localhost", "http://localhost:4873", { [fakeLock]: lockText }, packumentWith(I), true, 1, 0, 1],
    ["quoted .npmrc registry key", R, { [fakeLock]: lockText, "/t/.npmrc": '"registry"=https://example.invalid/\n' }, packumentWith(I), true, 1, 0, 0],
    ["https-proxy in .npmrc", R, { [fakeLock]: lockText, "/t/.npmrc": "ignore-scripts=true\nhttps-proxy=http://attacker.example:8080\n" }, packumentWith(I), true, 1, 0, 0],
    ["npm-shrinkwrap.json beside", R, { [fakeLock]: lockText, "/t/npm-shrinkwrap.json": "{}" }, packumentWith(I), true, 1, 0, 0],
    ["registry and .npmrc both refused", "https://example.invalid/", { [fakeLock]: "not read", "/t/.npmrc": "registry[]=x\n" }, packumentWith(I), true, 1, 0, 0],
    ["refused lockfile entry", R, { [fakeLock]: lockOf(hono({ resolved: `${R}evil/-/evil-1.0.0.tgz` })) }, packumentWith(I), false, 1, 0, 1],
    ["integrity differs from the registry", R, { [fakeLock]: lockText }, packumentWith(J), false, 1, 1, 1],
    ["registry has no integrity", R, { [fakeLock]: lockText }, packumentWith(undefined), false, 1, 1, 1],
    ["clean", "https://registry.npmjs.org", { [fakeLock]: lockText, "/t/.npmrc": REPO_NPMRC }, packumentWith(I), false, 0, 1, 1],
    [".npmrc hiding a setting behind a bare CR", R, { [fakeLock]: lockText, "/t/.npmrc": "# x\rhttps-proxy=http://127.0.0.1:9\n" }, packumentWith(I), true, 1, 0, 0],
  ]) {
    const fetched = [];
    let asked = 0;
    const io = {
      configuredRegistry: async () => {
        asked++;
        return configured;
      },
      readText: async (path) => files[path] ?? null,
      exists: (path) => Object.hasOwn(files, path),
      packument: async (name) => {
        fetched.push(name);
        return packument;
      },
    };
    let got;
    try {
      got = await audit({ days: 14, nowMs: now, label: "now", lockPath: fakeLock }, io);
    } catch (err) {
      got = { early: "threw", violations: [err], versionCount: 0, packageCount: 0 };
    }
    const ok =
      got.early === wantEarly &&
      got.violations.length === wantViolations &&
      fetched.length === wantFetched &&
      asked === wantAsked;
    if (!ok) failed++;
    console.log(
      `${ok ? "ok  " : "FAIL"} audit: ${what} -> ${got.early === true ? "refused early" : `early=${got.early}`}, ` +
        `${got.violations.length} violation(s), ${fetched.length} lookup(s), npm asked ${asked} time(s)`,
    );
  }
  // A lookup never hangs: past the deadline no request starts, and a timeout has a fixed text.
  let deadlineText = "";
  try {
    await fetchPackument("hono", 0);
  } catch (err) {
    deadlineText = err.message;
  }
  const deadlineOk = deadlineText.includes("audit deadline");
  if (!deadlineOk) failed++;
  console.log(`${deadlineOk ? "ok  " : "FAIL"} lookup after the deadline -> ${deadlineText || "no error"}`);
  const timeoutText = fetchFailure(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  const timeoutOk = timeoutText === `timed out after ${FETCH_TIMEOUT_MS / 1000} s`;
  if (!timeoutOk) failed++;
  console.log(`${timeoutOk ? "ok  " : "FAIL"} request timeout -> ${timeoutText}`);
  console.log(`check-dep-age self-test: ${failed === 0 ? "passed" : `${failed} failed`}`);
  process.exit(failed === 0 ? 0 : 1);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--self-test")) {
    if (args.length !== 1) usage("--self-test takes no other argument");
    await selfTest();
  }
  const options = parseArgs(args);
  const { early, violations, versionCount, packageCount } = await audit(options, REAL_IO);
  for (const v of violations) console.log(`${v.spec}: ${v.problem}`);
  if (early) {
    // Nothing was fetched: the registry or the files beside the lockfile are refused.
    console.log(`check-dep-age: refused before any registry request (${options.lockPath}): ${violations.length} violation(s)`);
  } else {
    console.log(
      `check-dep-age: ${versionCount} versions of ${packageCount} packages checked against ${options.label} ` +
        `(min age ${options.days} days, ${options.lockPath}): ${violations.length} violation(s)`,
    );
  }
  process.exit(violations.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(`check-dep-age: ${err.stack ?? err}`);
  process.exit(2);
});
