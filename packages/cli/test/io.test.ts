import { randomBytes } from "node:crypto";
import {
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FsError,
  OutputExists,
  fileReadable,
  openInput,
  printable,
  writeOutputAtomic,
  type OutputStage,
} from "../src/io.js";

type RealLink = (a: string, b: string) => Promise<void>;
type RealOpen = (path: string, flags?: string, mode?: number) => Promise<FileHandle>;
type LinkHook = (existing: string, target: string, real: RealLink) => Promise<void>;
type OpenHook = (path: string, flags: string | undefined, mode: number | undefined, real: RealOpen) => Promise<FileHandle>;

/** link(), rename() and open() as io.ts sees them: the real ones unless a test installs a replacement. */
const fsHooks = vi.hoisted(() => ({
  link: undefined as undefined | LinkHook,
  rename: undefined as undefined | LinkHook,
  open: undefined as undefined | OpenHook,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    link: (existing: string, target: string) =>
      fsHooks.link === undefined
        ? real.link(existing, target)
        : fsHooks.link(existing, target, (a, b) => real.link(a, b)),
    rename: (from: string, to: string) =>
      fsHooks.rename === undefined
        ? real.rename(from, to)
        : fsHooks.rename(from, to, (a, b) => real.rename(a, b)),
    open: (path: string, flags?: string, mode?: number) =>
      fsHooks.open === undefined
        ? real.open(path, flags, mode)
        : fsHooks.open(path, flags, mode, (p, f, m) => real.open(p, f, m)),
  };
});

/** A stream that emits `pieces` in order, then closes or (if `fail` is given) errors. */
function source(pieces: Uint8Array[], fail?: Error): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const piece = pieces[i++];
      if (piece !== undefined) controller.enqueue(piece);
      else if (fail) controller.error(fail);
      else controller.close();
    },
  });
}

function bytes(n: number, fill: number): Uint8Array {
  return new Uint8Array(n).fill(fill);
}

describe("writeOutputAtomic", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "storagerelay-io-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const tmpFiles = async () => (await readdir(dir)).filter((n) => n.endsWith(".tmp"));

  it("writes the exact bytes with mode 0600 and returns the byte count", async () => {
    const target = join(dir, "out.bin");
    const written = await writeOutputAtomic(target, source([bytes(10, 1), bytes(5, 2)]));
    expect(written).toBe(15);
    expect(new Uint8Array(await readFile(target))).toEqual(
      new Uint8Array([...bytes(10, 1), ...bytes(5, 2)]),
    );
    expect((await stat(target)).mode & 0o777).toBe(0o600);
    expect(await tmpFiles()).toEqual([]);
  });

  it("leaves no target and no temp file when the source errors midway", async () => {
    const target = join(dir, "out.bin");
    const boom = new Error("source failed");
    await expect(writeOutputAtomic(target, source([bytes(100, 7)], boom))).rejects.toBe(boom);
    expect(await readdir(dir)).toEqual([]);
  });

  it("leaves an existing target unchanged when the write fails", async () => {
    const target = join(dir, "out.bin");
    await writeFile(target, "original contents");
    const boom = new Error("source failed");
    await expect(writeOutputAtomic(target, source([bytes(100, 7)], boom))).rejects.toBe(boom);
    expect(await readFile(target, "utf8")).toBe("original contents");
    expect(await tmpFiles()).toEqual([]);
  });

  it("replaces an existing target on success", async () => {
    const target = join(dir, "out.bin");
    await writeFile(target, "original contents");
    await writeOutputAtomic(target, source([bytes(3, 9)]));
    expect(new Uint8Array(await readFile(target))).toEqual(bytes(3, 9));
    expect(await tmpFiles()).toEqual([]);
  });

  it("does not create the target when `verified` rejects after a complete write", async () => {
    const target = join(dir, "out.bin");
    const bad = new Error("not verified");
    const verified = Promise.reject(bad);
    verified.catch(() => {});
    await expect(writeOutputAtomic(target, source([bytes(8, 1)]), { verified })).rejects.toBe(
      bad,
    );
    expect(await readdir(dir)).toEqual([]);
  });

  it('writes "-" to the injected stdout sink, not to a file', async () => {
    const got: Uint8Array[] = [];
    const sink = new WritableStream<Uint8Array>({ write: (c) => void got.push(c) });
    const written = await writeOutputAtomic("-", source([bytes(4, 1), bytes(2, 2)]), {
      stdout: sink,
    });
    expect(written).toBe(6);
    expect(got).toEqual([bytes(4, 1), bytes(2, 2)]);
    expect(await readdir(dir)).toEqual([]);
  });

  it('rejects "-" when no stdout sink is given', async () => {
    await expect(writeOutputAtomic("-", source([bytes(1, 1)]))).rejects.toThrow(
      "stdout is not available",
    );
  });

  describe("noReplace", () => {
    afterEach(() => {
      fsHooks.link = undefined;
      fsHooks.open = undefined;
    });

    const enotsup = () => Object.assign(new Error("operation not supported"), { code: "ENOTSUP" });

    it("creates a new target with mode 0600 and leaves no temp file", async () => {
      const target = join(dir, "out.bin");
      expect(await writeOutputAtomic(target, source([bytes(7, 3)]), { noReplace: true })).toBe(7);
      expect(new Uint8Array(await readFile(target))).toEqual(bytes(7, 3));
      expect((await stat(target)).mode & 0o777).toBe(0o600);
      expect((await stat(target)).nlink).toBe(1);
      expect(await tmpFiles()).toEqual([]);
    });

    it("noReplace: writeOutputAtomic refuses an existing target and falls back to an exclusive copy when link() is not supported", async () => {
      // link() works: an existing target is refused and kept byte for byte.
      const existing = join(dir, "existing.bin");
      await writeFile(existing, "original contents");
      const refused = writeOutputAtomic(existing, source([bytes(5, 1)]), { noReplace: true });
      await expect(refused).rejects.toBeInstanceOf(OutputExists);
      await expect(refused).rejects.toThrow("output exists");
      expect(await readFile(existing, "utf8")).toBe("original contents");
      expect(await tmpFiles()).toEqual([]);

      // link() is not supported: the exclusive copy writes a new target...
      const calls: string[] = [];
      fsHooks.link = async (_existing, target) => {
        calls.push(target);
        throw enotsup();
      };
      const fresh = join(dir, "fresh.bin");
      expect(await writeOutputAtomic(fresh, source([bytes(9, 4)]), { noReplace: true })).toBe(9);
      expect(calls).toEqual([fresh]);
      expect(new Uint8Array(await readFile(fresh))).toEqual(bytes(9, 4));
      expect((await stat(fresh)).mode & 0o777).toBe(0o600);
      expect(await tmpFiles()).toEqual([]);

      // ...and refuses an existing one, which stays untouched.
      await expect(
        writeOutputAtomic(existing, source([bytes(5, 1)]), { noReplace: true }),
      ).rejects.toBeInstanceOf(OutputExists);
      expect(calls).toEqual([fresh, existing]);
      expect(await readFile(existing, "utf8")).toBe("original contents");
      expect(await tmpFiles()).toEqual([]);
    });

    it("refuses a target created after the bytes were written, before it is published", async () => {
      const target = join(dir, "late.bin");
      fsHooks.link = async (existing, to, real) => {
        await writeFile(to, "created meanwhile");
        await real(existing, to);
      };
      await expect(
        writeOutputAtomic(target, source([bytes(5, 1)]), { noReplace: true }),
      ).rejects.toBeInstanceOf(OutputExists);
      expect(await readFile(target, "utf8")).toBe("created meanwhile");
      expect(await tmpFiles()).toEqual([]);
    });

    it("takes the exclusive copy on any other link() error (EISDIR here)", async () => {
      fsHooks.link = async () => {
        throw Object.assign(new Error("is a directory"), { code: "EISDIR" });
      };
      const target = join(dir, "out.bin");
      expect(await writeOutputAtomic(target, source([bytes(6, 2)]), { noReplace: true })).toBe(6);
      expect(new Uint8Array(await readFile(target))).toEqual(bytes(6, 2));
      expect((await stat(target)).mode & 0o777).toBe(0o600);
      expect(await tmpFiles()).toEqual([]);
    });

    it("never touches a file another writer creates between the link failure and the copy", async () => {
      const target = join(dir, "out.bin");
      fsHooks.link = async (_existing, to) => {
        await writeFile(to, "theirs");
        throw enotsup();
      };
      await expect(
        writeOutputAtomic(target, source([bytes(5, 1)]), { noReplace: true }),
      ).rejects.toBeInstanceOf(OutputExists);
      expect(await readFile(target, "utf8")).toBe("theirs");
      expect(await tmpFiles()).toEqual([]);
    });

    it("removes only its own partial file when the copy fails after the exclusive open", async () => {
      const target = join(dir, "out.bin");
      const opened: string[] = [];
      fsHooks.link = async () => {
        throw enotsup();
      };
      fsHooks.open = async (path, flags, mode, real) => {
        opened.push(`${flags ?? ""}:${path === target ? "target" : "other"}`);
        // The fallback reads the temp file back: fail that read, after the target was created.
        if (flags === "r" && path.endsWith(".tmp")) {
          throw Object.assign(new Error("i/o error"), { code: "EIO" });
        }
        return real(path, flags, mode);
      };
      const err = await writeOutputAtomic(target, source([bytes(5, 1)]), { noReplace: true }).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(FsError);
      expect((err as Error).message).toBe("cannot write output (EIO)");
      expect(opened).toEqual(["wx:other", "wx:target", "r:other"]);
      expect(await readdir(dir)).toEqual([]);
    });

    it("uses a temp name of fixed length, so a 255-byte target name can be written", async () => {
      const name = `${"n".repeat(251)}.bin`;
      for (const noReplace of [false, true]) {
        const target = join(dir, `${noReplace ? "a" : "b"}${name.slice(1)}`);
        expect(await writeOutputAtomic(target, source([bytes(3, 5)]), { noReplace })).toBe(3);
        expect(new Uint8Array(await readFile(target))).toEqual(bytes(3, 5));
      }
      expect(await tmpFiles()).toEqual([]);
    });
  });

  describe("check", () => {
    afterEach(() => {
      fsHooks.link = undefined;
      fsHooks.rename = undefined;
      fsHooks.open = undefined;
    });

    const enotsup = () => Object.assign(new Error("operation not supported"), { code: "ENOTSUP" });

    /**
     * Records, in order, every check call and the open, link and rename calls around it. The temp
     * path the checks are given is the one opened, linked and renamed ("tmp"); the target is
     * "target". With `fail`, the check rejects with it at that stage. With `noLink`, link() fails
     * with ENOTSUP (the exclusive copy is taken).
     */
    function recorder(target: string, opts: { fail?: [OutputStage, Error]; noLink?: boolean } = {}) {
      const events: string[] = [];
      let tmp: string | undefined;
      const name = (p: string) => (p === tmp ? "tmp" : p === target ? "target" : p);
      fsHooks.open = async (path, flags, mode, real) => {
        events.push(`open ${flags ?? ""} ${name(path)}`);
        return real(path, flags, mode);
      };
      fsHooks.link = async (a, b, real) => {
        events.push(`link ${name(a)} ${name(b)}`);
        if (opts.noLink === true) throw enotsup();
        await real(a, b);
      };
      fsHooks.rename = async (a, b, real) => {
        events.push(`rename ${name(a)} ${name(b)}`);
        await real(a, b);
      };
      const check = async (stage: OutputStage, path: string): Promise<void> => {
        tmp ??= path;
        expect(path).toBe(tmp);
        events.push(`check ${stage}`);
        if (opts.fail?.[0] === stage) throw opts.fail[1];
      };
      return { events, check };
    }

    it("is awaited before the temp file is opened and before it is renamed into place", async () => {
      const target = join(dir, "out.bin");
      const { events, check } = recorder(target);
      expect(await writeOutputAtomic(target, source([bytes(4, 1)]), { check })).toBe(4);
      expect(events).toEqual(["check open", "open wx tmp", "check publish", "rename tmp target"]);
      expect(new Uint8Array(await readFile(target))).toEqual(bytes(4, 1));
      expect(await tmpFiles()).toEqual([]);
    });

    it("noReplace: is awaited before the temp file is opened and before it is linked", async () => {
      const target = join(dir, "out.bin");
      const { events, check } = recorder(target);
      expect(await writeOutputAtomic(target, source([bytes(4, 1)]), { check, noReplace: true })).toBe(4);
      expect(events).toEqual(["check open", "open wx tmp", "check publish", "link tmp target"]);
      expect(await tmpFiles()).toEqual([]);
    });

    it("noReplace: is awaited again before the exclusive copy", async () => {
      const target = join(dir, "out.bin");
      const { events, check } = recorder(target, { noLink: true });
      expect(await writeOutputAtomic(target, source([bytes(4, 1)]), { check, noReplace: true })).toBe(4);
      expect(events).toEqual([
        "check open",
        "open wx tmp",
        "check publish",
        "link tmp target",
        "check copy",
        "open wx target",
        "open r tmp",
      ]);
      expect(new Uint8Array(await readFile(target))).toEqual(bytes(4, 1));
      expect(await tmpFiles()).toEqual([]);
    });

    for (const stage of ["open", "publish", "copy"] as const) {
      it(`a check that rejects at "${stage}" fails the write and leaves nothing behind`, async () => {
        const target = join(dir, "out.bin");
        const boom = new Error(`refused at ${stage}`);
        const { events, check } = recorder(target, { fail: [stage, boom], noLink: true });
        await expect(
          writeOutputAtomic(target, source([bytes(4, 1)]), { check, noReplace: true }),
        ).rejects.toBe(boom);
        expect(events.at(-1)).toBe(`check ${stage}`);
        expect(events.filter((e) => e.endsWith(" target") && !e.startsWith("link"))).toEqual([]);
        expect(await readdir(dir)).toEqual([]);
      });
    }

    it('a check that rejects at "publish" leaves an existing target untouched (rename)', async () => {
      const target = join(dir, "out.bin");
      await writeFile(target, "original contents");
      const boom = new Error("refused");
      const { events, check } = recorder(target, { fail: ["publish", boom] });
      await expect(writeOutputAtomic(target, source([bytes(4, 1)]), { check })).rejects.toBe(boom);
      expect(events).toEqual(["check open", "open wx tmp", "check publish"]);
      expect(await readFile(target, "utf8")).toBe("original contents");
      expect(await tmpFiles()).toEqual([]);
    });
  });
});

describe("fileReadable / openInput", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "storagerelay-read-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("yields a file's exact bytes across many reads", async () => {
    const data = new Uint8Array(randomBytes(300_001));
    const path = join(dir, "data.bin");
    await writeFile(path, data);
    expect(new Uint8Array(await new Response(openInput(path)).arrayBuffer())).toEqual(data);
  });

  it("yields an empty file as an empty stream", async () => {
    const path = join(dir, "empty.bin");
    await writeFile(path, "");
    expect((await new Response(openInput(path)).arrayBuffer()).byteLength).toBe(0);
  });

  it("reports a missing file on first read as FsError(input, ENOENT) without the path", async () => {
    const path = join(dir, "missing-secret-name");
    const err = await new Response(openInput(path)).arrayBuffer().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FsError);
    expect(err).toMatchObject({ role: "input", code: "ENOENT" });
    expect((err as Error).message).toBe("cannot read input (ENOENT)");
  });

  it("closes an already open handle when cancelled before the end", async () => {
    const path = join(dir, "data.bin");
    await writeFile(path, new Uint8Array(200_000));
    const handle = await open(path, "r");
    const reader = fileReadable(handle).getReader();
    expect((await reader.read()).done).toBe(false);
    await reader.cancel();
    // A closed FileHandle has fd -1.
    expect(handle.fd).toBe(-1);
  });
});

describe("printable", () => {
  it("escapes C0 and C1 control characters as \\xNN", () => {
    expect(printable("a\u0007b\u001b[31mc\u007f\u009b")).toBe("a\\x07b\\x1b[31mc\\x7f\\x9b");
  });

  it("escapes bidi overrides, isolates, zero-width characters and U+FEFF as \\u{XXXX}", () => {
    const escaped = [
      ...[0x200b, 0x200c, 0x200d, 0x200e, 0x200f],
      ...[0x202a, 0x202b, 0x202c, 0x202d, 0x202e],
      ...[0x2066, 0x2067, 0x2068, 0x2069],
      0xfeff,
    ];
    for (const cp of escaped) {
      const hex = cp.toString(16).toUpperCase();
      expect(printable(`x${String.fromCodePoint(cp)}y`)).toBe(`x\\u{${hex}}y`);
    }
    expect(printable("\ufeffstart")).toBe("\\u{FEFF}start");
  });

  it("leaves ordinary Unicode alone", () => {
    expect(printable("docs/фото/café ☕.jpg")).toBe("docs/фото/café ☕.jpg");
    expect(printable("\u2010\u2029\u2065\u206a")).toBe("\u2010\u2029\u2065\u206a");
  });
});
