import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { toBase64 } from "@storagerelay/crypto";
import { run, type CliIo } from "../src/main.js";

const KEY = toBase64(new Uint8Array(32).fill(1));
const OTHER_KEY = toBase64(new Uint8Array(32).fill(2));
const WARNING = "warning: output is not verified until the end; discard it if this command fails\n";

/** A stream that emits `data` in pieces of at most `piece` bytes. */
function streamOf(data: Uint8Array, piece = 10_000): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= data.length) return controller.close();
      controller.enqueue(data.slice(offset, offset + piece));
      offset += piece;
    },
  });
}

/** A binary sink that collects everything written to it. */
function collector(underlying: Partial<UnderlyingSink<Uint8Array>> = {}) {
  const chunks: Uint8Array[] = [];
  const stream = new WritableStream<Uint8Array>({
    write: (chunk) => void chunks.push(chunk.slice()),
    ...underlying,
  });
  return { stream, bytes: () => new Uint8Array(Buffer.concat(chunks)) };
}

function capture(extra: Partial<CliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (s) => void out.push(s),
    stderr: (s) => void err.push(s),
    env: {},
    ...extra,
  };
  return { io, stdout: () => out.join(""), stderr: () => err.join("") };
}

function epipe(): Error {
  return Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
}

describe("encrypt and decrypt", () => {
  let dir: string;
  let plain: Uint8Array;
  let plainPath: string;
  let encPath: string;
  let outPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "storagerelay-encdec-"));
    plain = new Uint8Array(randomBytes(300 * 1024));
    plainPath = join(dir, "plain.bin");
    encPath = join(dir, "plain.bin.ecs");
    outPath = join(dir, "restored.bin");
    await writeFile(plainPath, plain);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const tmpFiles = async () => (await readdir(dir)).filter((n) => n.endsWith(".tmp"));
  const exists = (p: string) => stat(p).then(
    () => true,
    () => false,
  );

  async function encryptFixture(): Promise<void> {
    const c = capture();
    const code = await run(
      ["encrypt", "--key", KEY, "--chunk-size", "65536", plainPath, encPath],
      c.io,
    );
    expect(c.stderr()).toBe("");
    expect(code).toBe(0);
  }

  it("round-trips a 300 KB file at --chunk-size 65536", async () => {
    await encryptFixture();
    const c = capture();
    expect(await run(["decrypt", "--key", KEY, encPath, outPath], c.io)).toBe(0);
    expect(new Uint8Array(await readFile(outPath))).toEqual(plain);
    expect(c.stderr()).toBe("decrypted 307200 bytes\n");
    expect(await tmpFiles()).toEqual([]);
  });

  it("writes an ECS1 file whose header info reports the plaintext size", async () => {
    await encryptFixture();
    const c = capture();
    expect(await run(["info", encPath], c.io)).toBe(0);
    expect(c.stdout()).toContain("plaintext size: 307200");
    expect(c.stdout()).toContain("chunk size: 65536");
  });

  it("exits 3 on the wrong key, leaving no output and no temp files", async () => {
    await encryptFixture();
    const c = capture();
    expect(await run(["decrypt", "--key", OTHER_KEY, encPath, outPath], c.io)).toBe(3);
    expect(c.stderr()).toMatch(/^error: /);
    expect(c.stderr()).not.toContain(OTHER_KEY);
    expect(await exists(outPath)).toBe(false);
    expect(await tmpFiles()).toEqual([]);
  });

  it("exits 4 on a ciphertext truncated by 1 byte, leaving no output and no temp files", async () => {
    await encryptFixture();
    const enc = await readFile(encPath);
    await writeFile(encPath, enc.subarray(0, enc.length - 1));
    const c = capture();
    expect(await run(["decrypt", "--key", KEY, encPath, outPath], c.io)).toBe(4);
    expect(c.stderr()).toMatch(/^error: truncated/);
    expect(await exists(outPath)).toBe(false);
    expect(await tmpFiles()).toEqual([]);
  });

  it("leaves an existing output file untouched when decryption fails", async () => {
    await encryptFixture();
    await writeFile(outPath, "precious original");
    const c = capture();
    expect(await run(["decrypt", "--key", OTHER_KEY, encPath, outPath], c.io)).toBe(3);
    expect(await readFile(outPath, "utf8")).toBe("precious original");
    expect(await tmpFiles()).toEqual([]);
  });

  it("replaces an existing output file on success", async () => {
    await encryptFixture();
    await writeFile(outPath, "stale");
    expect(await run(["decrypt", "--key", KEY, encPath, outPath], capture().io)).toBe(0);
    expect(new Uint8Array(await readFile(outPath))).toEqual(plain);
  });

  it.skipIf(process.platform === "win32")(
    "encrypt refuses a FIFO with the stdin hint and leaves no output",
    async () => {
      const fifo = join(dir, "pipe");
      execFileSync("mkfifo", [fifo]);
      const c = capture();
      // Opening a FIFO with no writer blocks: a hang here means encrypt opened it.
      expect(await run(["encrypt", "--key", KEY, fifo, encPath], c.io)).toBe(1);
      expect(c.stderr()).toBe(
        "error: input is not a regular file, so its size is not known up front: " +
          'send it on stdin with its size, like "storagerelay encrypt --size <bytes> - <out>"\n',
      );
      expect(await exists(encPath)).toBe(false);
      expect(await tmpFiles()).toEqual([]);
    },
  );

  it("encrypt refuses a folder", async () => {
    const folder = join(dir, "folder");
    await mkdir(folder);
    const c = capture();
    expect(await run(["encrypt", "--key", KEY, folder, encPath], c.io)).toBe(1);
    expect(c.stderr()).toBe("error: input is a folder: encrypt takes one file\n");
    expect(await exists(encPath)).toBe(false);
    expect(await tmpFiles()).toEqual([]);
  });

  describe("stdin and stdout", () => {
    it("exits 2 when encrypting stdin without --size", async () => {
      const c = capture({ stdin: streamOf(plain) });
      expect(await run(["encrypt", "--key", KEY, "-", encPath], c.io)).toBe(2);
      expect(c.stderr()).toBe("error: --size is required when reading from stdin\n");
      expect(await readdir(dir)).toEqual(["plain.bin"]);
    });

    it("encrypts stdin with --size", async () => {
      const c = capture({ stdin: streamOf(plain) });
      const args = ["encrypt", "--key", KEY, "--size", String(plain.length), "-", encPath];
      expect(await run(args, c.io)).toBe(0);
      expect(await run(["decrypt", "--key", KEY, encPath, outPath], capture().io)).toBe(0);
      expect(new Uint8Array(await readFile(outPath))).toEqual(plain);
    });

    it("accepts stdin as a lazy thunk, calling it only when reading '-'", async () => {
      let calls = 0;
      const stdin = () => {
        calls++;
        return streamOf(plain);
      };
      expect(await run(["encrypt", "--key", KEY, plainPath, encPath], capture({ stdin }).io)).toBe(
        0,
      );
      expect(calls).toBe(0);
      const args = ["encrypt", "--key", KEY, "--size", String(plain.length), "-", encPath];
      expect(await run(args, capture({ stdin }).io)).toBe(0);
      expect(calls).toBe(1);
    });

    it("exits 4 when stdin delivers more bytes than --size, leaving no output", async () => {
      const c = capture({ stdin: streamOf(plain) });
      const args = ["encrypt", "--key", KEY, "--size", String(plain.length - 1), "-", encPath];
      expect(await run(args, c.io)).toBe(4);
      expect(await exists(encPath)).toBe(false);
      expect(await tmpFiles()).toEqual([]);
    });

    it("exits 4 when stdin delivers fewer bytes than --size, leaving no output", async () => {
      const c = capture({ stdin: streamOf(plain) });
      const args = ["encrypt", "--key", KEY, "--size", String(plain.length + 1), "-", encPath];
      expect(await run(args, c.io)).toBe(4);
      expect(await exists(encPath)).toBe(false);
      expect(await tmpFiles()).toEqual([]);
    });

    it("decrypts stdin", async () => {
      await encryptFixture();
      const c = capture({ stdin: streamOf(await readFile(encPath)) });
      expect(await run(["decrypt", "--key", KEY, "-", outPath], c.io)).toBe(0);
      expect(new Uint8Array(await readFile(outPath))).toEqual(plain);
    });

    it("encrypts to the injected stdout sink", async () => {
      const sink = collector();
      const c = capture({ stdoutBinary: sink.stream });
      expect(await run(["encrypt", "--key", KEY, plainPath, "-"], c.io)).toBe(0);
      expect(c.stdout()).toBe("");
      const d = capture({ stdin: streamOf(sink.bytes()) });
      expect(await run(["decrypt", "--key", KEY, "-", outPath], d.io)).toBe(0);
      expect(new Uint8Array(await readFile(outPath))).toEqual(plain);
    });

    it("streams exact plaintext to the injected stdout sink after a warning", async () => {
      await encryptFixture();
      const sink = collector();
      const c = capture({ stdoutBinary: sink.stream });
      expect(await run(["decrypt", "--key", KEY, encPath, "-"], c.io)).toBe(0);
      expect(sink.bytes()).toEqual(plain);
      expect(c.stdout()).toBe("");
      expect(c.stderr()).toBe(`${WARNING}decrypted 307200 bytes\n`);
    });

    it("exits 4 when decrypting a tampered file to stdout", async () => {
      await encryptFixture();
      const enc = await readFile(encPath);
      enc[enc.length - 1] = (enc[enc.length - 1] as number) ^ 1;
      await writeFile(encPath, enc);
      const sink = collector();
      const c = capture({ stdoutBinary: sink.stream });
      expect(await run(["decrypt", "--key", KEY, encPath, "-"], c.io)).toBe(4);
      expect(c.stderr()).toMatch(new RegExp(`^${WARNING}error: `));
    });

    it("exits 0 quietly on EPIPE once all output was verified", async () => {
      await encryptFixture();
      const sink = collector({ close: () => Promise.reject(epipe()) });
      const c = capture({ stdoutBinary: sink.stream });
      expect(await run(["decrypt", "--key", KEY, encPath, "-"], c.io)).toBe(0);
      expect(c.stderr()).toBe(WARNING);
    });

    it("exits 1 on EPIPE before the output was verified", async () => {
      await encryptFixture();
      const sink = collector({ write: () => Promise.reject(epipe()) });
      const c = capture({ stdoutBinary: sink.stream });
      expect(await run(["decrypt", "--key", KEY, encPath, "-"], c.io)).toBe(1);
      expect(c.stderr()).toBe(`${WARNING}error: cannot write output (EPIPE)\n`);
    });
  });

  describe("usage errors", () => {
    it.each([
      ["abc", "must be a non-negative integer"],
      ["-1", "must be a non-negative integer"],
      ["1.5", "must be a non-negative integer"],
      ["", "must be a non-negative integer"],
      ["9007199254740992", "must be a non-negative integer"],
      ["15", "must be between 16 and 4194304"],
      [String(4 * 1_048_576 + 1), "must be between 16 and 4194304"],
      [String(64 * 1_048_576), "must be between 16 and 4194304"],
    ])("exits 2 on --chunk-size %j", async (value, message) => {
      const c = capture();
      const code = await run(
        ["encrypt", "--key", KEY, `--chunk-size=${value}`, plainPath, encPath],
        c.io,
      );
      expect(code).toBe(2);
      expect(c.stderr()).toBe(`error: --chunk-size ${message}\n`);
      expect(await exists(encPath)).toBe(false);
    });

    it.each([
      ["abc", "must be a non-negative integer"],
      ["-1", "must be a non-negative integer"],
      ["1e3", "must be a non-negative integer"],
      ["9007199254740992", "must be a non-negative integer"],
      ["9007199254740991", "is too large"],
    ])("exits 2 on --size %j", async (value, message) => {
      const c = capture({ stdin: streamOf(plain) });
      expect(await run(["encrypt", "--key", KEY, `--size=${value}`, "-", encPath], c.io)).toBe(2);
      expect(c.stderr()).toBe(`error: --size ${message}\n`);
    });

    it("exits 2 on --size with a file input", async () => {
      const c = capture();
      const args = ["encrypt", "--key", KEY, "--size", "3", plainPath, encPath];
      expect(await run(args, c.io)).toBe(2);
      expect(c.stderr()).toBe("error: --size is only valid when reading from stdin\n");
    });

    it("exits 2 on encrypt-only options given to another command", async () => {
      const c = capture();
      const args = ["decrypt", "--key", KEY, "--chunk-size", "65536", encPath, outPath];
      expect(await run(args, c.io)).toBe(2);
      expect(c.stderr()).toBe("error: --chunk-size is only valid with encrypt\n");
    });

    it("exits 2 on the wrong number of arguments", async () => {
      const e = capture();
      expect(await run(["encrypt", "--key", KEY, plainPath], e.io)).toBe(2);
      expect(e.stderr()).toBe("error: encrypt expects <input> <output>\n");
      const d = capture();
      expect(await run(["decrypt", "--key", KEY, encPath], d.io)).toBe(2);
      expect(d.stderr()).toBe("error: decrypt expects <input> <output>\n");
    });
  });
});
