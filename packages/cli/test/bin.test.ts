import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Runs the real executable (bin/storagerelay.js -> dist/main.js -> @storagerelay/crypto's dist)
// as a child process. Every other CLI test calls run() against the TypeScript sources, so this
// is the one check that the shipped entry point, its build output and the package wiring work.
//
// beforeAll builds the two packages it runs (`tsc -b packages/crypto packages/cli`, incremental:
// well under a second when dist is current) so the test never runs against a stale dist. It
// never runs the root `npm run build`: its `vite build` empties dist/client, which the worker
// test project serves as its assets directory while it starts. tsc -b trusts its .tsbuildinfo,
// so if a dist folder was deleted by hand it rebuilds with --force (a few seconds).

const execFileAsync = promisify(execFile);
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const BIN = fileURLToPath(new URL("../bin/storagerelay.js", import.meta.url));
const ZERO_KEY = Buffer.alloc(32).toString("base64");
const BUILD_OUTPUTS = ["../dist/main.js", "../../crypto/dist/index.js"].map((p) =>
  fileURLToPath(new URL(p, import.meta.url)),
);

const TSC = fileURLToPath(new URL("../../../node_modules/typescript/bin/tsc", import.meta.url));

function build(): void {
  const tsc = (...extra: string[]) =>
    execFileSync(process.execPath, [TSC, "-b", "packages/crypto", "packages/cli", ...extra], { cwd: ROOT, stdio: "pipe" });
  tsc();
  if (!BUILD_OUTPUTS.every((p) => existsSync(p))) tsc("--force");
}

async function storagerelay(...args: string[]) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [BIN, ...args], {
      env: { PATH: process.env.PATH },
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? -1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

describe("bin/storagerelay.js", () => {
  let dir: string;

  beforeAll(async () => {
    build();
    dir = await mkdtemp(join(tmpdir(), "storagerelay-bin-"));
  });

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("prints the fingerprint of the all-zero key", async () => {
    const r = await storagerelay("fingerprint", "--key", ZERO_KEY);
    expect(r).toEqual({ code: 0, stdout: "66687aadf862bd77\n", stderr: "" });
  });

  it("round-trips a file through encrypt and decrypt", async () => {
    const plain = new Uint8Array(randomBytes(200_000));
    const plainPath = join(dir, "plain.bin");
    const encPath = join(dir, "plain.bin.ecs");
    const outPath = join(dir, "out.bin");
    await writeFile(plainPath, plain);

    const enc = await storagerelay("encrypt", "--key", ZERO_KEY, plainPath, encPath);
    expect(enc).toEqual({ code: 0, stdout: "", stderr: "" });
    const dec = await storagerelay("decrypt", "--key", ZERO_KEY, encPath, outPath);
    expect(dec).toEqual({ code: 0, stdout: "", stderr: "decrypted 200000 bytes\n" });

    expect(new Uint8Array(await readFile(outPath))).toEqual(plain);
    expect((await readFile(encPath)).length).toBe(96 + 200_000 + 16);
  });
});
