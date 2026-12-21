import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deriveSubkeys,
  encryptFile,
  encryptPath,
  fromBase64,
  prepareFile,
  toBase64,
  type Subkeys,
} from "@storagerelay/crypto";
import { parseStamp, parseTime, versionedName } from "../src/commands/versions.js";
import { run, type CliIo } from "../src/main.js";

/** link() as the CLI sees it: the real one unless a test installs a replacement. */
const fsHooks = vi.hoisted(() => ({
  link: undefined as
    | undefined
    | ((existing: string, target: string, real: (a: string, b: string) => Promise<void>) => Promise<void>),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    link: (existing: string, target: string) =>
      fsHooks.link === undefined
        ? real.link(existing, target)
        : fsHooks.link(existing, target, (a, b) => real.link(a, b)),
  };
});

const KEY = toBase64(new Uint8Array(32).fill(7));
const OTHER_KEY = toBase64(new Uint8Array(32).fill(8));

const vectors = JSON.parse(
  readFileSync(new URL("../../../test/vectors/versioned-name.json", import.meta.url), "utf8"),
) as { name: string; stamp: string; out: string }[];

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

/** The fixture's stamps: report.docx was replaced on Nov 1 and 5, top.txt on Nov 3 and 7. */
const R1 = "20261101T080000000Z";
const R2 = "20261105T080000000Z";
const T1 = "20261103T080000000Z";
const T2 = "20261107T080000000Z";

describe("versionedName", () => {
  it("versionedName matches every row of test/vectors/versioned-name.json", () => {
    expect(vectors.length).toBeGreaterThanOrEqual(8);
    for (const v of vectors) expect(versionedName(v.name, v.stamp)).toBe(v.out);
    // The table covers the cases the plan names, and every output fits a file name.
    for (const v of vectors) expect(new TextEncoder().encode(v.out).length).toBeLessThanOrEqual(255);
    const names = vectors.map((v) => v.name);
    expect(names).toEqual(expect.arrayContaining(["report.docx", ".env", "notes.", "..."]));
    expect(names.some((n) => new TextEncoder().encode(n).length === 255)).toBe(true);
  });

  it("parseStamp accepts only stamps of real UTC times; parseTime takes ISO UTC or a stamp", () => {
    expect(parseStamp("20261111T093000123Z")).toBe(Date.UTC(2026, 10, 11, 9, 30, 0, 123));
    for (const bad of ["20260230T000000000Z", "20261111T240000000Z", "20261111T093000123", "x"]) {
      expect(parseStamp(bad)).toBeNull();
    }
    expect(parseTime("2026-11-11T09:30:00Z")).toBe(Date.UTC(2026, 10, 11, 9, 30));
    expect(parseTime("2026-11-11T09:30Z")).toBe(Date.UTC(2026, 10, 11, 9, 30));
    expect(parseTime("2026-11-11T09:30:00.5Z")).toBe(Date.UTC(2026, 10, 11, 9, 30, 0, 500));
    expect(parseTime("2026-11-11")).toBe(Date.UTC(2026, 10, 11));
    expect(parseTime("20261111T093000123Z")).toBe(Date.UTC(2026, 10, 11, 9, 30, 0, 123));
    for (const bad of ["2026-11-11T09:30:00+01:00", "2026-11-11T09:30:00", "2026-02-30", "yesterday"]) {
      expect(parseTime(bad)).toBeNull();
    }
  });
});

describe("versions", () => {
  let dir: string;
  let subkeys: Subkeys;
  let encDir: string;
  let outDir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "storagerelay-versions-"));
    subkeys = await deriveSubkeys(fromBase64(KEY));
    encDir = join(dir, "backup");
    outDir = join(dir, "restored");
    await mkdir(encDir);
  });

  afterEach(async () => {
    fsHooks.link = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  interface Added {
    storedRel: string;
    plain: Uint8Array;
    size: number;
  }

  /** Writes a version of `relPath` as the app does: `<folder>/<stored relPath>/<stamp>`. */
  async function addVersion(
    relPath: string,
    stamp: string,
    opts: {
      plainNames?: boolean;
      folder?: string;
      keys?: Subkeys;
      bytes?: Uint8Array;
      /** A storage's name limit: a longer stored name is written as piece folders (FORMAT.md 6.6). */
      splitOver?: number;
    } = {},
  ): Promise<Added> {
    const keys = opts.keys ?? subkeys;
    const stored =
      opts.plainNames === true
        ? relPath
        : await encryptPath(keys, relPath, { splitOver: opts.splitOver });
    const storedRel = `${opts.folder ?? ".ecs-versions"}/${stored}/${stamp}`;
    const target = join(encDir, ...storedRel.split("/"));
    await mkdir(dirname(target), { recursive: true });
    const plain = opts.bytes ?? new Uint8Array(randomBytes(300 + Math.floor(Math.random() * 500)));
    const ct = await encryptBytes(keys, plain);
    await writeFile(target, ct);
    return { storedRel, plain, size: ct.length };
  }

  /** Two files with two versions each, plus a live copy of one (never listed). */
  async function addFixture(plainNames = false) {
    const live = plainNames ? "docs/report.docx" : await encryptPath(subkeys, "docs/report.docx");
    await mkdir(join(encDir, dirname(live)), { recursive: true });
    await writeFile(join(encDir, live), await encryptBytes(subkeys, new Uint8Array(10)));
    return {
      r1: await addVersion("docs/report.docx", R1, { plainNames }),
      r2: await addVersion("docs/report.docx", R2, { plainNames }),
      t1: await addVersion("top.txt", T1, { plainNames }),
      t2: await addVersion("top.txt", T2, { plainNames }),
    };
  }

  async function cli(...args: string[]) {
    const c = capture();
    const code = await run(["versions", ...args, "--key", KEY], c.io);
    return { code, stdout: c.stdout(), stderr: c.stderr() };
  }

  const read = async (rel: string) => new Uint8Array(await readFile(join(outDir, ...rel.split("/"))));

  describe("list", () => {
    it.each([false, true])(
      "versions list prints every version with its time, size and decrypted path, sorted (plain names: %s)",
      async (plainNames) => {
        const f = await addFixture(plainNames);
        const r = await cli("list", ...(plainNames ? ["--plain-names"] : []), encDir);
        expect(r.stdout).toBe(
          `2026-11-01T08:00:00.000Z\t${f.r1.size}\tdocs/report.docx\n` +
            `2026-11-05T08:00:00.000Z\t${f.r2.size}\tdocs/report.docx\n` +
            `2026-11-03T08:00:00.000Z\t${f.t1.size}\ttop.txt\n` +
            `2026-11-07T08:00:00.000Z\t${f.t2.size}\ttop.txt\n`,
        );
        expect(r.stderr).toBe("listed 4 versions, 0 failed, 0 skipped\n");
        expect(r.code).toBe(0);
      },
    );

    it("versions list with the wrong key hints that every name failed authentication", async () => {
      await addFixture();
      const c = capture();
      expect(await run(["versions", "list", "--key", OTHER_KEY, encDir], c.io)).toBe(4);
      expect(c.stdout()).toBe("");
      expect(c.stderr()).toMatch(/: encrypted name failed authentication\n/);
      expect(
        c.stderr().endsWith(
          "listed 0 versions, 4 failed, 0 skipped\n" +
            "hint: no stored name could be decrypted: this usually means the wrong key\n",
        ),
      ).toBe(true);
      // With the right key and one bad name among good ones, there is no hint.
      await addVersion("x.txt", R1, { keys: await deriveSubkeys(fromBase64(OTHER_KEY)) });
      const r = await cli("list", encDir);
      expect(r.stderr).toMatch(/listed 4 versions, 1 failed, 0 skipped\n$/);
      expect(r.stderr).not.toContain("hint:");
      expect(r.code).toBe(4);
    });

    it("versions list finds the folder under .ECS-Versions and '.ecs-versions.' too, and nowhere deeper", async () => {
      const a = await addVersion("a.txt", R1, { plainNames: true, folder: ".ECS-Versions" });
      const b = await addVersion("b.txt", R2, { plainNames: true, folder: ".ecs-versions." });
      await addVersion("c.txt", T1, { plainNames: true, folder: "docs/.ecs-versions" });
      const r = await cli("list", "--plain-names", encDir);
      expect(r.stdout).toBe(
        `2026-11-01T08:00:00.000Z\t${a.size}\ta.txt\n` + `2026-11-05T08:00:00.000Z\t${b.size}\tb.txt\n`,
      );
      expect(r.stderr).toBe("listed 2 versions, 0 failed, 0 skipped\n");
      expect(r.code).toBe(0);
    });

    it("needs the key with plain names too, and says when there is nothing to list", async () => {
      await addFixture(true);
      const c = capture();
      expect(await run(["versions", "list", "--plain-names", encDir], c.io)).toBe(3);
      const empty = join(dir, "empty");
      await mkdir(empty);
      const r = await cli("list", empty);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("listed 0 versions, 0 failed, 0 skipped\nerror: no previous versions found\n");
      expect(r.code).toBe(4);
    });
  });

  describe("restore", () => {
    it.each([false, true])(
      "versions restore writes report.<stamp>.docx for every version and verifies each file (plain names: %s)",
      async (plainNames) => {
        const f = await addFixture(plainNames);
        const r = await cli("restore", ...(plainNames ? ["--plain-names"] : []), encDir, outDir);
        expect(r.stderr).toBe("restored 4 versions, 0 failed, 0 skipped\n");
        expect(r.code).toBe(0);
        expect(await listFiles(outDir)).toEqual([
          `docs/report.${R1}.docx`,
          `docs/report.${R2}.docx`,
          `top.${T1}.txt`,
          `top.${T2}.txt`,
        ]);
        expect(await read(`docs/report.${R1}.docx`)).toEqual(f.r1.plain);
        expect(await read(`docs/report.${R2}.docx`)).toEqual(f.r2.plain);
        expect(await read(`top.${T1}.txt`)).toEqual(f.t1.plain);
        expect(await read(`top.${T2}.txt`)).toEqual(f.t2.plain);
        expect((await stat(join(outDir, `top.${T1}.txt`))).mode & 0o777).toBe(0o600);
        expect((await stat(join(outDir, "docs"))).mode & 0o777).toBe(0o700);
      },
    );

    it("--at picks, per file, the earliest version later than the time, under the original name", async () => {
      const f = await addFixture();
      // Nov 2: report.docx's next replacement is Nov 5 (not Nov 1), top.txt's is Nov 3.
      const r = await cli("restore", "--at", "2026-11-02T00:00:00Z", encDir, outDir);
      expect(r.stderr).toBe("restored 2 versions, 0 failed, 0 skipped\n");
      expect(r.code).toBe(0);
      expect(await listFiles(outDir)).toEqual(["docs/report.docx", "top.txt"]);
      expect(await read("docs/report.docx")).toEqual(f.r2.plain);
      expect(await read("top.txt")).toEqual(f.t1.plain);

      // A stamp is accepted too: just before Nov 1 picks the first version of report.docx.
      const out2 = join(dir, "restored-2");
      const c = capture();
      const code = await run(
        ["versions", "restore", "--key", KEY, "--at", "20261101T075959999Z", encDir, out2],
        c.io,
      );
      expect(code).toBe(0);
      expect(new Uint8Array(await readFile(join(out2, "docs", "report.docx")))).toEqual(f.r1.plain);
    });

    it("--at later than every version of a file writes nothing for it and says so", async () => {
      const f = await addFixture();
      const r = await cli("restore", "--at", "2026-11-06T00:00:00Z", encDir, outDir);
      expect(r.stderr).toBe(
        "not written: 1 file(s) with no version later than 2026-11-06T00:00:00.000Z " +
          "(the live copy was already current then)\n" +
          "restored 1 versions, 0 failed, 0 skipped\n",
      );
      expect(r.code).toBe(0);
      expect(await listFiles(outDir)).toEqual(["top.txt"]);
      expect(await read("top.txt")).toEqual(f.t2.plain);

      // Later than everything: nothing to write is "nothing restored" (exit 4).
      const late = await cli("restore", "--at", "2026-12-01", encDir, join(dir, "late"));
      expect(late.stderr).toMatch(/not written: 2 file\(s\).*\nrestored 0 versions.*\nerror: nothing restored\n$/);
      expect(late.code).toBe(4);
    });

    it("--path limits the restore to one file, and to one folder", async () => {
      const f = await addFixture();
      const d = await addVersion("docs/sub/deep.txt", T1);
      const one = await cli("restore", "--path", "top.txt", encDir, outDir);
      expect(one.code).toBe(0);
      expect(await listFiles(outDir)).toEqual([`top.${T1}.txt`, `top.${T2}.txt`]);

      outDir = join(dir, "restored-folder");
      const folder = await cli("restore", "--path", "/docs/", encDir, outDir);
      expect(folder.stderr).toBe("restored 3 versions, 0 failed, 0 skipped\n");
      expect(await listFiles(outDir)).toEqual([
        `docs/report.${R1}.docx`,
        `docs/report.${R2}.docx`,
        `docs/sub/deep.${T1}.txt`,
      ]);
      expect(await read(`docs/sub/deep.${T1}.txt`)).toEqual(d.plain);
      expect(await read(`docs/report.${R2}.docx`)).toEqual(f.r2.plain);

      // A prefix of a name is not a folder; nothing matching is nothing restored.
      const none = await cli("restore", "--path", "doc", encDir, join(dir, "none"));
      expect(none.stderr).toBe("restored 0 versions, 0 failed, 0 skipped\nerror: nothing restored\n");
      expect(none.code).toBe(4);
    });

    it("an existing output file is never replaced: the version fails 'output exists', exit 4, and the file is byte-identical", async () => {
      const f = await addFixture();
      const OLD = new Uint8Array(randomBytes(64));
      await mkdir(join(outDir, "docs"), { recursive: true });
      await writeFile(join(outDir, "docs", `report.${R1}.docx`), OLD);
      const r = await cli("restore", encDir, outDir);
      expect(r.stderr).toBe(`error: ${f.r1.storedRel}: output exists\nrestored 3 versions, 1 failed, 0 skipped\n`);
      expect(r.code).toBe(4);
      expect(await read(`docs/report.${R1}.docx`)).toEqual(OLD);
      expect((await readdir(join(outDir, "docs"))).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    });

    it("two versions that map to one output name: the second fails, the first stays", async () => {
      // The same file and stamp under two spellings of the versions folder. '.ecs-versions.'
      // sorts before '.ecs-versions/' ('.' < '/'), so it is restored first.
      const first = await addVersion("a.txt", R1, { folder: ".ecs-versions." });
      const second = await addVersion("a.txt", R1);
      const r = await cli("restore", encDir, outDir);
      expect(r.stderr).toBe(
        `error: ${second.storedRel}: duplicate output path\nrestored 1 versions, 1 failed, 0 skipped\n`,
      );
      expect(r.code).toBe(4);
      expect(await listFiles(outDir)).toEqual([`a.${R1}.txt`]);
      expect(await read(`a.${R1}.txt`)).toEqual(first.plain);
    });

    // macOS and Linux only: on Windows restore does not guard against this (docs/recovery.md).
    it.skipIf(process.platform === "win32")(
      "a folder swapped for a symlink right before the version is linked into place: it lands in the checked folder",
      async () => {
        const elsewhere = join(dir, "elsewhere");
        await mkdir(elsewhere);
        const v = await addVersion("docs/a.txt", R1, { plainNames: true });
        let swapped = false;
        fsHooks.link = async (existing, to, real) => {
          if (!swapped && /^\.ecs-[0-9a-f]{16}\.tmp$/.test(basename(existing))) {
            swapped = true;
            await rename(join(outDir, "docs"), join(outDir, "docs-moved"));
            await symlink(elsewhere, join(outDir, "docs"));
          }
          await real(existing, to);
        };
        const cwd = process.cwd();
        const r = await cli("restore", "--plain-names", encDir, outDir);
        expect(swapped).toBe(true);
        expect(process.cwd()).toBe(cwd);
        expect(r.stderr).toBe("restored 1 versions, 0 failed, 0 skipped\n");
        expect(r.code).toBe(0);
        expect(await readdir(elsewhere)).toEqual([]);
        expect(await listFiles(outDir)).toEqual([`docs-moved/a.${R1}.txt`]);
        expect(await read(`docs-moved/a.${R1}.txt`)).toEqual(v.plain);
      },
    );

    it("--overwrite with versions restore is a usage error (exit 2)", async () => {
      await addFixture();
      const r = await cli("restore", "--overwrite", encDir, outDir);
      expect(r.code).toBe(2);
      expect(r.stderr).toBe(
        "error: --overwrite is not valid with versions restore: a version never replaces a file\n",
      );
      await expect(readdir(outDir)).rejects.toThrow();
    });

    it("a version under another key fails with a key error; nothing restored → exit 3", async () => {
      const other = await deriveSubkeys(fromBase64(OTHER_KEY));
      const v = await addVersion("a.txt", R1, { keys: other });
      const r = await cli("restore", encDir, outDir);
      expect(r.stderr).toMatch(new RegExp(`^error: ${v.storedRel}: file was encrypted with key `));
      expect(r.stderr).toMatch(/restored 0 versions, 1 failed, 0 skipped\n$/);
      expect(r.code).toBe(3);
      expect(await listFiles(outDir)).toEqual([]);
    });

    it("a truncated version fails and leaves no output and no temp file", async () => {
      const f = await addFixture();
      const path = join(encDir, ...f.t2.storedRel.split("/"));
      const ct = await readFile(path);
      await writeFile(path, ct.subarray(0, ct.length - 10));
      const r = await cli("restore", encDir, outDir);
      expect(r.stderr).toMatch(new RegExp(`^error: ${f.t2.storedRel}: `, "m"));
      expect(r.stderr).toMatch(/restored 3 versions, 1 failed, 0 skipped\n$/);
      expect(r.code).toBe(4);
      expect(await listFiles(outDir)).toEqual([
        `docs/report.${R1}.docx`,
        `docs/report.${R2}.docx`,
        `top.${T1}.txt`,
      ]);
      const all = await readdir(outDir, { recursive: true });
      expect(all.filter((n) => n.endsWith(".tmp"))).toEqual([]);
    });

    it("restores a version of a file with a 255-byte name, as a version and with --at", async () => {
      const name = `${"a".repeat(251)}.txt`;
      const v = await addVersion(`docs/${name}`, R1, { plainNames: true });
      const r = await cli("restore", "--plain-names", encDir, outDir);
      expect(r.stderr).toBe("restored 1 versions, 0 failed, 0 skipped\n");
      expect(r.code).toBe(0);
      const versioned = `${"a".repeat(231)}.${R1}.txt`;
      expect(new TextEncoder().encode(versioned).length).toBe(255);
      expect(await listFiles(outDir)).toEqual([`docs/${versioned}`]);
      expect(await read(`docs/${versioned}`)).toEqual(v.plain);

      outDir = join(dir, "at");
      const at = await cli("restore", "--plain-names", "--at", "2026-10-01", encDir, outDir);
      expect(at.code).toBe(0);
      expect(await read(`docs/${name}`)).toEqual(v.plain);
    });

    it("lists and restores the versions of a file whose long name is stored as piece folders", async () => {
      // 132 bytes: a stored name of 256 characters, a piece and a last piece on a 255 storage.
      const stem = "v".repeat(128);
      const name = `${stem}.pdf`;
      const v1 = await addVersion(`docs/${name}`, R1, { splitOver: 255 });
      const v2 = await addVersion(`docs/${name}`, R2, { splitOver: 255 });
      // .ecs-versions / docs / piece / last piece / stamp
      expect(v1.storedRel.split("/")).toHaveLength(5);

      const listed = await cli("list", encDir);
      expect(listed.stdout).toBe(
        `2026-11-01T08:00:00.000Z\t${v1.size}\tdocs/${name}\n` +
          `2026-11-05T08:00:00.000Z\t${v2.size}\tdocs/${name}\n`,
      );
      expect(listed.stderr).toBe("listed 2 versions, 0 failed, 0 skipped\n");
      expect(listed.code).toBe(0);

      const restored = await cli("restore", encDir, outDir);
      expect(restored.stderr).toBe("restored 2 versions, 0 failed, 0 skipped\n");
      expect(restored.code).toBe(0);
      expect(await listFiles(outDir)).toEqual([`docs/${stem}.${R1}.pdf`, `docs/${stem}.${R2}.pdf`]);
      expect(await read(`docs/${stem}.${R1}.pdf`)).toEqual(v1.plain);
      expect(await read(`docs/${stem}.${R2}.pdf`)).toEqual(v2.plain);

      // With --at, under the file's own name: on Nov 2 the content live was the Nov 5 version.
      outDir = join(dir, "at");
      const at = await cli("restore", "--at", "2026-11-02T00:00:00Z", encDir, outDir);
      expect(at.stderr).toBe("restored 1 versions, 0 failed, 0 skipped\n");
      expect(at.code).toBe(0);
      expect(await listFiles(outDir)).toEqual([`docs/${name}`]);
      expect(await read(`docs/${name}`)).toEqual(v2.plain);
    });

    it("a version under piece folders without their last piece fails as a bad stored name", async () => {
      const segments = (await encryptPath(subkeys, `docs/${"v".repeat(128)}.pdf`, { splitOver: 255 })).split("/");
      const storedRel = `.ecs-versions/${segments.slice(0, 2).join("/")}/${R1}`;
      await mkdir(dirname(join(encDir, ...storedRel.split("/"))), { recursive: true });
      await writeFile(join(encDir, ...storedRel.split("/")), await encryptBytes(subkeys, new Uint8Array(10)));
      const r = await cli("list", encDir);
      expect(r.stderr).toBe(
        `error: ${storedRel}: stored name is not a valid encrypted name\nlisted 0 versions, 1 failed, 0 skipped\n`,
      );
      expect(r.code).toBe(4);
    });

    it("a file under .ecs-versions whose name is not a stamp is skipped, not restored", async () => {
      const f = await addFixture();
      const folder = dirname(f.t1.storedRel);
      await writeFile(join(encDir, ...folder.split("/"), ".DS_Store"), new Uint8Array(20));
      // A stamp that is not a real time (February 30) is not a version either.
      await writeFile(join(encDir, ...folder.split("/"), "20260230T000000000Z"), new Uint8Array(20));
      // Empty folders are ignored; a symlink is a failure, as in restore. "0link" sorts before
      // every encrypted (base32: a-z, 2-7) folder name, so its line comes first.
      await mkdir(join(encDir, ".ecs-versions", "empty"));
      await symlink(join(dir, "nowhere"), join(encDir, ".ecs-versions", "0link"));
      const r = await cli("restore", encDir, outDir);
      expect(r.stderr).toBe(
        "error: .ecs-versions/0link: skipped symlink\n" +
          `skipped: ${folder}/.DS_Store: not a previous version\n` +
          `skipped: ${folder}/20260230T000000000Z: not a previous version\n` +
          "restored 4 versions, 1 failed, 2 skipped\n",
      );
      expect(r.code).toBe(4);
      expect(await listFiles(outDir)).toHaveLength(4);
    });

    it("a leftover temporary upload under .ecs-versions is skipped as not a previous version", async () => {
      const f = await addFixture();
      const folder = dirname(f.t1.storedRel);
      const left = ".ecs-tmp-0123abcd-0123456789abcdef";
      await writeFile(join(encDir, ...folder.split("/"), left), new Uint8Array(20));
      const listed = await cli("list", encDir);
      expect(listed.stderr).toBe(
        `skipped: ${folder}/${left}: not a previous version\nlisted 4 versions, 0 failed, 1 skipped\n`,
      );
      expect(listed.code).toBe(0);
      const restored = await cli("restore", encDir, outDir);
      expect(restored.stderr).toBe(
        `skipped: ${folder}/${left}: not a previous version\nrestored 4 versions, 0 failed, 1 skipped\n`,
      );
      expect(restored.code).toBe(0);
    });
  });
});
