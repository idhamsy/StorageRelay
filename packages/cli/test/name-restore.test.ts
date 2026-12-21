import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deriveSubkeys,
  encodeBase32,
  encryptFile,
  encryptPath,
  fromBase64,
  prepareFile,
  splitStoredName,
  storedPathNames,
  toBase64,
  type Subkeys,
} from "@storagerelay/crypto";
import {
  isTempUploadName,
  openOutputTree,
  TEMP_UPLOAD_NAME,
  writeDecrypted,
} from "../src/commands/restore.js";
import { run, type CliIo } from "../src/main.js";

type OpenFlags = string | number | undefined;
type RealOpen = (path: string, flags: OpenFlags, mode: number | undefined) => Promise<FileHandle>;

type TwoPaths = (a: string, b: string, real: (a: string, b: string) => Promise<void>) => Promise<void>;

/**
 * link(), rename(), lstat() and open() as the CLI sees them: the real ones unless a test installs
 * a replacement. (This file's own calls go through them too: a hook must pass those on.)
 */
const fsHooks = vi.hoisted(() => ({
  link: undefined as undefined | TwoPaths,
  rename: undefined as undefined | TwoPaths,
  lstat: undefined as undefined | ((path: string, real: (p: string) => Promise<Stats>) => Promise<Stats>),
  open: undefined as
    | undefined
    | ((path: string, flags: OpenFlags, mode: number | undefined, real: RealOpen) => Promise<FileHandle>),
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
    lstat: (path: string) =>
      fsHooks.lstat === undefined ? real.lstat(path) : fsHooks.lstat(path, (p) => real.lstat(p)),
    open: (path: string, flags?: OpenFlags, mode?: number) =>
      fsHooks.open === undefined
        ? real.open(path, flags, mode)
        : fsHooks.open(path, flags, mode, (p, f, m) => real.open(p, f, m)),
  };
});

const KEY = toBase64(new Uint8Array(32).fill(7));
const OTHER_KEY = toBase64(new Uint8Array(32).fill(8));
const NOTE =
  "note: restore only knows the files in this folder; a file the app could not copy is not in it " +
  "(the app lists the failed files on the page of the job's last run)\n";
/** A name the Worker's tempPathFor makes, and a second one. */
const LEFT = ".ecs-tmp-0123abcd-0123456789abcdef";
const LEFT2 = ".ecs-tmp-9f8e7d6c-fedcba9876543210";
const leftoverLine = (rel: string) => `leftover: ${rel}: temporary upload from an interrupted run, not restored\n`;
const leftoverWarning = (n: number) =>
  `warning: ${n} leftover temporary upload(s) not restored (see "Leftover temporary uploads" in docs/recovery.md)\n`;

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (s) => void out.push(s),
    stderr: (s) => void err.push(s),
    env: {},
  };
  return { io, stdout: () => out.join(""), stderr: () => err.join("") };
}

/** Encrypts `plain` into a complete ECS1 file with the library. */
async function encryptBytes(subkeys: Subkeys, plain: Uint8Array): Promise<Uint8Array> {
  const plan = await prepareFile(subkeys, { plaintextSize: plain.length, chunkSize: 65536 });
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(plain);
      controller.close();
    },
  }).pipeThrough(encryptFile(plan));
  return new Uint8Array(await new Response(body).arrayBuffer());
}

/** Every regular file under `root`, as sorted "/"-separated relative paths. */
async function listFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => relative(root, join(e.parentPath, e.name)).split("\\").join("/"))
    .sort();
}

/** The original tree: three files in nested directories, one with a unicode name. */
const ORIGINALS: Record<string, Uint8Array> = {
  "top.txt": new TextEncoder().encode("top level file\n"),
  "docs/report.pdf": new Uint8Array(randomBytes(150 * 1024)),
  "docs/фото/café ☕.jpg": new Uint8Array(randomBytes(5000)),
};

/**
 * Long names (FORMAT.md 6.6). On a storage whose names are limited to 255 bytes, a stored name of
 * more than 255 characters is written as nested segments: pieces "0" + 142 characters, then a
 * last piece "1" + the rest.
 */
/** 132 bytes: a stored name of 256 characters, one piece and a last piece of 114. */
const LONG_FILE = `${"l".repeat(128)}.pdf`;
/** 150 bytes: a stored name of 285 characters, two pieces and a last piece of 1. */
const LONG_FOLDER = "f".repeat(150);
/** 255 bytes: a stored name of 453 characters, three pieces and a last piece of 27 (four segments). */
const FOUR_SEGMENTS = `${"n".repeat(251)}.bin`;

describe("name and restore", () => {
  let dir: string;
  let subkeys: Subkeys;
  let encDir: string;
  let outDir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "storagerelay-restore-"));
    subkeys = await deriveSubkeys(fromBase64(KEY));
    encDir = join(dir, "backup");
    outDir = join(dir, "restored");
    await mkdir(encDir);
  });

  afterEach(async () => {
    fsHooks.link = undefined;
    fsHooks.rename = undefined;
    fsHooks.lstat = undefined;
    fsHooks.open = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  /**
   * Writes `plain` encrypted at `relPath` (names encrypted unless plainNames) and returns the
   * stored path. With `splitOver` (a storage's name limit), a longer stored name is written as
   * nested piece folders (FORMAT.md 6.6), as the app writes it to such a storage.
   */
  async function addFile(
    relPath: string,
    plain: Uint8Array,
    plainNames = false,
    splitOver?: number,
  ): Promise<string> {
    const stored = plainNames ? relPath : await encryptPath(subkeys, relPath, { splitOver });
    const target = join(encDir, ...stored.split("/"));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, await encryptBytes(subkeys, plain));
    return stored;
  }

  async function addOriginals(plainNames = false): Promise<void> {
    for (const [rel, bytes] of Object.entries(ORIGINALS)) await addFile(rel, bytes, plainNames);
  }

  async function expectOriginalsRestored(): Promise<void> {
    expect(await listFiles(outDir)).toEqual(Object.keys(ORIGINALS).sort());
    for (const [rel, bytes] of Object.entries(ORIGINALS)) {
      expect(new Uint8Array(await readFile(join(outDir, ...rel.split("/"))))).toEqual(bytes);
    }
  }

  /** The originals are restored, and the only other files are `extra`. */
  async function expectOriginalsRestoredBeside(extra: string[]): Promise<void> {
    expect(await listFiles(outDir)).toEqual([...Object.keys(ORIGINALS), ...extra].sort());
    for (const [rel, bytes] of Object.entries(ORIGINALS)) {
      expect(new Uint8Array(await readFile(join(outDir, ...rel.split("/"))))).toEqual(bytes);
    }
  }

  async function restore(...args: string[]) {
    const c = capture();
    const code = await run(["restore", "--key", KEY, ...args], c.io);
    return { code, stdout: c.stdout(), stderr: c.stderr() };
  }

  describe("name", () => {
    it("encrypts a path and decrypts it back", async () => {
      const enc = capture();
      expect(await run(["name", "encrypt", "--key", KEY, "/a/b.txt"], enc.io)).toBe(0);
      expect(enc.stderr()).toBe("");
      const stored = enc.stdout();
      expect(stored).toMatch(/^\/[a-z2-7]+\/[a-z2-7]+\n$/);
      expect(stored.trimEnd()).toBe(await encryptPath(subkeys, "/a/b.txt"));

      const dec = capture();
      expect(await run(["name", "decrypt", "--key", KEY, stored.trimEnd()], dec.io)).toBe(0);
      expect(dec.stdout()).toBe("/a/b.txt\n");
      expect(dec.stderr()).toBe("");
    });

    it("escapes control, bidi and zero-width characters in a decrypted name", async () => {
      const stored = await encryptPath(subkeys, "dir\u202e/a\u0007b\u200b\ufeff.txt");
      const c = capture();
      expect(await run(["name", "decrypt", "--key", KEY, stored], c.io)).toBe(0);
      expect(c.stdout()).toBe("dir\\u{202E}/a\\x07b\\u{200B}\\u{FEFF}.txt\n");
    });

    it("exits 4 on a stored name that does not decrypt", async () => {
      const c = capture();
      const bogus = encodeBase32(new Uint8Array(randomBytes(40)));
      expect(await run(["name", "decrypt", "--key", KEY, bogus], c.io)).toBe(4);
      expect(c.stdout()).toBe("");
      expect(c.stderr()).toMatch(/^error: /);
    });

    it("exits 4 when a stored name was encrypted under another key", async () => {
      const stored = await encryptPath(subkeys, "a.txt");
      const c = capture();
      expect(await run(["name", "decrypt", "--key", OTHER_KEY, stored], c.io)).toBe(4);
      expect(c.stderr()).not.toContain(OTHER_KEY);
    });

    it("needs the key (exit 3)", async () => {
      const c = capture();
      expect(await run(["name", "encrypt", "a.txt"], c.io)).toBe(3);
    });

    it("rejects an unknown mode or a missing path (exit 2)", async () => {
      for (const argv of [["name", "scramble", "a"], ["name", "encrypt"], ["name"]]) {
        const c = capture();
        expect(await run([...argv, "--key", KEY], c.io)).toBe(2);
        expect(c.stdout()).toBe("");
      }
    });

    it("decrypts a path that holds a long name stored as piece folders", async () => {
      const stored = await encryptPath(subkeys, `docs/${LONG_FILE}`, { splitOver: 255 });
      expect(stored.split("/")).toHaveLength(3);
      const c = capture();
      expect(await run(["name", "decrypt", "--key", KEY, stored], c.io)).toBe(0);
      expect(c.stdout()).toBe(`docs/${LONG_FILE}\n`);
      expect(c.stderr()).toBe("");

      // The same name stored whole decrypts to the same path.
      const whole = capture();
      const wholePath = await encryptPath(subkeys, `docs/${LONG_FILE}`);
      expect(await run(["name", "decrypt", "--key", KEY, wholePath], whole.io)).toBe(0);
      expect(whole.stdout()).toBe(`docs/${LONG_FILE}\n`);
    });

    it("exits 4 on a path that ends in pieces without their last piece", async () => {
      const stored = await encryptPath(subkeys, `docs/${FOUR_SEGMENTS}`, { splitOver: 255 });
      const segments = stored.split("/");
      expect(segments).toHaveLength(5);
      for (const cut of [segments.slice(0, -1), segments.slice(0, 2), [segments[4] as string]]) {
        const c = capture();
        expect(await run(["name", "decrypt", "--key", KEY, cut.join("/")], c.io)).toBe(4);
        expect(c.stdout()).toBe("");
        expect(c.stderr()).toMatch(/^error: /);
      }
    });

    it("--max-name-length gives the stored path on a storage with that name limit", async () => {
      const whole = await encryptPath(subkeys, LONG_FILE);
      expect(whole).toHaveLength(256);
      const encrypt = async (...flags: string[]) => {
        const c = capture();
        const code = await run(["name", "encrypt", "--key", KEY, ...flags, `docs/${LONG_FILE}`], c.io);
        expect(c.stderr()).toBe("");
        expect(code).toBe(0);
        return c.stdout();
      };
      const docs = await encryptPath(subkeys, "docs");

      // Without the flag every name is whole, as before any limit.
      expect(await encrypt()).toBe(`${docs}/${whole}\n`);
      // At 255 the 256-character stored name is two segments: a piece of 143, a last piece of 115.
      const split = await encrypt("--max-name-length", "255");
      expect(split).toBe(`${docs}/${splitStoredName(whole).join("/")}\n`);
      expect(split.trimEnd().split("/").map((s) => s.length)).toEqual([docs.length, 143, 115]);
      // A stored name exactly at the limit stays whole.
      expect(await encrypt("--max-name-length", "256")).toBe(`${docs}/${whole}\n`);
      // Its lowest value, 143: the name is split the same way (the piece length never changes).
      expect(await encrypt("--max-name-length", "143")).toBe(split);

      const back = capture();
      expect(await run(["name", "decrypt", "--key", KEY, split.trimEnd()], back.io)).toBe(0);
      expect(back.stdout()).toBe(`docs/${LONG_FILE}\n`);
    });

    it("--max-name-length below 143 or not a number of bytes is a usage error (exit 2)", async () => {
      for (const value of ["142", "0", "abc", "255.5", "1e3", ""]) {
        const c = capture();
        expect(await run(["name", "encrypt", "--key", KEY, "--max-name-length", value, "a"], c.io)).toBe(2);
        expect(c.stdout()).toBe("");
        expect(c.stderr()).toBe("error: --max-name-length must be a number of bytes, 143 or more\n");
      }
    });
  });

  describe("restore", () => {
    it("restores nested encrypted names and contents to the original tree", async () => {
      await addOriginals();
      const r = await restore(encDir, outDir);
      expect(r.stderr).toBe(`restored 3 files, 0 failed, 0 skipped\n${NOTE}`);
      expect(r.stdout).toBe("");
      expect(r.code).toBe(0);
      await expectOriginalsRestored();
      if (process.platform !== "win32") {
        for (const rel of Object.keys(ORIGINALS)) {
          expect((await stat(join(outDir, ...rel.split("/")))).mode & 0o777).toBe(0o600);
        }
      }
    });

    it("continues past a tampered file, names it by its stored path, and exits 4", async () => {
      await addOriginals();
      const stored = await addFile("docs/tampered.bin", new Uint8Array(randomBytes(70_000)));
      const path = join(encDir, ...stored.split("/"));
      const bytes = await readFile(path);
      bytes[bytes.length - 1]! ^= 0x01;
      await writeFile(path, bytes);

      const r = await restore(encDir, outDir);
      expect(r.code).toBe(4);
      expect(r.stderr).toContain(`error: ${stored}: `);
      expect(r.stderr).not.toContain("tampered");
      expect(r.stderr).toMatch(/restored 3 files, 1 failed, 0 skipped\n$/);
      await expectOriginalsRestored();
      // The failed file left no temp file anywhere in the output tree.
      const all = await readdir(outDir, { recursive: true });
      expect(all.filter((n) => n.endsWith(".tmp"))).toEqual([]);
    });

    it("restores a file with a 255-byte name (the temp name does not grow with it)", async () => {
      const name = `${"z".repeat(251)}.bin`;
      const data = new Uint8Array(randomBytes(1000));
      await addFile(`docs/${name}`, data, true);
      const r = await restore("--plain-names", encDir, outDir);
      expect(r.stderr).toBe(`restored 1 files, 0 failed, 0 skipped\n${NOTE}`);
      expect(r.code).toBe(0);
      expect(new Uint8Array(await readFile(join(outDir, "docs", name)))).toEqual(data);
      const all = await readdir(outDir, { recursive: true });
      expect(all.filter((n) => n.endsWith(".tmp"))).toEqual([]);
    });

    it("restores a tree whose names were not encrypted with --plain-names", async () => {
      await addOriginals(true);
      const r = await restore("--plain-names", encDir, outDir);
      expect(r.stderr).toBe(`restored 3 files, 0 failed, 0 skipped\n${NOTE}`);
      expect(r.code).toBe(0);
      await expectOriginalsRestored();
    });

    it("reports a system error by stored path and code, never the plaintext name", async () => {
      await addOriginals();
      const stored = await encryptPath(subkeys, "top.txt");
      // A directory already sits at the decrypted output path: with --overwrite, renaming onto
      // it fails (EISDIR).
      await mkdir(join(outDir, "top.txt"), { recursive: true });
      await writeFile(join(outDir, "top.txt", "keep"), "");

      const r = await restore("--overwrite", encDir, outDir);
      expect(r.code).toBe(4);
      expect(r.stderr).toContain(`error: ${stored}: cannot write output (EISDIR)\n`);
      expect(r.stderr).not.toContain("top.txt");
      expect(r.stderr).toMatch(/restored 2 files, 1 failed, 0 skipped\n$/);
    });

    it("skips stray non-backup files such as .DS_Store and still exits 0", async () => {
      await addOriginals();
      const docsDir = (await encryptPath(subkeys, "docs")) as string;
      await writeFile(join(encDir, ".DS_Store"), new Uint8Array(randomBytes(6148)));
      await writeFile(join(encDir, docsDir, ".DS_Store"), new Uint8Array(randomBytes(200)));
      await mkdir(join(encDir, "__MACOSX"));
      await writeFile(join(encDir, "__MACOSX", "x"), "");

      const r = await restore(encDir, outDir);
      expect(r.code).toBe(0);
      expect(r.stderr).toContain("skipped: .DS_Store: not an encrypted backup file\n");
      expect(r.stderr).toContain(`skipped: ${docsDir}/.DS_Store: not an encrypted backup file\n`);
      expect(r.stderr).toContain("skipped: __MACOSX/x: not an encrypted backup file\n");
      expect(r.stderr).not.toContain("error: ");
      expect(r.stderr.endsWith(`restored 3 files, 0 failed, 3 skipped\n${NOTE}`)).toBe(true);
      await expectOriginalsRestored();
    });

    describe("in encrypted-names mode, a name that does not decode", () => {
      /** A Finder .DS_Store starts 00 00 00 01 "Bud1". */
      const finder = () => {
        const b = new Uint8Array(randomBytes(300));
        b.set([0, 0, 0, 1]);
        return b;
      };
      const NOT_VALID = "stored name is not a valid encrypted name";

      it("is skipped when its content is not ECS1 (junk or stray files)", async () => {
        await addOriginals();
        const valid = await encryptPath(subkeys, "inside-macosx.bin");
        const stray: [string, Uint8Array][] = [
          [".DS_Store", finder()],
          ["Thumbs.db", finder()],
          ["desktop.ini", new Uint8Array(0)],
          ["._x", finder()],
          [`__MACOSX/${valid}`, finder()],
          ["notes.txt", new TextEncoder().encode("just some notes\n")],
        ];
        for (const [rel, content] of stray) {
          await mkdir(dirname(join(encDir, rel)), { recursive: true });
          await writeFile(join(encDir, rel), content);
        }
        const r = await restore(encDir, outDir);
        expect(r.code).toBe(0);
        for (const [rel] of stray) {
          expect(r.stderr).toContain(`skipped: ${rel}: not an encrypted backup file\n`);
        }
        expect(r.stderr).not.toContain("error: ");
        expect(r.stderr.endsWith(`restored 3 files, 0 failed, 6 skipped\n${NOTE}`)).toBe(true);
        await expectOriginalsRestored();
      });

      it.each(["foo", ".DS_Store", "Thumbs.db", "._report.pdf", "__MACOSX/x"])(
        "fails a real backup renamed to %s, even when it is the only file",
        async (rel) => {
          await mkdir(dirname(join(encDir, rel)), { recursive: true });
          await writeFile(join(encDir, rel), await encryptBytes(subkeys, new Uint8Array(10)));
          const r = await restore(encDir, outDir);
          expect(r.stderr).toBe(`error: ${rel}: ${NOT_VALID}\nrestored 0 files, 1 failed, 0 skipped\n`);
          expect(r.code).toBe(4);
        },
      );

      it("fails a truncated backup renamed to foo, beside a restored tree", async () => {
        await addOriginals();
        const ct = await encryptBytes(subkeys, new Uint8Array(5000));
        await writeFile(join(encDir, "foo"), ct.subarray(0, 3)); // "ECS"
        const r = await restore(encDir, outDir);
        expect(r.code).toBe(4);
        expect(r.stderr).toContain(`error: foo: ${NOT_VALID}\n`);
        expect(r.stderr).not.toContain("skipped: ");
        expect(r.stderr).toMatch(/restored 3 files, 1 failed, 0 skipped\n$/);
        await expectOriginalsRestored();
      });
    });

    describe("when nothing is restored", () => {
      it("fails an empty encrypted directory (exit 4)", async () => {
        const r = await restore(encDir, outDir);
        expect(r.stderr).toBe("restored 0 files, 0 failed, 0 skipped\nerror: nothing restored\n");
        expect(r.code).toBe(4);
      });

      it("fails a directory holding only a .DS_Store (exit 4)", async () => {
        await writeFile(join(encDir, ".DS_Store"), new Uint8Array(randomBytes(100)));
        for (const plain of [[], ["--plain-names"]]) {
          const r = await restore(...plain, encDir, outDir);
          expect(r.stderr).toBe(
            "skipped: .DS_Store: not an encrypted backup file\n" +
              "warning: 1 file(s) skipped as not part of the backup\n" +
              "restored 0 files, 0 failed, 1 skipped\n" +
              "error: nothing restored\n",
          );
          expect(r.code).toBe(4);
        }
      });

      it("fails a directory holding only a symlink (exit 4)", async () => {
        await symlink(join(dir, "nowhere"), join(encDir, await encryptPath(subkeys, "l")));
        const r = await restore(encDir, outDir);
        expect(r.stderr).toMatch(/restored 0 files, 1 failed, 0 skipped\nerror: nothing restored\n$/);
        expect(r.code).toBe(4);
      });

      it("does not add the message when every regular file failed", async () => {
        const stored = await addFile("a.bin", new Uint8Array(10));
        await writeFile(join(encDir, stored), new Uint8Array(10));
        const r = await restore(encDir, outDir);
        expect(r.stderr).toMatch(/restored 0 files, 1 failed, 0 skipped\n$/);
        expect(r.code).toBe(4);
      });
    });

    it("warns about skipped files but exits 0 when the rest restored", async () => {
      await addOriginals();
      await writeFile(join(encDir, ".DS_Store"), new Uint8Array(randomBytes(100)));
      const r = await restore(encDir, outDir);
      expect(r.stderr).toBe(
        "skipped: .DS_Store: not an encrypted backup file\n" +
          "warning: 1 file(s) skipped as not part of the backup\n" +
          `restored 3 files, 0 failed, 1 skipped\n${NOTE}`,
      );
      expect(r.code).toBe(0);
      await expectOriginalsRestored();
    });

    describe("a top-level .ecs-versions folder (previous versions kept by the app)", () => {
      const STAMP = "20261111T093000123Z";
      const versionsLine = (name: string, n: number) =>
        `skipped: ${name}: ${n} ${n === 1 ? "entry" : "entries"} ` +
        "(previous versions; list or restore them with `storagerelay versions`)\n";

      /** Writes a version of `relPath` as the app does: `<folder>/<stored relPath>/<stamp>`. */
      async function addVersion(relPath: string, plainNames = false, folder = ".ecs-versions") {
        const stored = plainNames ? relPath : await encryptPath(subkeys, relPath);
        const target = join(encDir, folder, ...stored.split("/"), STAMP);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, await encryptBytes(subkeys, new Uint8Array(randomBytes(500))));
      }

      it("is skipped in a whole-bucket download with encrypted names (exit 0)", async () => {
        await addOriginals();
        await addVersion("docs/report.pdf");
        await addVersion("top.txt");
        const r = await restore(encDir, outDir);
        expect(r.stderr).toBe(
          `${versionsLine(".ecs-versions", 2)}restored 3 files, 0 failed, 0 skipped\n${NOTE}`,
        );
        expect(r.code).toBe(0);
        await expectOriginalsRestored();
      });

      it("is skipped with --plain-names too, and nothing under it is written (exit 0)", async () => {
        await addOriginals(true);
        await addVersion("docs/report.pdf", true);
        await addVersion("top.txt", true);
        const r = await restore("--plain-names", encDir, outDir);
        expect(r.stderr).toBe(
          `${versionsLine(".ecs-versions", 2)}restored 3 files, 0 failed, 0 skipped\n${NOTE}`,
        );
        expect(r.code).toBe(0);
        await expectOriginalsRestored();
      });

      it.each([".ECS-Versions", ".ecs-versions.", ".ecs-versions ", "\uff0eecs-versions"])(
        "is skipped under the reserved variant %j",
        async (folder) => {
          await addOriginals();
          await addVersion("top.txt", false, folder);
          const r = await restore(encDir, outDir);
          expect(r.stderr).toContain(versionsLine(folder, 1));
          expect(r.stderr).not.toContain("error: ");
          expect(r.stderr.endsWith(`restored 3 files, 0 failed, 0 skipped\n${NOTE}`)).toBe(true);
          expect(r.code).toBe(0);
          await expectOriginalsRestored();
        },
      );

      it("restore's skip line for .ecs-versions names `storagerelay versions`", async () => {
        await addOriginals();
        await addVersion("top.txt");
        const r = await restore(encDir, outDir);
        expect(r.stderr).toContain(
          "skipped: .ecs-versions: 1 entry (previous versions; list or restore them with " +
            "`storagerelay versions`)\n",
        );
        expect(r.stderr).not.toContain("storagerelay decrypt");
        expect(r.code).toBe(0);
      });

      it("is not a backup on its own: only versions means nothing restored (exit 4)", async () => {
        await addVersion("top.txt");
        const r = await restore(encDir, outDir);
        expect(r.stderr).toBe(
          versionsLine(".ecs-versions", 1) +
            "restored 0 files, 0 failed, 0 skipped\nerror: nothing restored\n",
        );
        expect(r.code).toBe(4);
      });

      it("is restored like any folder when it is deeper in the tree (--plain-names)", async () => {
        await addOriginals(true);
        const data = new TextEncoder().encode("a user folder that happens to use the name\n");
        await addFile("docs/.ecs-versions/note.txt", data, true);
        const r = await restore("--plain-names", encDir, outDir);
        expect(r.stderr).toBe(`restored 4 files, 0 failed, 0 skipped\n${NOTE}`);
        expect(r.code).toBe(0);
        const restored = await readFile(join(outDir, "docs", ".ecs-versions", "note.txt"));
        expect(new Uint8Array(restored)).toEqual(data);
      });

      it("is not skipped deeper in the tree with encrypted names (the stored name fails)", async () => {
        await addOriginals();
        const docsDir = (await encryptPath(subkeys, "docs")) as string;
        const rel = `${docsDir}/.ecs-versions/${STAMP}`;
        await mkdir(join(encDir, docsDir, ".ecs-versions"));
        const ct = await encryptBytes(subkeys, new Uint8Array(10));
        await writeFile(join(encDir, ...rel.split("/")), ct);
        const r = await restore(encDir, outDir);
        expect(r.stderr).toBe(
          `error: ${rel}: stored name is not a valid encrypted name\n` +
            "restored 3 files, 1 failed, 0 skipped\n",
        );
        expect(r.code).toBe(4);
        await expectOriginalsRestored();
      });
    });

    it("fails, never skips, a validly named backup truncated to 50 bytes", async () => {
      await addOriginals();
      const stored = await addFile("truncated.bin", new Uint8Array(randomBytes(5000)));
      const path = join(encDir, ...stored.split("/"));
      await writeFile(path, (await readFile(path)).subarray(0, 50));

      const r = await restore(encDir, outDir);
      expect(r.code).toBe(4);
      expect(r.stderr).toContain(`error: ${stored}: `);
      expect(r.stderr).not.toContain("skipped: ");
      expect(r.stderr).toMatch(/restored 3 files, 1 failed, 0 skipped\n$/);
    });

    it("fails, never skips, a validly named backup whose magic was overwritten", async () => {
      await addOriginals();
      const stored = await addFile("no-magic.bin", new Uint8Array(randomBytes(5000)));
      const path = join(encDir, ...stored.split("/"));
      const bytes = await readFile(path);
      bytes.fill(0, 0, 4);
      await writeFile(path, bytes);

      const r = await restore(encDir, outDir);
      expect(r.code).toBe(4);
      expect(r.stderr).toContain(`error: ${stored}: `);
      expect(r.stderr).not.toContain("skipped: ");
      expect(r.stderr).toMatch(/restored 3 files, 1 failed, 0 skipped\n$/);
    });

    describe("with --plain-names", () => {
      /** A Finder .DS_Store starts 00 00 00 01 "Bud1". */
      const dsStore = () => {
        const b = new Uint8Array(randomBytes(6148));
        b.set([0, 0, 0, 1]);
        return b;
      };

      it("skips only well-known junk files, by name, and exits 0", async () => {
        await addOriginals(true);
        const junk = [
          ".DS_Store",
          "docs/.DS_Store",
          "docs/._report.pdf",
          "._foo",
          "Thumbs.db",
          "docs/THUMBS.DB",
          "desktop.ini",
          "docs/Desktop.INI",
          "__MACOSX/x",
          "__MACOSX/docs/._report.pdf",
          "docs/__MACOSX/notes.txt",
        ];
        for (const rel of junk) {
          await mkdir(dirname(join(encDir, rel)), { recursive: true });
          await writeFile(join(encDir, rel), dsStore());
        }
        const r = await restore("--plain-names", encDir, outDir);
        expect(r.code).toBe(0);
        for (const rel of junk) {
          expect(r.stderr).toContain(`skipped: ${rel}: not an encrypted backup file\n`);
        }
        expect(r.stderr).not.toContain("error: ");
        expect(r.stderr.endsWith(`restored 3 files, 0 failed, ${junk.length} skipped\n${NOTE}`)).toBe(true);
        await expectOriginalsRestored();
      });

      it("restores a real backup file stored under a junk name such as ._report.pdf", async () => {
        await addOriginals(true);
        const data = new Uint8Array(randomBytes(3000));
        const dsData = new Uint8Array(randomBytes(200));
        await addFile("docs/._report.pdf", data, true);
        await addFile(".DS_Store", dsData, true);
        await addFile("__MACOSX/kept.bin", dsData, true);
        const r = await restore("--plain-names", encDir, outDir);
        expect(r.stderr).toBe(`restored 6 files, 0 failed, 0 skipped\n${NOTE}`);
        expect(r.code).toBe(0);
        expect(new Uint8Array(await readFile(join(outDir, "docs", "._report.pdf")))).toEqual(data);
        expect(new Uint8Array(await readFile(join(outDir, ".DS_Store")))).toEqual(dsData);
        expect(new Uint8Array(await readFile(join(outDir, "__MACOSX", "kept.bin")))).toEqual(dsData);
      });

      it.each([
        ["a truncated ECS1 file (50 bytes)", "trunc"],
        ['just "EC"', "EC"],
      ])("fails a .DS_Store holding %s rather than skipping it", async (_label, kind) => {
        await addOriginals(true);
        const content =
          kind === "trunc"
            ? (await encryptBytes(subkeys, new Uint8Array(5000))).subarray(0, 50)
            : new TextEncoder().encode("EC");
        await writeFile(join(encDir, "docs", ".DS_Store"), content);
        const r = await restore("--plain-names", encDir, outDir);
        expect(r.code).toBe(4);
        expect(r.stderr).toContain("error: docs/.DS_Store: ");
        expect(r.stderr).not.toContain("skipped: ");
        expect(r.stderr).toMatch(/restored 3 files, 1 failed, 0 skipped\n$/);
      });

      it("skips an empty junk-named file", async () => {
        await addOriginals(true);
        await writeFile(join(encDir, "Thumbs.db"), "");
        const r = await restore("--plain-names", encDir, outDir);
        expect(r.code).toBe(0);
        expect(r.stderr).toContain("skipped: Thumbs.db: not an encrypted backup file\n");
      });

      it("fails, never skips, a backup whose first magic byte was flipped", async () => {
        await addOriginals(true);
        const stored = await addFile("flipped.bin", new Uint8Array(randomBytes(5000)), true);
        const path = join(encDir, stored);
        const bytes = await readFile(path);
        bytes[0]! ^= 0x01;
        await writeFile(path, bytes);
        const r = await restore("--plain-names", encDir, outDir);
        expect(r.code).toBe(4);
        expect(r.stderr).toContain("error: flipped.bin: ");
        expect(r.stderr).not.toContain("skipped: ");
        expect(r.stderr).toMatch(/restored 3 files, 1 failed, 0 skipped\n$/);
      });

      it.each([
        ["notes.txt", new TextEncoder().encode("just some notes\n")],
        ["docs/.DS_Store.bak", dsStore()],
        ["x.DS_Store", dsStore()],
        ["_.foo", dsStore()],
        ["MACOSX/x", dsStore()],
      ])("fails an arbitrary non-ECS1 file %s rather than skipping it", async (rel, content) => {
        await addOriginals(true);
        await mkdir(dirname(join(encDir, rel)), { recursive: true });
        await writeFile(join(encDir, rel), content);
        const r = await restore("--plain-names", encDir, outDir);
        expect(r.code).toBe(4);
        expect(r.stderr).toContain(`error: ${rel}: `);
        expect(r.stderr).not.toContain("skipped: ");
        expect(r.stderr).toMatch(/restored 3 files, 1 failed, 0 skipped\n$/);
      });

      it.each([
        ["an empty file", new Uint8Array(0)],
        ['a 2-byte file "EC"', new TextEncoder().encode("EC")],
      ])("fails %s rather than skipping it", async (_label, content) => {
        await addOriginals(true);
        await writeFile(join(encDir, "odd.bin"), content);
        const r = await restore("--plain-names", encDir, outDir);
        expect(r.code).toBe(4);
        expect(r.stderr).toContain("error: odd.bin: ");
        expect(r.stderr).toMatch(/restored 3 files, 1 failed, 0 skipped\n$/);
      });

      it("fails a real backup truncated to 50 bytes (starts with ECS1)", async () => {
        await addOriginals(true);
        const stored = await addFile("truncated.bin", new Uint8Array(randomBytes(5000)), true);
        const path = join(encDir, stored);
        const truncated = (await readFile(path)).subarray(0, 50);
        expect(new TextDecoder().decode(truncated.subarray(0, 4))).toBe("ECS1");
        await writeFile(path, truncated);
        const r = await restore("--plain-names", encDir, outDir);
        expect(r.code).toBe(4);
        expect(r.stderr).toContain("error: truncated.bin: ");
        expect(r.stderr).toMatch(/restored 3 files, 1 failed, 0 skipped\n$/);
      });
    });

    it("still fails a file with ECS1 magic but a malformed header", async () => {
      await addOriginals();
      const bad = await encryptPath(subkeys, "bad-header.bin");
      const bytes = new Uint8Array(200);
      bytes.set(new TextEncoder().encode("ECS1"));
      await writeFile(join(encDir, bad), bytes);
      const r = await restore(encDir, outDir);
      expect(r.code).toBe(4);
      expect(r.stderr).toContain(`error: ${bad}: `);
      expect(r.stderr).toMatch(/restored 3 files, 1 failed, 0 skipped\n$/);
    });

    it("exits 3 for a wrong key even with a stray .DS_Store", async () => {
      await addOriginals();
      await writeFile(join(encDir, ".DS_Store"), new Uint8Array(randomBytes(6148)));
      const c = capture();
      const code = await run(["restore", "--key", OTHER_KEY, encDir, outDir], c.io);
      expect(code).toBe(3);
      expect(c.stderr()).toContain("skipped: .DS_Store: not an encrypted backup file\n");
      expect(c.stderr()).toMatch(/restored 0 files, 3 failed, 1 skipped\n$/);
    });

    it("exits 3 for a wrong key even when one validly named file is too short for a header", async () => {
      await addOriginals();
      // Shorter than the 96-byte header, so its key id cannot be read: with the wrong key it
      // fails on its name (IntegrityError), not with KeyError. Still a wrong-key run.
      const short = await encryptPath(subkeys, "short.bin");
      await writeFile(join(encDir, short), new Uint8Array(50));
      const c = capture();
      const code = await run(["restore", "--key", OTHER_KEY, encDir, outDir], c.io);
      expect(c.stderr()).toContain(`error: ${short}: `);
      expect(c.stderr()).toMatch(/restored 0 files, 4 failed, 0 skipped\n/);
      expect(code).toBe(3);
    });

    it("reports an undecryptable stored name as a per-file error", async () => {
      await addOriginals();
      const bogus = encodeBase32(new Uint8Array(randomBytes(40)));
      await writeFile(join(encDir, bogus), await encryptBytes(subkeys, new Uint8Array(10)));

      // Valid canonical base32 of 40 bytes: it looks like an encrypted name but fails
      // authentication, which may be tampering, so it is a failure rather than skipped.
      const r = await restore(encDir, outDir);
      expect(r.code).toBe(4);
      expect(r.stderr).toContain(`error: ${bogus}: `);
      expect(r.stderr).not.toContain(`skipped: ${bogus}`);
      expect(r.stderr).toMatch(/restored 3 files, 1 failed, 0 skipped\n$/);
      await expectOriginalsRestored();
    });

    it("escapes bidi and zero-width characters of a stored name in its error line", async () => {
      await addOriginals(true);
      // An empty file is a failure under --plain-names; its name must reach stderr escaped.
      await writeFile(join(encDir, "evil\u202egnp\u200b\u2066.exe"), "");
      const r = await restore("--plain-names", encDir, outDir);
      expect(r.code).toBe(4);
      expect(r.stderr).toContain("error: evil\\u{202E}gnp\\u{200B}\\u{2066}.exe: ");
      expect(r.stderr).not.toMatch(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/);
    });

    it("skips symlinks without following them", async () => {
      await addOriginals();
      // An encrypted file and an encrypted directory outside the backup tree.
      const outside = join(dir, "outside");
      await mkdir(outside);
      const secret = new TextEncoder().encode("OUTSIDE-SECRET");
      await writeFile(join(outside, "secret.ecs"), await encryptBytes(subkeys, secret));
      const fileLink = await encryptPath(subkeys, "linked.txt");
      const dirLink = await encryptPath(subkeys, "linked-dir");
      await symlink(join(outside, "secret.ecs"), join(encDir, fileLink));
      await symlink(outside, join(encDir, dirLink));

      const named = await restore(encDir, outDir);
      expect(named.code).toBe(4);
      expect(named.stderr).toContain(`error: ${fileLink}: skipped symlink\n`);
      expect(named.stderr).toContain(`error: ${dirLink}: skipped symlink\n`);
      expect(named.stderr).toMatch(/restored 3 files, 2 failed, 0 skipped\n$/);
      await expectOriginalsRestored();

      // --plain-names must not follow them either.
      const plainOut = join(dir, "plain-out");
      const plain = await restore("--plain-names", encDir, plainOut);
      expect(plain.code).toBe(4);
      expect(plain.stderr).toContain(`error: ${fileLink}: skipped symlink\n`);
      expect(plain.stderr).toContain(`error: ${dirLink}: skipped symlink\n`);
      expect(plain.stderr).toMatch(/restored 3 files, 2 failed, 0 skipped\n$/);

      for (const root of [outDir, plainOut]) {
        const files = await listFiles(root);
        expect(files).toHaveLength(3);
        for (const rel of files) {
          expect(await readFile(join(root, rel), "utf8")).not.toContain("OUTSIDE-SECRET");
        }
      }
    });

    it.skipIf(process.platform === "win32")("skips a FIFO as a non-regular file", async () => {
      await addOriginals();
      const fifo = await encryptPath(subkeys, "pipe");
      execFileSync("mkfifo", [join(encDir, fifo)]);
      const r = await restore(encDir, outDir);
      expect(r.code).toBe(4);
      expect(r.stderr).toContain(`error: ${fifo}: skipped non-regular file\n`);
      expect(r.stderr).toMatch(/restored 3 files, 1 failed, 0 skipped\n$/);
      await expectOriginalsRestored();
    });

    it("exits 3 and writes no files when every file fails with the wrong key", async () => {
      await addOriginals();
      const c = capture();
      const code = await run(["restore", "--key", OTHER_KEY, encDir, outDir], c.io);
      expect(code).toBe(3);
      expect(c.stderr()).toMatch(/restored 0 files, 3 failed, 0 skipped\n$/);
      expect(c.stderr()).not.toContain(OTHER_KEY);
      expect(c.stderr()).not.toContain(KEY);
      const outFiles = await listFiles(outDir).catch(() => []);
      expect(outFiles).toEqual([]);
    });

    it("refuses to write through a symlinked directory already in the output tree", async () => {
      await addOriginals();
      const elsewhere = join(dir, "elsewhere");
      await mkdir(elsewhere);
      await mkdir(outDir);
      await symlink(elsewhere, join(outDir, "docs"));

      const r = await restore(encDir, outDir);
      expect(r.code).toBe(4);
      expect(r.stderr).toMatch(/restored 1 files, 2 failed, 0 skipped\n$/);
      expect(r.stderr.match(/refusing to write outside output directory\n/g)).toHaveLength(2);
      expect(await readdir(elsewhere, { recursive: true })).toEqual([]);
      expect(await listFiles(outDir)).toEqual(["top.txt"]);
    });

    // macOS and Linux only: on Windows restore does not guard against this (docs/recovery.md).
    describe.skipIf(process.platform === "win32")(
      "a folder of the output tree replaced by a symlink while restore runs",
      () => {
        const DATA = new TextEncoder().encode("restored contents\n");
        const OLD = "a file outside the output folder, keep me\n";
        const TEMP_FILE = /^\.ecs-[0-9a-f]{16}\.tmp$/;

        /**
         * At the first temp-file open (once restore has checked every folder), moves
         * `<outDir>/docs` aside to `docs-moved` and puts a symlink to `target` in its place.
         */
        function swapDocsAtTempOpen(target: string): void {
          let swapped = false;
          fsHooks.open = async (path, flags, mode, real) => {
            if (!swapped && flags === "wx" && TEMP_FILE.test(basename(path))) {
              swapped = true;
              await rename(join(outDir, "docs"), join(outDir, "docs-moved"));
              await symlink(target, join(outDir, "docs"));
            }
            return real(path, flags, mode);
          };
        }

        it("writes the file into the folder it checked, never through the symlink", async () => {
          const elsewhere = join(dir, "elsewhere");
          await mkdir(elsewhere);
          await addFile("docs/report.pdf", DATA);
          swapDocsAtTempOpen(elsewhere);
          const cwd = process.cwd();

          const r = await restore(encDir, outDir);
          expect(process.cwd()).toBe(cwd);
          expect(r.stderr).toBe(`restored 1 files, 0 failed, 0 skipped\n${NOTE}`);
          expect(r.code).toBe(0);
          expect(await readdir(elsewhere)).toEqual([]);
          expect(await readlink(join(outDir, "docs"))).toBe(elsewhere);
          expect(new Uint8Array(await readFile(join(outDir, "docs-moved", "report.pdf")))).toEqual(
            DATA,
          );
          expect(await listFiles(outDir)).toEqual(["docs-moved/report.pdf"]);
        });

        it("with --overwrite, never replaces a file of the same name outside the tree", async () => {
          const elsewhere = join(dir, "elsewhere");
          await mkdir(elsewhere);
          await writeFile(join(elsewhere, "report.pdf"), OLD);
          await addFile("docs/report.pdf", DATA);
          swapDocsAtTempOpen(elsewhere);
          const cwd = process.cwd();

          const r = await restore("--overwrite", encDir, outDir);
          expect(process.cwd()).toBe(cwd);
          expect(r.stderr).toBe(`restored 1 files, 0 failed, 0 skipped\n${NOTE}`);
          expect(r.code).toBe(0);
          expect(await readdir(elsewhere)).toEqual(["report.pdf"]);
          expect(await readFile(join(elsewhere, "report.pdf"), "utf8")).toBe(OLD);
          expect(new Uint8Array(await readFile(join(outDir, "docs-moved", "report.pdf")))).toEqual(
            DATA,
          );
        });

        it("refuses to write when the output folder itself was replaced by a symlink", async () => {
          const elsewhere = join(dir, "elsewhere");
          const moved = join(dir, "restored-moved");
          await mkdir(elsewhere);
          const stored = await addFile("top.txt", DATA);
          let swapped = false;
          fsHooks.open = async (path, flags, mode, real) => {
            // The first stored file read (numeric flags): the output folder was opened before it.
            if (!swapped && typeof flags === "number") {
              swapped = true;
              await rename(outDir, moved);
              await symlink(elsewhere, outDir);
            }
            return real(path, flags, mode);
          };
          const cwd = process.cwd();

          const r = await restore(encDir, outDir);
          expect(process.cwd()).toBe(cwd);
          expect(r.code).toBe(4);
          expect(r.stderr).toContain(`error: ${stored}: refusing to write outside output directory\n`);
          expect(await readdir(elsewhere)).toEqual([]);
          expect(await readdir(moved)).toEqual([]);
        });

        it("still follows a symlink in the output tree that leads inside it", async () => {
          await mkdir(join(outDir, "a", "b"), { recursive: true });
          await symlink(join("a", "b"), join(outDir, "docs"));
          const notes = new TextEncoder().encode("notes\n");
          await addFile("docs/report.pdf", DATA);
          await addFile("docs/sub/notes.txt", notes);
          const cwd = process.cwd();

          const r = await restore(encDir, outDir);
          expect(process.cwd()).toBe(cwd);
          expect(r.stderr).toBe(`restored 2 files, 0 failed, 0 skipped\n${NOTE}`);
          expect(r.code).toBe(0);
          expect(await listFiles(outDir)).toEqual(["a/b/report.pdf", "a/b/sub/notes.txt"]);
          expect(new Uint8Array(await readFile(join(outDir, "a", "b", "report.pdf")))).toEqual(DATA);
          expect(new Uint8Array(await readFile(join(outDir, "a", "b", "sub", "notes.txt")))).toEqual(
            notes,
          );
        });

        it("refuses a folder swapped for a symlink between its check and entering it", async () => {
          const elsewhere = join(dir, "elsewhere");
          const moved = join(outDir, "docs-moved");
          await mkdir(elsewhere);
          const stored = await addFile("docs/report.pdf", DATA);
          let seen = 0;
          fsHooks.lstat = async (path, real) => {
            const st = await real(path);
            // The second lstat("docs") is the one right before restore enters the folder.
            if (path === "docs" && ++seen === 2) {
              await rename(join(outDir, "docs"), moved);
              await symlink(elsewhere, join(outDir, "docs"));
            }
            return st;
          };
          const cwd = process.cwd();

          const r = await restore(encDir, outDir);
          expect(seen).toBe(2);
          expect(process.cwd()).toBe(cwd);
          expect(r.code).toBe(4);
          expect(r.stderr).toContain(`error: ${stored}: refusing to write outside output directory\n`);
          expect(await readdir(elsewhere)).toEqual([]);
          expect(await readdir(moved)).toEqual([]);
        });

        for (const overwrite of [false, true]) {
          it(`a folder swapped right before the file is ${overwrite ? "renamed" : "linked"} into place: the file lands in the checked folder`, async () => {
            const elsewhere = join(dir, "elsewhere");
            await mkdir(elsewhere);
            if (overwrite) await writeFile(join(elsewhere, "report.pdf"), OLD);
            await addFile("docs/report.pdf", DATA);
            let swapped = false;
            const publish: TwoPaths = async (from, to, real) => {
              if (!swapped && TEMP_FILE.test(basename(from))) {
                swapped = true;
                await rename(join(outDir, "docs"), join(outDir, "docs-moved"));
                await symlink(elsewhere, join(outDir, "docs"));
              }
              await real(from, to);
            };
            if (overwrite) fsHooks.rename = publish;
            else fsHooks.link = publish;
            const cwd = process.cwd();

            const r = await restore(...(overwrite ? ["--overwrite"] : []), encDir, outDir);
            expect(swapped).toBe(true);
            expect(process.cwd()).toBe(cwd);
            expect(r.stderr).toBe(`restored 1 files, 0 failed, 0 skipped\n${NOTE}`);
            expect(r.code).toBe(0);
            expect(await readdir(elsewhere)).toEqual(overwrite ? ["report.pdf"] : []);
            if (overwrite) expect(await readFile(join(elsewhere, "report.pdf"), "utf8")).toBe(OLD);
            expect(await listFiles(outDir)).toEqual(["docs-moved/report.pdf"]);
            expect(new Uint8Array(await readFile(join(outDir, "docs-moved", "report.pdf")))).toEqual(
              DATA,
            );
          });
        }

        it("a file restored while the folder restore started in is deleted still counts as restored", async () => {
          const start = join(dir, "start");
          await mkdir(start);
          await addFile("docs/report.pdf", DATA);
          const cwd = process.cwd();
          let removed = false;
          fsHooks.lstat = async (path, real) => {
            if (!removed) {
              removed = true;
              await rm(start, { recursive: true });
            }
            return real(path);
          };
          process.chdir(start);
          try {
            const r = await restore(encDir, outDir);
            expect(removed).toBe(true);
            expect(r.stderr).toBe(`restored 1 files, 0 failed, 0 skipped\n${NOTE}`);
            expect(r.code).toBe(0);
          } finally {
            process.chdir(cwd);
          }
          expect(new Uint8Array(await readFile(join(outDir, "docs", "report.pdf")))).toEqual(DATA);
        });

        it("writes started together run one at a time: each lands in its folder, a failure does not stop the next", async () => {
          const one = new TextEncoder().encode("one\n");
          const two = new TextEncoder().encode("two\n");
          const a = await addFile("a.bin", one, true);
          const b = await addFile("b.bin", two, true);
          const tree = await openOutputTree(outDir);
          const cwd = process.cwd();

          const results = await Promise.allSettled([
            writeDecrypted(subkeys, tree, join(encDir, a), ["one", "x.bin"], false),
            writeDecrypted(subkeys, tree, join(encDir, b), ["two", "deeper", "x.bin"], false),
            // Started third, so it runs after the first: the same output path.
            writeDecrypted(subkeys, tree, join(encDir, b), ["one", "x.bin"], false),
            writeDecrypted(subkeys, tree, join(encDir, a), ["two", "y.bin"], false),
          ]);
          expect(process.cwd()).toBe(cwd);
          expect(results.map((s) => s.status)).toEqual(["fulfilled", "fulfilled", "rejected", "fulfilled"]);
          expect(((results[2] as PromiseRejectedResult).reason as Error).message).toBe(
            "duplicate output path",
          );
          expect(await listFiles(outDir)).toEqual(["one/x.bin", "two/deeper/x.bin", "two/y.bin"]);
          expect(new Uint8Array(await readFile(join(outDir, "one", "x.bin")))).toEqual(one);
          expect(new Uint8Array(await readFile(join(outDir, "two", "deeper", "x.bin")))).toEqual(two);
          expect(new Uint8Array(await readFile(join(outDir, "two", "y.bin")))).toEqual(one);
        });
      },
    );

    // The longest path the system accepts, in bytes, is PATH_MAX - 1 (4096 on Linux, 1024 on
    // macOS). A path longer than that fails as it always would with absolute paths, even though
    // restore writes from inside the folder it checked.
    describe.skipIf(process.platform === "win32")("an output path longer than the system allows", () => {
      const LONGEST = (process.platform === "darwin" ? 1024 : 4096) - 1;
      const DATA = new TextEncoder().encode("long path\n");

      /** An output folder (not created yet) whose real path is exactly `length` ASCII bytes. */
      async function outputOfLength(length: number): Promise<string> {
        let path = join(await realpath(dir), "o");
        let remaining = length - path.length;
        expect(remaining).toBeGreaterThan(1);
        while (remaining > 0) {
          const n = remaining - 1 > 250 ? Math.min(250, remaining - 3) : remaining - 1;
          path = join(path, "p".repeat(n));
          remaining -= n + 1;
        }
        expect(path.length).toBe(length);
        return path;
      }

      async function restoreInto(out: string) {
        const c = capture();
        const code = await run(["restore", "--key", KEY, "--plain-names", encDir, out], c.io);
        return { code, stderr: c.stderr() };
      }

      it("restores a file whose path is the longest the system accepts", async () => {
        const name = "n".repeat(200);
        const out = await outputOfLength(LONGEST - 1 - name.length);
        await addFile(name, DATA, true);
        const cwd = process.cwd();

        const r = await restoreInto(out);
        expect(process.cwd()).toBe(cwd);
        expect(r.stderr).toBe(`restored 1 files, 0 failed, 0 skipped\n${NOTE}`);
        expect(r.code).toBe(0);
        expect(new Uint8Array(await readFile(join(out, name)))).toEqual(DATA);
      });

      it("fails a file whose output path is one byte too long (ENAMETOOLONG)", async () => {
        const name = "n".repeat(200);
        const out = await outputOfLength(LONGEST - name.length);
        await addFile(name, DATA, true);

        const r = await restoreInto(out);
        expect(r.stderr).toContain(`error: ${name}: cannot write output (ENAMETOOLONG)\n`);
        expect(r.code).toBe(4);
        expect(await readdir(out)).toEqual([]);
      });

      it("fails a file whose temporary file's path would be too long (ENAMETOOLONG)", async () => {
        // <out>/t fits; <out>/.ecs-<16 hex>.tmp (25 bytes after the slash) does not.
        const out = await outputOfLength(LONGEST - 10);
        await addFile("t", DATA, true);

        const r = await restoreInto(out);
        expect(r.stderr).toContain("error: t: cannot write output (ENAMETOOLONG)\n");
        expect(r.code).toBe(4);
        expect(await readdir(out)).toEqual([]);
      });

      it("fails a file in a folder whose path is too long (ENAMETOOLONG)", async () => {
        const folder = "f".repeat(150);
        const out = await outputOfLength(LONGEST - 100);
        await addFile(`${folder}/x`, DATA, true);
        const cwd = process.cwd();

        const r = await restoreInto(out);
        expect(process.cwd()).toBe(cwd);
        expect(r.stderr).toContain(`error: ${folder}/x: cannot write output (ENAMETOOLONG)\n`);
        expect(r.code).toBe(4);
        expect(await readdir(out)).toEqual([]);
      });
    });

    it("never overwrites a file restored earlier in the same run", async () => {
      // Names differing only in case are distinct stored names; on a case-insensitive
      // file system they land on the same output file, which must not be overwritten.
      const upper = new TextEncoder().encode("upper");
      const lower = new TextEncoder().encode("lower");
      await addFile("Foo.txt", upper);
      await addFile("foo.txt", lower);
      await writeFile(join(dir, "CaseProbe"), "");
      const caseInsensitive = await readFile(join(dir, "caseprobe")).then(
        () => true,
        () => false,
      );

      const r = await restore(encDir, outDir);
      if (caseInsensitive) {
        expect(r.code).toBe(4);
        expect(r.stderr).toMatch(/: duplicate output path\n/);
        expect(r.stderr).toMatch(/restored 1 files, 1 failed, 0 skipped\n$/);
        const [name] = await listFiles(outDir);
        const content = await readFile(join(outDir, name!), "utf8");
        expect(content).toBe(name === "Foo.txt" ? "upper" : "lower");
      } else {
        expect(r.code).toBe(0);
        expect(await listFiles(outDir)).toEqual(["Foo.txt", "foo.txt"]);
      }
    });

    describe("an output path that already exists", () => {
      const NEW = new TextEncoder().encode("new contents\n");
      const OLD = "old contents, keep me\n";

      it("is not overwritten without --overwrite (exit 4)", async () => {
        await addOriginals();
        const stored = await addFile("notes.txt", NEW);
        await mkdir(outDir);
        await writeFile(join(outDir, "notes.txt"), OLD);

        const r = await restore(encDir, outDir);
        expect(r.code).toBe(4);
        expect(r.stderr).toContain(`error: ${stored}: output exists\n`);
        expect(r.stderr).not.toContain("notes.txt");
        expect(r.stderr).toMatch(/restored 3 files, 1 failed, 0 skipped\n$/);
        expect(await readFile(join(outDir, "notes.txt"), "utf8")).toBe(OLD);
        const all = await readdir(outDir, { recursive: true });
        expect(all.filter((n) => n.endsWith(".tmp"))).toEqual([]);
      });

      it("restore without --overwrite now refuses a target created between the check and the write", async () => {
        await addOriginals();
        const stored = await addFile("notes.txt", NEW);
        const target = join(outDir, "notes.txt");
        // Another writer creates the output after restore checked the path, while it decrypts.
        fsHooks.link = async (existing, to, real) => {
          // Compared by name: `to` is under the output directory's real path (/private/var on macOS).
          if (basename(to) === "notes.txt") await writeFile(to, OLD);
          await real(existing, to);
        };
        const r = await restore(encDir, outDir);
        expect(r.code).toBe(4);
        expect(r.stderr).toContain(`error: ${stored}: output exists\n`);
        expect(r.stderr).toMatch(/restored 3 files, 1 failed, 0 skipped\n$/);
        expect(await readFile(target, "utf8")).toBe(OLD);
        await expectOriginalsRestoredBeside(["notes.txt"]);
        const all = await readdir(outDir, { recursive: true });
        expect(all.filter((n) => n.endsWith(".tmp"))).toEqual([]);
      });

      it("is replaced with --overwrite (exit 0)", async () => {
        await addOriginals();
        await addFile("notes.txt", NEW);
        await mkdir(outDir);
        await writeFile(join(outDir, "notes.txt"), OLD);

        const r = await restore("--overwrite", encDir, outDir);
        expect(r.stderr).toBe(`restored 4 files, 0 failed, 0 skipped\n${NOTE}`);
        expect(r.code).toBe(0);
        expect(new Uint8Array(await readFile(join(outDir, "notes.txt")))).toEqual(NEW);
      });

      it("refuses a symlink at the output path and leaves it and its target alone", async () => {
        await addOriginals();
        const stored = await addFile("notes.txt", NEW);
        const target = join(dir, "link-target.txt");
        await writeFile(target, OLD);
        await mkdir(outDir);
        await symlink(target, join(outDir, "notes.txt"));

        const r = await restore(encDir, outDir);
        expect(r.code).toBe(4);
        expect(r.stderr).toContain(`error: ${stored}: output exists\n`);
        expect(await readlink(join(outDir, "notes.txt"))).toBe(target);
        expect(await readFile(target, "utf8")).toBe(OLD);
      });

      it("refuses a directory at the output path without --overwrite", async () => {
        await addOriginals();
        const stored = await encryptPath(subkeys, "top.txt");
        await mkdir(join(outDir, "top.txt"), { recursive: true });
        const r = await restore(encDir, outDir);
        expect(r.code).toBe(4);
        expect(r.stderr).toContain(`error: ${stored}: output exists\n`);
      });
    });

    it("rejects --overwrite on other commands (exit 2)", async () => {
      const c = capture();
      expect(await run(["fingerprint", "--overwrite", "--key", KEY], c.io)).toBe(2);
      expect(c.stderr()).toBe("error: --overwrite is only valid with restore\n");
    });

    it("refuses an output directory inside the encrypted directory (exit 2)", async () => {
      await addOriginals();
      const r = await restore(encDir, join(encDir, "nested", "out"));
      expect(r.code).toBe(2);
      expect(r.stderr).toMatch(/^error: /);
      expect(await listFiles(encDir)).toHaveLength(3);
      expect(await readdir(encDir)).not.toContain("nested");
    });

    it("refuses an encrypted directory inside the output directory (exit 2)", async () => {
      await addOriginals();
      expect((await restore(encDir, dir)).code).toBe(2);
    });

    it("refuses an output directory equal to the encrypted directory (exit 2)", async () => {
      await addOriginals();
      expect((await restore(encDir, encDir)).code).toBe(2);
      expect((await restore(encDir, join(encDir, "."))).code).toBe(2);
    });

    it("does not confuse a sibling directory sharing a name prefix with nesting", async () => {
      await addOriginals();
      const r = await restore(encDir, `${encDir}-restored`);
      expect(r.code).toBe(0);
      outDir = `${encDir}-restored`;
      await expectOriginalsRestored();
    });

    it("rejects --plain-names on other commands (exit 2)", async () => {
      const c = capture();
      expect(await run(["fingerprint", "--plain-names", "--key", KEY], c.io)).toBe(2);
    });

    describe("a leftover temporary upload (.ecs-tmp-<8 hex>-<16 hex>)", () => {
      it("the CLI's pattern is the Worker's TEMP_NAME", async () => {
        const worker = await readFile(new URL("../../../src/engine/streams.ts", import.meta.url), "utf8");
        expect(/^const TEMP_NAME = \/(.+)\/;$/m.exec(worker)?.[1]).toBe(TEMP_UPLOAD_NAME.source);
        expect(TEMP_UPLOAD_NAME.source).toBe("^\\.ecs-tmp-[0-9a-f]{8}-[0-9a-f]{16}$");
        expect(TEMP_UPLOAD_NAME.flags).toBe("");
      });

      it("isTempUploadName: the exact name only", () => {
        for (const yes of [LEFT, LEFT2]) expect(isTempUploadName(yes), yes).toBe(true);
        for (const no of [
          ".ecs-tmp-notes.txt",
          ".ecs-tmp-",
          ".ecs-tmp-0123abcd-0123456789abcde",
          ".ecs-tmp-0123abcd-0123456789abcdef0",
          ".ecs-tmp-0123abcd-0123456789ABCDEF",
          ".ecs-tmp-0123abcd-0123456789abcdef.bak",
          "x.ecs-tmp-0123abcd-0123456789abcdef",
          `dir/${LEFT}`,
          `${LEFT}\n`,
        ]) expect(isTempUploadName(no), no).toBe(false);
      });

      it("is reported on its own line, not decrypted and not a failure (exit 0)", async () => {
        await addOriginals();
        const docsDir = (await encryptPath(subkeys, "docs")) as string;
        const whole = await encryptBytes(subkeys, new Uint8Array(randomBytes(500)));
        await writeFile(join(encDir, docsDir, LEFT), whole); // a complete ECS1 file
        await writeFile(join(encDir, LEFT2), whole.subarray(0, 50)); // a partial one
        const r = await restore(encDir, outDir);
        expect(r.stderr).toContain(leftoverLine(`${docsDir}/${LEFT}`));
        expect(r.stderr).toContain(leftoverLine(LEFT2));
        expect(r.stderr).not.toContain("error: ");
        expect(r.stderr).not.toContain("skipped: ");
        expect(
          r.stderr.endsWith(`${leftoverWarning(2)}restored 3 files, 0 failed, 0 skipped, 2 leftover\n${NOTE}`),
        ).toBe(true);
        expect(r.code).toBe(0);
        await expectOriginalsRestored(); // nothing else was written
      });

      it("with --plain-names it is a leftover too, and nothing is written under its name", async () => {
        await addOriginals(true);
        await writeFile(join(encDir, "docs", LEFT), await encryptBytes(subkeys, new Uint8Array(randomBytes(500))));
        const r = await restore("--plain-names", encDir, outDir);
        expect(r.stderr).toBe(
          `${leftoverLine(`docs/${LEFT}`)}${leftoverWarning(1)}restored 3 files, 0 failed, 0 skipped, 1 leftover\n${NOTE}`,
        );
        expect(r.code).toBe(0);
        await expectOriginalsRestored();
      });

      it("is a leftover by name alone: empty, or holding anything", async () => {
        await addOriginals();
        const docsDir = (await encryptPath(subkeys, "docs")) as string;
        await writeFile(join(encDir, LEFT), new Uint8Array(0));
        await writeFile(join(encDir, docsDir, LEFT2), new Uint8Array(randomBytes(300)));
        const r = await restore(encDir, outDir);
        expect(r.stderr).toContain(leftoverLine(LEFT));
        expect(r.stderr).toContain(leftoverLine(`${docsDir}/${LEFT2}`));
        expect(r.stderr).not.toContain("skipped: ");
        expect(r.stderr.endsWith(`restored 3 files, 0 failed, 0 skipped, 2 leftover\n${NOTE}`)).toBe(true);
        expect(r.code).toBe(0);
      });

      it.each([
        ".ecs-tmp-notes.txt",
        ".ecs-tmp-0123abcd-0123456789abcde",
        ".ecs-tmp-0123abcd-0123456789abcdef0",
        ".ecs-tmp-0123abcd-0123456789ABCDEF",
        ".ecs-tmp-0123abcd-0123456789abcdef.bak",
        "x.ecs-tmp-0123abcd-0123456789abcdef",
      ])("only the exact name: %s is restored like any file (--plain-names)", async (name) => {
        await addOriginals(true);
        const data = new Uint8Array(randomBytes(700));
        await addFile(`docs/${name}`, data, true);
        const r = await restore("--plain-names", encDir, outDir);
        expect(r.stderr).toBe(`restored 4 files, 0 failed, 0 skipped\n${NOTE}`);
        expect(r.code).toBe(0);
        expect(new Uint8Array(await readFile(join(outDir, "docs", name)))).toEqual(data);
      });

      it("only the exact name: with encrypted names a near miss holding ECS1 still fails on its name", async () => {
        await addOriginals();
        await writeFile(join(encDir, ".ecs-tmp-notes.txt"), await encryptBytes(subkeys, new Uint8Array(10)));
        const r = await restore(encDir, outDir);
        expect(r.stderr).toContain("error: .ecs-tmp-notes.txt: stored name is not a valid encrypted name\n");
        expect(r.stderr.endsWith("restored 3 files, 1 failed, 0 skipped\n")).toBe(true);
        expect(r.code).toBe(4);
      });

      it("a folder of that name is walked like any folder (--plain-names)", async () => {
        await addOriginals(true);
        const data = new Uint8Array(randomBytes(200));
        await addFile(`${LEFT}/a.txt`, data, true);
        const r = await restore("--plain-names", encDir, outDir);
        expect(r.stderr).toBe(`restored 4 files, 0 failed, 0 skipped\n${NOTE}`);
        expect(r.code).toBe(0);
        expect(new Uint8Array(await readFile(join(outDir, LEFT, "a.txt")))).toEqual(data);
      });

      it("a symlink of that name is still an error", async () => {
        await addOriginals();
        await symlink(join(dir, "nowhere"), join(encDir, LEFT));
        const r = await restore(encDir, outDir);
        expect(r.stderr).toContain(`error: ${LEFT}: skipped symlink\n`);
        expect(r.stderr.endsWith("restored 3 files, 1 failed, 0 skipped\n")).toBe(true);
        expect(r.code).toBe(4);
      });

      describe("when a folder holds only leftovers", () => {
        it("nothing is restored (exit 4), in both name modes", async () => {
          await writeFile(join(encDir, LEFT), await encryptBytes(subkeys, new Uint8Array(randomBytes(500))));
          for (const plain of [[], ["--plain-names"]]) {
            const r = await restore(...plain, encDir, outDir);
            expect(r.stderr).toBe(
              `${leftoverLine(LEFT)}${leftoverWarning(1)}restored 0 files, 0 failed, 0 skipped, 1 leftover\n` +
                "error: nothing restored\n",
            );
            expect(r.code).toBe(4);
            expect(await listFiles(outDir)).toEqual([]);
          }
        });

        it("nor with junk beside them: both warnings, then the summary (exit 4)", async () => {
          await writeFile(join(encDir, ".DS_Store"), new Uint8Array(randomBytes(100)));
          await writeFile(join(encDir, LEFT), new Uint8Array(randomBytes(100)));
          const r = await restore(encDir, outDir);
          expect(r.stderr).toBe(
            "skipped: .DS_Store: not an encrypted backup file\n" +
              leftoverLine(LEFT) +
              "warning: 1 file(s) skipped as not part of the backup\n" +
              leftoverWarning(1) +
              "restored 0 files, 0 failed, 1 skipped, 1 leftover\n" +
              "error: nothing restored\n",
          );
          expect(r.code).toBe(4);
        });
      });

      it("beside a failed file: exit 4 as before, the leftover counted, no note", async () => {
        await addOriginals();
        await writeFile(join(encDir, LEFT), new Uint8Array(randomBytes(100)));
        const stored = await addFile("bad.bin", new Uint8Array(10));
        await writeFile(join(encDir, stored), new Uint8Array(10));
        const r = await restore(encDir, outDir);
        expect(r.stderr.endsWith(`${leftoverWarning(1)}restored 3 files, 1 failed, 0 skipped, 1 leftover\n`)).toBe(true);
        expect(r.stderr).not.toContain("note: ");
        expect(r.code).toBe(4);
      });

      it("with the wrong key: exit 3 as before, no note, no nothing-restored line", async () => {
        await addOriginals();
        await writeFile(join(encDir, LEFT), new Uint8Array(randomBytes(100)));
        const c = capture();
        const code = await run(["restore", "--key", OTHER_KEY, encDir, outDir], c.io);
        expect(code).toBe(3);
        expect(c.stderr().endsWith(`${leftoverWarning(1)}restored 0 files, 3 failed, 0 skipped, 1 leftover\n`)).toBe(true);
        expect(c.stderr()).not.toContain("note: ");
        expect(await listFiles(outDir)).toEqual([]);
      });

      it("escapes control and bidi characters of the stored path in the leftover line", async () => {
        await addOriginals(true);
        await mkdir(join(encDir, "evil\u202egnp"));
        await writeFile(join(encDir, "evil\u202egnp", LEFT), new Uint8Array(10));
        const r = await restore("--plain-names", encDir, outDir);
        expect(r.stderr).toContain(`leftover: evil\\u{202E}gnp/${LEFT}: `);
        expect(r.stderr).not.toMatch(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/);
        expect(r.code).toBe(0);
      });
    });

    describe("long encrypted names stored as piece folders (FORMAT.md 6.6)", () => {
      const NOT_VALID = "stored name is not a valid encrypted name";
      const bytes = () => new Uint8Array(randomBytes(500 + Math.floor(Math.random() * 3000)));

      it("restores a long file name, a long folder name with two files and a four-segment name", async () => {
        const files: Record<string, Uint8Array> = {
          [`docs/${LONG_FILE}`]: bytes(),
          [`${LONG_FOLDER}/a.txt`]: bytes(),
          [`${LONG_FOLDER}/b.txt`]: bytes(),
          [FOUR_SEGMENTS]: bytes(),
          "short.txt": bytes(),
        };
        const stored: Record<string, string> = {};
        for (const [rel, plain] of Object.entries(files)) {
          stored[rel] = await addFile(rel, plain, false, 255);
        }
        // The stored tree holds the split forms: docs + 2, 3 + a.txt, and 4 segments.
        expect(stored[`docs/${LONG_FILE}`]!.split("/")).toHaveLength(3);
        expect(stored[`${LONG_FOLDER}/a.txt`]!.split("/")).toHaveLength(4);
        expect(stored[FOUR_SEGMENTS]!.split("/")).toHaveLength(4);
        expect(stored["short.txt"]!.split("/")).toHaveLength(1);

        const r = await restore(encDir, outDir);
        expect(r.stderr).toBe(`restored 5 files, 0 failed, 0 skipped\n${NOTE}`);
        expect(r.code).toBe(0);
        expect(await listFiles(outDir)).toEqual(Object.keys(files).sort());
        for (const [rel, plain] of Object.entries(files)) {
          expect(new Uint8Array(await readFile(join(outDir, ...rel.split("/"))))).toEqual(plain);
        }
      });

      it("an empty piece folder is nothing; a temp upload inside a piece folder is a leftover", async () => {
        const plain = bytes();
        const stored = await addFile(`docs/${LONG_FILE}`, plain, false, 255);
        const [docs, piece] = stored.split("/") as [string, string, string];
        await writeFile(join(encDir, docs, piece, LEFT), new Uint8Array(30));
        // Empty piece folders, as an interrupted upload or a deletion leaves them: one alone, and
        // one holding only another.
        const other = (await encryptPath(subkeys, FOUR_SEGMENTS, { splitOver: 255 })).split("/");
        await mkdir(join(encDir, other[0]!));
        await mkdir(join(encDir, docs, other[0]!, other[1]!), { recursive: true });

        const r = await restore(encDir, outDir);
        expect(r.stderr).toBe(
          leftoverLine(`${docs}/${piece}/${LEFT}`) +
            leftoverWarning(1) +
            `restored 1 files, 0 failed, 0 skipped, 1 leftover\n${NOTE}`,
        );
        expect(r.code).toBe(0);
        expect(await listFiles(outDir)).toEqual([`docs/${LONG_FILE}`]);
        expect(new Uint8Array(await readFile(join(outDir, "docs", LONG_FILE)))).toEqual(plain);
      });

      it("a tree of empty piece folders only restores nothing, as an empty folder", async () => {
        const segments = (await encryptPath(subkeys, FOUR_SEGMENTS, { splitOver: 255 })).split("/");
        await mkdir(join(encDir, ...segments.slice(0, 3)), { recursive: true });
        const r = await restore(encDir, outDir);
        expect(r.stderr).toBe("restored 0 files, 0 failed, 0 skipped\nerror: nothing restored\n");
        expect(r.code).toBe(4);
      });

      it("a piece folder without a last piece: an encrypted file in it fails, a junk file is skipped", async () => {
        const [piece] = (await encryptPath(subkeys, LONG_FILE, { splitOver: 255 })).split("/") as [string];
        const stray = `0${"b".repeat(142)}`;
        const inner = await encryptPath(subkeys, "a.txt");
        await mkdir(join(encDir, piece));
        await writeFile(join(encDir, piece, inner), await encryptBytes(subkeys, new Uint8Array(10)));
        await mkdir(join(encDir, stray));
        await writeFile(join(encDir, stray, inner), new TextEncoder().encode("not a backup\n"));

        const r = await restore(encDir, outDir);
        expect(r.stderr).toContain(`error: ${piece}/${inner}: ${NOT_VALID}\n`);
        expect(r.stderr).toContain(`skipped: ${stray}/${inner}: not an encrypted backup file\n`);
        expect(r.stderr).toContain("restored 0 files, 1 failed, 1 skipped\n");
        expect(r.code).toBe(4);
        expect(await listFiles(outDir)).toEqual([]);
      });

      it("folders named 0… and 1… that are not a long name are ordinary names", async () => {
        await addOriginals();
        await mkdir(join(encDir, "0abc"));
        await writeFile(join(encDir, "0abc", "1def"), new TextEncoder().encode("some notes\n"));
        await mkdir(join(encDir, "0xyz"));
        await writeFile(join(encDir, "0xyz", "1def"), await encryptBytes(subkeys, new Uint8Array(10)));

        const r = await restore(encDir, outDir);
        // "0…" sorts before every encrypted name (base32: a-z, 2-7), so these lines come first.
        expect(r.stderr).toBe(
          "skipped: 0abc/1def: not an encrypted backup file\n" +
            `error: 0xyz/1def: ${NOT_VALID}\n` +
            "warning: 1 file(s) skipped as not part of the backup\n" +
            "restored 3 files, 1 failed, 1 skipped\n",
        );
        expect(r.code).toBe(4);
        await expectOriginalsRestored();
      });

      it("a tampered piece, or two pieces swapped: the file fails with its stored path and the name error, never skipped (exit 4)", async () => {
        const good = bytes();
        await addFile("short.txt", good, false, 255);
        /** Writes an encrypted file at the stored segments given, and returns its stored path. */
        const write = async (segments: string[]): Promise<string> => {
          const target = join(encDir, ...segments);
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, await encryptBytes(subkeys, bytes()));
          return segments.join("/");
        };
        const four = (await encryptPath(subkeys, FOUR_SEGMENTS, { splitOver: 255 })).split("/");
        expect(four).toHaveLength(4);
        // One character inside the second piece changed: the piece keeps its shape.
        const piece = four[1]!;
        const changed = `${piece.slice(0, 70)}${piece[70] === "a" ? "b" : "a"}${piece.slice(71)}`;
        expect(changed).toHaveLength(143);
        const tampered = await write([four[0]!, changed, four[2]!, four[3]!]);
        // The first two pieces of another 255-byte name swapped.
        const other = (await encryptPath(subkeys, `${"m".repeat(251)}.bin`, { splitOver: 255 })).split("/");
        expect(other).toHaveLength(4);
        const swapped = await write([other[1]!, other[0]!, other[2]!, other[3]!]);

        const r = await restore(encDir, outDir);
        expect(r.stderr).toContain(`error: ${tampered}: encrypted name failed authentication\n`);
        expect(r.stderr).toContain(`error: ${swapped}: encrypted name failed authentication\n`);
        expect(r.stderr).not.toContain("skipped:");
        expect(r.stderr).toMatch(/restored 1 files, 2 failed, 0 skipped\n$/);
        expect(r.code).toBe(4);
        expect(await listFiles(outDir)).toEqual(["short.txt"]);
        expect(new Uint8Array(await readFile(join(outDir, "short.txt")))).toEqual(good);
      });

      it("the whole and the split form of one name: one is restored, the other is a duplicate output path", async () => {
        // 100 bytes: a stored name of 205 characters, whole on most storages, split under 143.
        const name = `${"w".repeat(96)}.txt`;
        const first = bytes();
        const split = await addFile(`docs/${name}`, first, false, 143);
        const whole = await addFile(`docs/${name}`, bytes());
        expect(split.split("/")).toHaveLength(3);
        expect(whole.split("/")).toHaveLength(2);

        const r = await restore(encDir, outDir);
        // The piece folder ("0…") sorts before the whole stored name, so the split form comes first.
        expect(r.stderr).toBe(`error: ${whole}: duplicate output path\nrestored 1 files, 1 failed, 0 skipped\n`);
        expect(r.code).toBe(4);
        expect(await listFiles(outDir)).toEqual([`docs/${name}`]);
        expect(new Uint8Array(await readFile(join(outDir, "docs", name)))).toEqual(first);
      });

      it("with --plain-names, folders shaped like a long name's pieces are restored as they are", async () => {
        const piece = `0${"a".repeat(142)}`;
        const last = "1abca";
        // By its shape alone the pair is one long name: grouping it would change the path.
        expect(storedPathNames(`${piece}/${last}/file.txt`)).toEqual([`${piece}/${last}`, "file.txt"]);
        const plain = bytes();
        await addFile(`${piece}/${last}/file.txt`, plain, true);

        const r = await restore("--plain-names", encDir, outDir);
        expect(r.stderr).toBe(`restored 1 files, 0 failed, 0 skipped\n${NOTE}`);
        expect(r.code).toBe(0);
        expect(await listFiles(outDir)).toEqual([`${piece}/${last}/file.txt`]);
        expect(new Uint8Array(await readFile(join(outDir, piece, last, "file.txt")))).toEqual(plain);
      });
    });
  });
});
