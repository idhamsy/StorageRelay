// Deployment configuration: the values the Global Constraints fix in wrangler.jsonc, the secrets
// the deploy button prompts for (.dev.vars.example) and their descriptions (package.json).
import { describe, expect, it } from "vitest";
import { ENDPOINT_HOST_REFUSED, parseServiceUrl } from "../../src/providers/http.js";
import devVarsExample from "../../.dev.vars.example?raw";
import ciSource from "../../.github/workflows/ci.yml?raw";
import gitignoreSource from "../../.gitignore?raw";
import readmeSource from "../../README.md?raw";
import npmrcSource from "../../.npmrc?raw";
import packageSource from "../../package.json?raw";
import packageLockSource from "../../package-lock.json?raw";
import cpuFeaturesStubSource from "../../vendor/cpu-features-stub/package.json?raw";
import wranglerSource from "../../wrangler.jsonc?raw";

/** JSONC to JSON: drops comments (outside strings) and trailing commas, then parses. */
function parseJsonc(text: string): unknown {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      const startAt = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      out += text.slice(startAt, i + 1);
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (ch === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
      if (i === 0) throw new SyntaxError("unterminated comment");
    } else {
      out += ch;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/** Every object key anywhere in a parsed JSON value. */
function keysDeep(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysDeep);
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([k, v]) => [k, ...keysDeep(v)]);
  }
  return [];
}

interface WranglerConfig {
  name: string;
  main: string;
  compatibility_date: string;
  compatibility_flags: string[];
  keep_vars?: boolean;
  preview_urls?: boolean;
  limits: { cpu_ms: number; subrequests: number };
  d1_databases: { binding: string; database_name: string; database_id: string; migrations_dir: string }[];
  triggers: { crons: string[] };
  workflows: { name: string; binding: string; class_name: string; limits: { steps: number } }[];
  vars?: Record<string, string>;
  define?: Record<string, string>;
  alias?: Record<string, string>;
}

const wrangler = parseJsonc(wranglerSource) as WranglerConfig;

/** `KEY=value` lines of a dotenv file, comments and blank lines skipped. */
function dotenvEntries(text: string): [string, string][] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => {
      const eq = line.indexOf("=");
      return [line.slice(0, eq), line.slice(eq + 1)];
    });
}

describe("wrangler.jsonc", () => {
  it("has the runtime settings from the Global Constraints", () => {
    expect(wrangler.name).toBe("storagerelay");
    expect(wrangler.main).toBe("src/index.ts");
    expect(wrangler.compatibility_date).toBe("2026-10-15");
    // global_fetch_strictly_public: SSRF hardening (final review M8, controller ruling).
    expect(wrangler.compatibility_flags).toEqual(["nodejs_compat", "global_fetch_strictly_public"]);
  });

  it("compiles the engine's test seams out of a deployed Worker (M6)", () => {
    expect(wrangler.define).toEqual({ __STORAGERELAY_TEST_SEAMS__: "false" });
  });

  it("raises the CPU and subrequest limits", () => {
    expect(wrangler.limits).toEqual({ cpu_ms: 300000, subrequests: 10000000 });
  });

  it("declares no `assets` block and no `ASSETS` binding: the UI is in the bundle, behind the Access check", () => {
    // Static Assets in front of the Worker would also hide `ctx.access` from it.
    expect(keysDeep(wrangler)).not.toContain("assets");
    expect(wranglerSource).not.toContain("ASSETS");
  });

  it("declares no `access` block: it would simulate a signed-in person under wrangler dev", () => {
    expect(keysDeep(wrangler)).not.toContain("access");
  });

  it("binds D1 as DB with a placeholder id the deploy button replaces", () => {
    expect(wrangler.d1_databases).toEqual([
      {
        binding: "DB",
        database_name: "storagerelay",
        database_id: "00000000-0000-0000-0000-000000000000",
        migrations_dir: "migrations",
      },
    ]);
  });

  it("binds the TransferRun Workflow with a raised step limit", () => {
    expect(wrangler.workflows).toEqual([
      { name: "storagerelay-transfer-run", binding: "TRANSFER_RUN", class_name: "TransferRun", limits: { steps: 25000 } },
    ]);
  });

  it("runs the schedule tick every 5 minutes", () => {
    expect(wrangler.triggers).toEqual({ crons: ["*/5 * * * *"] });
  });

  it("ships the send_email binding as a commented line only: email notifications are opt-in (email plan R1)", () => {
    expect(keysDeep(wrangler)).not.toContain("send_email");
    expect(wranglerSource).toContain('  // "send_email": [{ "name": "EMAIL" }],\n');
  });

  it("keeps the workers.dev default: Worker-level Access covers it (docs/deploy.md)", () => {
    expect(keysDeep(wrangler)).not.toContain("workers_dev");
    expect(keysDeep(wrangler)).not.toContain("routes");
  });

  it("keeps the Access vars set in the dashboard across deploys, and serves no preview URLs", () => {
    // Without keep_vars, every `wrangler deploy` (and every Workers Builds push) would delete the
    // variables of a v0.1.0 deployment and lock the app behind the setup page again.
    expect(wrangler.keep_vars).toBe(true);
    expect(wrangler.preview_urls).toBe(false);
  });

  it("declares no secrets, no Access vars and no dev-only flags", () => {
    const keys = keysDeep(wrangler);
    for (const name of ["MASTER_KEY", "APP_SECRET", "ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "ALLOWED_EMAILS", "DEV_BYPASS_ACCESS", "ALLOW_LOCAL_HTTP"]) {
      expect(keys, name).not.toContain(name);
    }
  });

  it("wrangler.jsonc declares exactly one alias, ssh2's poly1305 module to the in-repo stub, and no __dirname define", () => {
    // poly1305's WASM start-up is refused by workerd and ssh2 waits for it before every connect
    // (vendor/ssh2-poly1305-stub.cjs). cpu-features resolves to its stub as a root dependency and
    // __dirname is set by src/providers/sftp-prelude.ts: neither needs a bundler setting.
    expect(wrangler.alias).toEqual({ "./crypto/poly1305.js": "./vendor/ssh2-poly1305-stub.cjs" });
    expect(Object.keys(wrangler.define ?? {})).not.toContain("__dirname");
  });

  it("production config rejects plain http, and localhost even over https", () => {
    const vars = wrangler.vars ?? {};
    for (const url of ["http://localhost:9000", "http://127.0.0.1:9000/", "http://s3.fake.test", "http://example.com"]) {
      expect(parseServiceUrl(url, vars), url).toEqual({ problem: "must be an https URL" });
    }
    expect(parseServiceUrl("https://localhost:9000", vars)).toEqual({ problem: ENDPOINT_HOST_REFUSED, hostNotAllowed: true });
  });
});

describe(".dev.vars.example", () => {
  const entries = dotenvEntries(devVarsExample);

  it("lists exactly the three values the Deploy page asks for, with no value", () => {
    expect(entries).toEqual([
      ["MASTER_KEY", ""],
      ["APP_SECRET", ""],
      ["ALLOWED_EMAILS", ""],
    ]);
  });

  it("says what ALLOWED_EMAILS is, right above it", () => {
    expect(devVarsExample).toContain(
      "# The one email address that may use the deployed app: the address you sign in to Cloudflare\n" +
        "# with. A whole address: no wildcards, no domains, no second address.\n" +
        "# Local preview with DEV_BYPASS_ACCESS=true does not need it: leave it empty there.\n" +
        "ALLOWED_EMAILS=\n",
    );
  });

  it("explains how to generate the keys and warns to keep MASTER_KEY", () => {
    expect(devVarsExample).toContain(
      "# MASTER_KEY and APP_SECRET are each base64 of 32 random bytes; generate each with: openssl rand -base64 32\n",
    );
    expect(devVarsExample).not.toContain("Each value is");
    expect(devVarsExample).toContain("openssl rand -base64 32");
    expect(devVarsExample).toContain("SAVE MASTER_KEY");
  });

  it("keeps the dev bypass commented out, with the localhost-only warning", () => {
    // Commented out so the deploy button never prompts for it as a production secret.
    expect(devVarsExample).toMatch(/^# DEV_BYPASS_ACCESS=true$/m);
    expect(devVarsExample).toContain("--ip 0.0.0.0");
  });
});

describe(".npmrc", () => {
  it("no dependency install script can run: .npmrc sets ignore-scripts=true", () => {
    // ssh2's own `install` script (a node-gyp build) and any other are skipped; npm cannot switch
    // scripts off for one package. Comments and blank lines aside, this is the only setting.
    const settings = npmrcSource
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#") && !line.startsWith(";"));
    expect(settings).toEqual(["ignore-scripts=true"]);
  });
});

describe("package.json", () => {
  const pkg = JSON.parse(packageSource) as {
    scripts: Record<string, string>;
    cloudflare?: { bindings?: Record<string, { description?: string }> };
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
    overrides: Record<string, unknown>;
  };

  it("ssh2 is pinned exactly and cpu-features is the in-repo stub, declared as a root dependency", () => {
    expect(pkg.dependencies["ssh2"]).toBe("1.17.0");
    expect(pkg.devDependencies["@types/ssh2"]).toBe("1.15.6");
    // A root dependency, not an override: npm resolves a `file:` override relative to the package
    // that depends on it (node_modules/ssh2/vendor/...), which does not exist. The stub's version
    // satisfies ssh2's `~0.0.10`, so npm links it and never fetches the registry package.
    expect(pkg.dependencies["cpu-features"]).toBe("file:./vendor/cpu-features-stub");
    expect(pkg.overrides).not.toHaveProperty("cpu-features");
    expect(pkg.overrides["@types/ssh2"]).toEqual({ "@types/node": "$@types/node" });
    // The stub takes the real package's name and the version ssh2 asks for, and carries no
    // script and no dependency of its own.
    expect(JSON.parse(cpuFeaturesStubSource)).toEqual({
      name: "cpu-features",
      version: "0.0.10",
      private: true,
      main: "index.js",
      license: "Apache-2.0",
    });
  });

  it("the lockfile links cpu-features to the stub and lists only the known install scripts", () => {
    const lock = JSON.parse(packageLockSource) as {
      packages: Record<string, { link?: boolean; resolved?: string; hasInstallScript?: boolean }>;
    };
    // A link to the in-repo stub, never the registry package with its native build.
    expect(lock.packages["node_modules/cpu-features"]).toEqual({ resolved: "vendor/cpu-features-stub", link: true });
    // Packages that declare an install script (none runs: .npmrc). A new one must be looked at.
    const withInstallScript = Object.entries(lock.packages)
      .filter(([, entry]) => entry.hasInstallScript === true)
      .map(([path]) => path)
      .sort();
    expect(withInstallScript).toEqual([
      "node_modules/esbuild",
      "node_modules/fsevents",
      "node_modules/ssh2",
      "node_modules/workerd",
    ]);
  });

  it("describes the three values the user supplies", () => {
    const bindings = pkg.cloudflare?.bindings ?? {};
    expect(Object.keys(bindings).sort()).toEqual(["ALLOWED_EMAILS", "APP_SECRET", "MASTER_KEY"]);
    for (const [name, binding] of Object.entries(bindings)) {
      expect(binding.description, name).toEqual(expect.stringMatching(/\S/));
    }
    expect(bindings["MASTER_KEY"]?.description).toContain("openssl rand -base64 32");
    expect(bindings["APP_SECRET"]?.description).toContain("openssl rand -base64 32");
    expect(bindings["ALLOWED_EMAILS"]?.description).toBe(
      "The one email address that may use this app: the address you sign in to Cloudflare with. A whole address: no wildcards, no domains, no second address. Only this address gets in.",
    );
  });

  it("deploys by building, checking the embedded web UI, migrating D1 by binding name, then deploying", () => {
    expect(pkg.scripts["deploy"]).toBe(
      "npm run build && node scripts/embed-ui.mjs --check && wrangler d1 migrations apply DB --remote && wrangler deploy",
    );
  });

  it("the web build embeds the UI, and every script that needs the module makes sure it exists", () => {
    // Inline, not `pre…` scripts: .npmrc's ignore-scripts=true would skip those.
    expect(pkg.scripts["build:web"]).toBe("vite build && node scripts/embed-ui.mjs");
    for (const name of ["typecheck", "test", "test:watch", "dev"]) {
      expect(pkg.scripts[name], name).toMatch(/^node scripts\/embed-ui\.mjs --ensure && /);
    }
    expect(gitignoreSource.split("\n")).toContain("src/ui/embedded.gen.ts");
  });

  it("previews with the local database migrated first", () => {
    expect(pkg.scripts["preview"]).toBe(
      "npm run build && wrangler d1 migrations apply DB --local && wrangler dev --ip 127.0.0.1",
    );
  });

  it("dev and preview bind 127.0.0.1 only", () => {
    // (B I1) Under `wrangler dev` the dev-bypass condition is client-controlled (Miniflare keeps a
    // CF-Connecting-IP the client sent): the bind address is the control (src/auth/access.ts).
    expect(pkg.scripts["dev"]).toBe("node scripts/embed-ui.mjs --ensure && wrangler dev --ip 127.0.0.1");
    expect(pkg.scripts["preview"]).toBe(
      "npm run build && wrangler d1 migrations apply DB --local && wrangler dev --ip 127.0.0.1",
    );
  });

  it("no npm script binds wrangler dev to another interface", () => {
    const scripts = Object.entries(pkg.scripts);
    // Positive control: the scripts were read, and the two that start wrangler dev are among them.
    expect(scripts.filter(([, script]) => script.includes("wrangler dev")).map(([name]) => name).sort()).toEqual([
      "dev",
      "preview",
    ]);
    // `--ip 127.0.0.1` (or `--ip=127.0.0.1`) as a whole word; any other `--ip` remains after removal.
    const loopbackIp = /--ip(?:=|\s+)127\.0\.0\.1(?=\s|$)/g;
    expect(pkg.scripts["dev"]?.match(loopbackIp)).toHaveLength(1);
    expect(pkg.scripts["preview"]?.match(loopbackIp)).toHaveLength(1);
    for (const [name, script] of scripts) {
      expect(script, name).not.toContain("0.0.0.0");
      expect(script, name).not.toContain("--host");
      expect(script.replace(loopbackIp, ""), name).not.toContain("--ip");
    }
  });
});

describe("the raw files the negative checks read", () => {
  it("the raw files the negative checks read are not empty", () => {
    // Positive controls: a `?raw` import that came back empty would pass every `not.toContain`
    // below (and in the SFTP spike check) without reading anything.
    expect(ciSource).toContain("jobs:");
    expect(ciSource).toContain("actions/checkout@");
    expect(gitignoreSource).toContain(".dev.vars");
    expect(readmeSource.length).toBeGreaterThan(5_000);
  });
});

describe("the SFTP spike (Plan 3B, Task 11)", () => {
  it("the spike directory is gone and nothing refers to it", () => {
    // spikes/sftp/ was deleted (its findings are kept in the project's notes, the code in git
    // history). A "spikes/" not preceded by a path segment would be the old folder.
    const spikeFolder = /(?:^|[^/\w-])spikes\//m;
    for (const [name, text] of [
      [".github/workflows/ci.yml", ciSource],
      ["README.md", readmeSource],
      [".gitignore", gitignoreSource],
    ] as const) {
      expect(text, name).not.toContain("spikes/sftp");
      expect(text, name).not.toMatch(spikeFolder);
    }
    // CI no longer audits a second lockfile.
    expect(ciSource).not.toContain("--lock");
  });
});
