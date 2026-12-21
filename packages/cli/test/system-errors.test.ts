import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { toBase64 } from "@storagerelay/crypto";
import { run, type CliIo } from "../src/main.js";

// A user who puts the key where a path belongs (`info "$KEY"`, `decrypt "$KEY" out`) must not
// see it echoed back through Node's "ENOENT: ... open '<path>'" message. System errors are
// reported by role and errno code only.

const KEY = toBase64(new Uint8Array(32).fill(1));
const SECRET_KEY = toBase64(new Uint8Array(32).fill(0x5a));

function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (s) => void out.push(s),
    stderr: (s) => void err.push(s),
    env,
  };
  return { io, stdout: () => out.join(""), stderr: () => err.join("") };
}

describe("system errors never echo paths", () => {
  let dir: string;
  let cwd: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "storagerelay-syserr-"));
    cwd = process.cwd();
    process.chdir(dir);
  });

  afterEach(async () => {
    process.chdir(cwd);
    await rm(dir, { recursive: true, force: true });
  });

  it("info <key string> prints a fixed input error (exit 1)", async () => {
    const c = capture();
    expect(await run(["info", SECRET_KEY], c.io)).toBe(1);
    expect(c.stderr()).toBe("error: cannot read input (ENOENT)\n");
    expect(c.stderr()).not.toContain(SECRET_KEY);
  });

  it("decrypt <key string> out prints a fixed input error (exit 1)", async () => {
    const c = capture({ ECS_MASTER_KEY: KEY });
    expect(await run(["decrypt", SECRET_KEY, "out"], c.io)).toBe(1);
    expect(c.stderr()).toBe("error: cannot read input (ENOENT)\n");
    expect(c.stderr()).not.toContain(SECRET_KEY);
  });

  it("encrypt <key string> out prints a fixed input error (exit 1)", async () => {
    const c = capture({ ECS_MASTER_KEY: KEY });
    expect(await run(["encrypt", SECRET_KEY, "out"], c.io)).toBe(1);
    expect(c.stderr()).toBe("error: cannot read input (ENOENT)\n");
    expect(c.stderr()).not.toContain(SECRET_KEY);
  });

  it("decrypt of a directory reports the read error by code only", async () => {
    const input = join(dir, "is-a-directory");
    await mkdir(input);
    const c = capture({ ECS_MASTER_KEY: KEY });
    expect(await run(["decrypt", input, "out"], c.io)).toBe(1);
    expect(c.stderr()).toBe("error: cannot read input (EISDIR)\n");
  });

  it("an unwritable output reports a fixed output error without the path", async () => {
    await writeFile(join(dir, "plain.bin"), new Uint8Array(100));
    const output = join(dir, "no-such-dir", SECRET_KEY);
    const c = capture({ ECS_MASTER_KEY: KEY });
    expect(await run(["encrypt", "plain.bin", output], c.io)).toBe(1);
    expect(c.stderr()).toBe("error: cannot write output (ENOENT)\n");
    expect(c.stderr()).not.toContain(SECRET_KEY);
  });

  it("restore with a missing encrypted directory names neither directory", async () => {
    const c = capture({ ECS_MASTER_KEY: KEY });
    expect(await run(["restore", SECRET_KEY, "out"], c.io)).toBe(1);
    expect(c.stderr()).toBe("error: cannot read input (ENOENT)\n");
  });
});
