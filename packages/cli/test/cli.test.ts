import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fromHex, toBase64 } from "@storagerelay/crypto";
import { run } from "../src/main.js";

interface FileVector {
  name: string;
  chunk_size: number;
  ciphertext_hex: string;
}

const vectors = JSON.parse(
  readFileSync(new URL("../../crypto/vectors/ecs1-vectors.json", import.meta.url), "utf8"),
) as { fingerprint: string; files: FileVector[] };

const ZERO_KEY = toBase64(new Uint8Array(32));

function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (s: string) => void out.push(s), stderr: (s: string) => void err.push(s), env },
    stdout: () => out.join(""),
    stderr: () => err.join(""),
  };
}

describe("run", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "storagerelay-cli-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  describe("fingerprint", () => {
    it("prints the 16-hex fingerprint of --key", async () => {
      const c = capture();
      expect(await run(["fingerprint", "--key", ZERO_KEY], c.io)).toBe(0);
      expect(c.stdout()).toBe("66687aadf862bd77\n");
      expect(c.stderr()).toBe("");
    });

    it("reads ECS_MASTER_KEY from io.env", async () => {
      const c = capture({ ECS_MASTER_KEY: ZERO_KEY });
      expect(await run(["fingerprint"], c.io)).toBe(0);
      expect(c.stdout()).toBe("66687aadf862bd77\n");
    });

    it("exits 3 when no key is given", async () => {
      const c = capture();
      expect(await run(["fingerprint"], c.io)).toBe(3);
      expect(c.stderr()).toContain("error: ");
      expect(c.stderr()).toContain("ECS_MASTER_KEY");
      expect(c.stdout()).toBe("");
    });

    it("exits 3 on an invalid key without echoing it", async () => {
      const bad = toBase64(new Uint8Array(31).fill(7));
      const c = capture();
      expect(await run(["fingerprint", "--key", bad], c.io)).toBe(3);
      expect(c.stderr()).not.toContain(bad);
    });
  });

  describe("key-file errors", () => {
    /** True if `haystack` contains any substring of `needle` longer than 8 chars. */
    function leaksSubstring(haystack: string, needle: string): boolean {
      for (let i = 0; i + 9 <= needle.length; i++) {
        if (haystack.includes(needle.slice(i, i + 9))) return true;
      }
      return false;
    }

    it("exits 3 on a nonexistent --key-file without echoing its path", async () => {
      const missing = join(dir, "secret-looking-name", "master.key");
      const c = capture();
      expect(await run(["fingerprint", "--key-file", missing], c.io)).toBe(3);
      expect(c.stderr()).toContain("error: could not read --key-file");
      expect(leaksSubstring(c.stderr(), missing)).toBe(false);
    });

    it("never echoes a key mistakenly passed as --key-file", async () => {
      const c = capture();
      expect(await run(["fingerprint", "--key-file", ZERO_KEY], c.io)).toBe(3);
      expect(leaksSubstring(c.stderr(), ZERO_KEY)).toBe(false);
    });

    it("exits 3 when --key-file is a directory", async () => {
      const c = capture();
      expect(await run(["fingerprint", "--key-file", dir], c.io)).toBe(3);
      expect(leaksSubstring(c.stderr(), dir)).toBe(false);
    });

    it("exits 3 with the no-key message when ECS_MASTER_KEY is blank", async () => {
      const c = capture({ ECS_MASTER_KEY: "   " });
      expect(await run(["fingerprint"], c.io)).toBe(3);
      expect(c.stderr()).toContain("no master key given: use --key, --key-file or ECS_MASTER_KEY");
    });

    it("falls through a blank --key to ECS_MASTER_KEY", async () => {
      const c = capture({ ECS_MASTER_KEY: ZERO_KEY });
      expect(await run(["fingerprint", "--key", ""], c.io)).toBe(0);
      expect(c.stdout()).toBe("66687aadf862bd77\n");
    });
  });

  describe("usage", () => {
    it("exits 2 on an unknown command", async () => {
      const c = capture();
      expect(await run(["nope"], c.io)).toBe(2);
      expect(c.stderr()).toContain("error: ");
    });

    it("does not echo a key passed where the command belongs", async () => {
      const c = capture();
      expect(await run([ZERO_KEY], c.io)).toBe(2);
      expect(c.stderr()).toBe("error: unknown command\n");
      expect(c.stderr()).not.toContain(ZERO_KEY);
    });

    it("echoes a plain unknown command name", async () => {
      const c = capture();
      expect(await run(["nope"], c.io)).toBe(2);
      expect(c.stderr()).toContain("unknown command: nope");
    });

    it("exits 2 with usage when no command is given", async () => {
      const c = capture();
      expect(await run([], c.io)).toBe(2);
      expect(c.stderr()).toContain("usage:");
    });

    it("exits 2 on an unknown option and echoes a plain option name", async () => {
      const c = capture();
      expect(await run(["fingerprint", "--bogus"], c.io)).toBe(2);
      expect(c.stderr()).toBe("error: unknown option: --bogus\n");
    });

    it("does not echo a key passed as an option name", async () => {
      // A realistic key: random bytes, so its base64 has mixed case, digits and maybe + or /.
      const key = toBase64(new Uint8Array(randomBytes(32)));
      for (const arg of [`--${key}`, `--${key.replace(/=+$/, "")}`, `-${key}`, `--x${key}`]) {
        const c = capture();
        expect(await run(["fingerprint", arg], c.io)).toBe(2);
        expect(c.stderr()).toMatch(/^error: unknown option/);
        for (let i = 0; i + 8 <= key.length; i++) {
          expect(c.stderr()).not.toContain(key.slice(i, i + 8));
        }
      }
    });

    it("prints usage listing all seven commands on --help", async () => {
      const c = capture();
      expect(await run(["--help"], c.io)).toBe(0);
      for (const cmd of ["fingerprint", "info", "encrypt", "decrypt", "name", "restore", "versions"]) {
        expect(c.stdout()).toMatch(new RegExp(`^\\s+${cmd}\\b`, "m"));
      }
    });

    it("usage lists the versions commands; --at and --path are refused with other commands", async () => {
      const help = capture();
      expect(await run(["--help"], help.io)).toBe(0);
      expect(help.stdout()).toMatch(/^\s+versions list \[--plain-names\] <encrypted-dir>$/m);
      expect(help.stdout()).toMatch(/^\s+versions restore \[--plain-names\] \[--path <file-or-folder>\]$/m);
      expect(help.stdout()).toMatch(/^\s+\[--at <UTC time>\] <encrypted-dir> <output-dir>$/m);

      const cases: [string[], string][] = [
        [["restore", "--at", "2026-11-11T00:00:00Z", dir, join(dir, "o")], "--at is only valid with versions restore"],
        [["restore", "--path", "a.txt", dir, join(dir, "o")], "--path is only valid with versions restore"],
        [["versions", "list", "--at", "2026-11-11", dir], "--at is only valid with versions restore"],
        [["versions", "list", "--path", "a.txt", dir], "--path is only valid with versions restore"],
        [["fingerprint", "--path", "a.txt"], "--path is only valid with versions restore"],
        [["versions", "list", "--overwrite", dir], "--overwrite is only valid with restore"],
        [["versions", "list", dir, "extra"], "versions list expects <encrypted-dir>"],
        [["versions", "restore", dir], "versions restore expects <encrypted-dir> <output-dir>"],
        [["versions", "nope", dir], "versions expects list or restore"],
        [["versions"], "versions expects list or restore"],
        [["versions", "restore", "--at", "2026-11-11T09:30:00+01:00", dir, join(dir, "o")], "--at must be a UTC time"],
        [["versions", "restore", "--at", "2026-02-30", dir, join(dir, "o")], "--at must be a UTC time"],
        [["versions", "restore", "--path", "a/../b", dir, join(dir, "o")], "--path must be a file or folder path"],
        [["versions", "restore", "--path", "/", dir, join(dir, "o")], "--path must be a file or folder path"],
      ];
      for (const [args, message] of cases) {
        const c = capture();
        expect(await run([...args, "--key", ZERO_KEY], c.io), args.join(" ")).toBe(2);
        expect(c.stderr()).toContain(`error: ${message}`);
      }
    });
  });

  describe("--max-name-length", () => {
    it("usage lists it with name encrypt; it is refused with every other command and below 143", async () => {
      const help = capture();
      expect(await run(["--help"], help.io)).toBe(0);
      expect(help.stdout()).toMatch(/^\s+name encrypt \[--max-name-length N\] <path>$/m);
      expect(help.stdout()).toMatch(/^\s+name decrypt <path>\s/m);

      const only = "--max-name-length is only valid with name encrypt";
      const cases: [string[], string][] = [
        [["name", "decrypt", "--max-name-length", "255", "a"], only],
        [["restore", "--max-name-length", "255", dir, join(dir, "o")], only],
        [["versions", "list", "--max-name-length", "255", dir], only],
        [["fingerprint", "--max-name-length", "255"], only],
        [["name", "encrypt", "--max-name-length", "142", "a"], "--max-name-length must be a number of bytes, 143 or more"],
        [["name", "encrypt", "--max-name-length", "x", "a"], "--max-name-length must be a number of bytes, 143 or more"],
      ];
      for (const [args, message] of cases) {
        const c = capture();
        expect(await run([...args, "--key", ZERO_KEY], c.io), args.join(" ")).toBe(2);
        expect(c.stderr()).toBe(`error: ${message}\n`);
        expect(c.stdout()).toBe("");
      }
    });

    it("name encrypt with --max-name-length splits only a stored name longer than it", async () => {
      const name = "x".repeat(132); // a stored name of 256 characters
      const encrypt = async (...flags: string[]) => {
        const c = capture();
        expect(await run(["name", "encrypt", "--key", ZERO_KEY, ...flags, name], c.io)).toBe(0);
        return c.stdout().trimEnd();
      };
      const whole = await encrypt();
      expect(whole).toMatch(/^[a-z2-7]{256}$/);
      expect(await encrypt("--max-name-length", "1000")).toBe(whole);
      expect(await encrypt("--max-name-length", "256")).toBe(whole);
      expect(await encrypt("--max-name-length", "255")).toBe(`0${whole.slice(0, 142)}/1${whole.slice(142)}`);
      // Short names are never split.
      const c = capture();
      expect(await run(["name", "encrypt", "--key", ZERO_KEY, "--max-name-length", "143", "a/b.txt"], c.io)).toBe(0);
      expect(c.stdout()).toMatch(/^[a-z2-7]+\/[a-z2-7]+\n$/);
    });
  });

  describe("info", () => {
    it("prints the header fields of a vector ciphertext", async () => {
      const v = vectors.files.find((f) => f.name === "100-bytes-chunk-32");
      if (!v) throw new Error("vector 100-bytes-chunk-32 missing");
      const file = join(dir, "vector.ecs");
      await writeFile(file, fromHex(v.ciphertext_hex));

      const c = capture();
      expect(await run(["info", file], c.io)).toBe(0);
      const lines = c.stdout().trimEnd().split("\n");
      expect(lines).toEqual([
        "version: 1",
        `key id: ${vectors.fingerprint}`,
        "chunk size: 32",
        "plaintext size: 100",
        `ciphertext size (expected): ${v.ciphertext_hex.length / 2}`,
      ]);
      expect(c.stdout()).toContain("plaintext size: 100");
      expect(c.stdout()).toContain("chunk size: 32");
    });

    it("exits 4 on a file shorter than the header", async () => {
      const file = join(dir, "short.ecs");
      await writeFile(file, new Uint8Array(10));
      const c = capture();
      expect(await run(["info", file], c.io)).toBe(4);
      expect(c.stderr()).toContain("error: ");
    });

    it("exits 2 without a file argument", async () => {
      const c = capture();
      expect(await run(["info"], c.io)).toBe(2);
    });

    it("exits 1 when the file does not exist", async () => {
      const c = capture();
      expect(await run(["info", join(dir, "missing.ecs")], c.io)).toBe(1);
      expect(c.stderr()).toContain("error: ");
    });
  });
});
