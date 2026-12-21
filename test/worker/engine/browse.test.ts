// Plan 3D Task 2: the browse engine — names decrypted by trying, listing pages cut from provider
// pages, what one file is (read from its first bytes only), and the index path of a stored
// destination path. Providers here are in-memory read-only ones that record every call.
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CHUNK_SIZE,
  HEADER_LENGTH,
  IntegrityError,
  TAG_LENGTH,
  ciphertextSize,
  deriveSubkeys,
  encryptFile,
  encryptName,
  encryptPath,
  hasStoredNameShape,
  importMasterKey,
  prepareFile,
  type Subkeys,
} from "@storagerelay/crypto";
import {
  BROWSE_PAGE_SIZE,
  BROWSE_PIECE_CONCURRENCY,
  BROWSE_PIECE_DEPTH,
  BROWSE_PIECE_LISTS,
  MAX_DOWNLOAD_BYTES,
  MAX_TICKET_LENGTH,
  TICKET_AAD,
  TICKET_TTL_MS,
  contentDisposition,
  displayPath,
  downloadName,
  downloadVerdict,
  inEncryptingJob,
  indexPathsOf,
  inspectFile,
  inspectPath,
  listFolder,
  offerDownload,
  openDownload,
  openTicket,
  parseStamp,
  SHOW_AS_IS,
  sealTicket,
  tryDecryptName,
  versionedName,
  versionsOf,
  whenDone,
  type ListCursor,
  type NameShow,
  type Ticket,
} from "../../../src/engine/browse.js";
import { KNOWN_NAME_LIMITS, joinRel, pathMapper } from "../../../src/engine/paths.js";
import { BodyLengthError } from "../../../src/engine/streams.js";
import { versionPathFor, versionStamp } from "../../../src/engine/versions.js";
import { ApiError } from "../../../src/http/errors.js";
import { NAME_CODECS } from "../../../src/providers/name-codec.js";
import type { ReadOnlyProvider } from "../../../src/providers/read-only.js";
import {
  AuthExpired,
  Fatal,
  NotFound,
  Transient,
  connectFatal,
  type Capabilities,
  type Entry,
  type ListPage,
  type ReadOptions,
} from "../../../src/providers/types.js";
import { getAppKeys, seal } from "../../../src/secrets.js";
import { insertVersionStmt, type VersionReason } from "../../../src/db/versions.js";
import type { Job } from "../../../src/db/jobs.js";
import vectors from "../../vectors/versioned-name.json";
import { jobFixture, storedJob } from "./helpers.js";

const subkeys = async () => (await getAppKeys(env)).subkeys;
const otherKeys = () => deriveSubkeys(importMasterKey(btoa(String.fromCharCode(...new Uint8Array(32).fill(0x09)))));

const CAPS: Capabilities = {
  rangeRead: true,
  multipartUpload: false,
  fixedPartSize: false,
  minPartSize: 0,
  maxParts: 1,
  maxSingleUpload: 1024 ** 3,
  maxRequestBody: Number.MAX_SAFE_INTEGER,
  maxNameBytes: 255,
  maxPathBytes: 4096,
  atomicMove: false,
  backslashInNames: true,
  caseSensitiveNames: true,
  uploadCarryBytes: 0,
  secretSession: false,
  restrictedNames: false,
  scanConcurrency: 1,
  smallReads: 1,
  smallWrites: 1,
};

const fileEntry = (path: string, size = 1, extra: Partial<Entry> = {}): Entry => ({
  path,
  size,
  mtime: 1_700_000_000_000,
  isDir: false,
  validator: `v-${path}`,
  ...extra,
});
const dirEntry = (path: string): Entry => ({ path, size: 0, mtime: null, isDir: true, validator: null });

async function encrypt(keys: Subkeys, plain: Uint8Array): Promise<Uint8Array> {
  const plan = await prepareFile(keys, { plaintextSize: plain.length });
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      if (plain.length > 0) c.enqueue(plain.slice());
      c.close();
    },
  });
  return new Uint8Array(await new Response(body.pipeThrough(encryptFile(plan))).arrayBuffer());
}

interface Recorded {
  provider: ReadOnlyProvider;
  lists: (string | undefined)[];
  stats: string[];
  reads: { path: string; range?: { start: number; end: number }; opts?: ReadOptions }[];
}

/** A read-only provider over in-memory files; `listPages` (per dir) serves `list`. */
function memory(
  files: Record<string, Uint8Array | Entry>,
  opts: { rangeRead?: boolean; listPages?: Record<string, Record<string, ListPage>> } = {},
): Recorded {
  const rec: Recorded = {
    provider: undefined as unknown as ReadOnlyProvider,
    lists: [],
    stats: [],
    reads: [],
  };
  const entryOf = (path: string): Entry | null => {
    const f = files[path];
    if (f === undefined) return null;
    return f instanceof Uint8Array ? fileEntry(path, f.length) : f;
  };
  rec.provider = {
    capabilities: { ...CAPS, rangeRead: opts.rangeRead ?? true },
    async list(dir, cursor) {
      rec.lists.push(cursor);
      const page = opts.listPages?.[dir]?.[cursor ?? ""];
      if (page === undefined) throw new NotFound("memory list: no such page");
      return page;
    },
    async stat(path) {
      rec.stats.push(path);
      return entryOf(path);
    },
    async read(path, range, opts) {
      rec.reads.push({ path, ...(range === undefined ? {} : { range }), ...(opts === undefined ? {} : { opts }) });
      const f = files[path];
      if (!(f instanceof Uint8Array)) throw new NotFound("memory read: no such file");
      const bytes = range === undefined ? f : f.subarray(range.start, range.end);
      return new Response(bytes.slice()).body!;
    },
  };
  return rec;
}

describe("names", () => {
  it("tryDecryptName opens a name encrypted under this key, and answers null for a plain name, a name under another key, a tampered name and a version stamp", async () => {
    const keys = await subkeys();
    const enc = await encryptName(keys, "Report 2026.pdf");
    expect(hasStoredNameShape(enc)).toBe(true);
    expect(await tryDecryptName(keys, enc)).toBe("Report 2026.pdf");

    expect(hasStoredNameShape("notes.txt")).toBe(false);
    expect(await tryDecryptName(keys, "notes.txt")).toBeNull();

    const foreign = await encryptName(await otherKeys(), "Report 2026.pdf");
    expect(hasStoredNameShape(foreign)).toBe(true);
    expect(await tryDecryptName(keys, foreign)).toBeNull();

    // The first character carries five whole bits: changing it keeps the name canonical base32.
    const tampered = (enc[0] === "a" ? "b" : "a") + enc.slice(1);
    expect(hasStoredNameShape(tampered)).toBe(true);
    expect(await tryDecryptName(keys, tampered)).toBeNull();

    const stamp = "20261111T093000123Z";
    expect(hasStoredNameShape(stamp)).toBe(false);
    expect(await tryDecryptName(keys, stamp)).toBeNull();

    // Too short to hold a SIV and a tag; a changed last character (non-canonical or failing the tag).
    expect(hasStoredNameShape("abcdefgh")).toBe(false);
    const last = enc.at(-1)!;
    expect(await tryDecryptName(keys, enc.slice(0, -1) + (last === "7" ? "6" : "7"))).toBeNull();
  });

  it("displayPath shows each stored segment, decrypted where it is an encrypted name", async () => {
    const keys = await subkeys();
    const a = await encryptName(keys, "Photos");
    expect(await displayPath(keys, "")).toEqual([]);
    expect(await displayPath(keys, `backup/${a}`)).toEqual([
      { stored: "backup", name: "backup", decrypted: false },
      { stored: a, name: "Photos", decrypted: true },
    ]);
  });
});

describe("listFolder", () => {
  it("listFolder marks each name: decrypted ones with nameDecrypted true, others shown as stored", async () => {
    const keys = await subkeys();
    const beta = await encryptName(keys, "beta.txt");
    const gamma = await encryptName(keys, "Gamma");
    const foreign = await encryptName(await otherKeys(), "secret.txt");
    const page: ListPage = {
      entries: [
        fileEntry(`d/${beta}`, 10),
        fileEntry("d/alpha.txt", 5),
        fileEntry(`d/${foreign}`, 7),
        dirEntry(`d/${gamma}`),
        dirEntry("d/.ecs-versions"),
        fileEntry("d/Report.docx", 999, { validator: null, sizeMayDiffer: true }),
      ],
      unsupported: [{ path: "d/twin.txt", isDir: false, reason: "duplicate" }, { path: "d/", isDir: true }],
    };
    const { provider } = memory({}, { listPages: { d: { "": page } } });
    const res = await listFolder(provider, keys, "d", { o: 0 }, BROWSE_PAGE_SIZE);
    expect(res.next).toBeUndefined();
    expect(res.unsupported).toEqual([
      { path: "d/twin.txt", isDir: false, reason: "duplicate" },
      { path: "d/", isDir: true, reason: "name" },
    ]);
    const by = (stored: string) => res.entries.find((e) => e.storedName === stored)!;
    expect(by(beta)).toEqual({
      name: "beta.txt",
      storedName: beta,
      path: `d/${beta}`,
      isDir: false,
      size: 10,
      mtime: 1_700_000_000_000,
      nameDecrypted: true,
      reserved: false,
      exported: false,
    });
    expect(by(gamma)).toMatchObject({ name: "Gamma", isDir: true, nameDecrypted: true });
    expect(by("alpha.txt")).toMatchObject({ name: "alpha.txt", nameDecrypted: false, reserved: false });
    expect(by(foreign)).toMatchObject({ name: foreign, nameDecrypted: false });
    expect(by(".ecs-versions")).toMatchObject({ name: ".ecs-versions", isDir: true, reserved: true });
    expect(by("Report.docx")).toMatchObject({ exported: true, size: 999 });
    // Folders first; files by display name (the stored name of beta.txt sorts anywhere).
    const files = res.entries.filter((e) => !e.isDir).map((e) => e.name);
    expect(files.indexOf("alpha.txt")).toBeLessThan(files.indexOf("beta.txt"));
    expect(files.indexOf("beta.txt")).toBeLessThan(files.indexOf("Report.docx"));
    expect(res.entries.slice(0, 2).every((e) => e.isDir)).toBe(true);
  });

  it("listFolder with no subkeys (the folder picker) decrypts nothing and sorts by the stored name", async () => {
    const keys = await subkeys();
    const plainNames = ["alpha.txt", "Bravo.pdf", "charlie", "delta 2.txt", "echo.bin", "foxtrot"];
    const stored = await Promise.all(plainNames.map((n) => encryptName(keys, n)));
    const page: ListPage = { entries: [...stored.map((n) => fileEntry(`e/${n}`)), dirEntry("e/zz-folder")] };
    const { provider } = memory({}, { listPages: { e: { "": page } } });
    const res = await listFolder(provider, null, "e", { o: 0 }, BROWSE_PAGE_SIZE);
    const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
    const storedOrder = [...stored].sort((a, b) => collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0));
    expect(res.entries.map((e) => e.name)).toEqual(["zz-folder", ...storedOrder]);
    for (const e of res.entries) expect(e).toMatchObject({ name: e.storedName, nameDecrypted: false });
    // With the key, the same page shows (and sorts by) the plaintext names.
    const decrypted = await listFolder(provider, keys, "e", { o: 0 }, BROWSE_PAGE_SIZE);
    expect(decrypted.entries.filter((e) => !e.isDir).map((e) => e.name)).toEqual([
      "alpha.txt",
      "Bravo.pdf",
      "charlie",
      "delta 2.txt",
      "echo.bin",
      "foxtrot",
    ]);
  });

  it("listFolder: folders first, then by name without regard to case and with numbers in number order (plan 2026-11-29-pcloud-api, 10.10)", async () => {
    const names = ["file 10.txt", "File 2.txt", "file 1.txt", "Alpha.txt"];
    const page: ListPage = { entries: [...names.map((n) => fileEntry(`n/${n}`)), dirEntry("n/folder 10"), dirEntry("n/Folder 9")] };
    const { provider } = memory({}, { listPages: { n: { "": page } } });
    const res = await listFolder(provider, null, "n", { o: 0 }, BROWSE_PAGE_SIZE);
    expect(res.entries.map((e) => e.name)).toEqual(["Folder 9", "folder 10", "Alpha.txt", "file 1.txt", "File 2.txt", "file 10.txt"]);
  });

  it("listFolder cuts a 450-entry provider page into pages of 200 and continues into the next provider page", async () => {
    const keys = await subkeys();
    const first = Array.from({ length: 450 }, (_, i) => fileEntry(`big/f${String(i).padStart(3, "0")}`));
    const second = Array.from({ length: 50 }, (_, i) => fileEntry(`big/g${String(i).padStart(3, "0")}`));
    const rec = memory(
      {},
      {
        listPages: {
          big: {
            "": { entries: [...first].reverse(), cursor: "p2", unsupported: [{ path: "big/x", isDir: false, reason: "link" }] },
            p2: { entries: second },
          },
        },
      },
    );
    const sizes: number[] = [];
    const names: string[] = [];
    const unsupportedOn: number[] = [];
    let cursor: ListCursor | undefined = { o: 0 };
    for (let n = 0; cursor !== undefined; n++) {
      const page: Awaited<ReturnType<typeof listFolder>> = await listFolder(rec.provider, keys, "big", cursor, 200);
      sizes.push(page.entries.length);
      names.push(...page.entries.map((e) => e.name));
      if (page.unsupported !== undefined) unsupportedOn.push(n);
      cursor = page.next;
      expect(n).toBeLessThan(10);
    }
    expect(sizes).toEqual([200, 200, 50, 50]);
    expect(names).toEqual([...first, ...second].map((e) => e.path.slice(4)));
    expect(rec.lists).toEqual([undefined, undefined, undefined, "p2"]);
    expect(unsupportedOn).toEqual([0]); // once per provider page, on its first API page
  });
});

describe("names shown through a NameShow (name encoding)", () => {
  // Google Drive's codec: the standard name 2023／24 is the Drive name 2023/24.
  const drive = (s: string) => NAME_CODECS.gdrive.display(s);
  const show: NameShow = { stored: drive, decrypted: (s) => `plain:${drive(s)}` };

  async function folderPage(keys: Subkeys): Promise<{ provider: ReadOnlyProvider; enc: string }> {
    const enc = await encryptName(keys, "x／y");
    const page: ListPage = { entries: [dirEntry("d/2023／24"), fileEntry(`d/${enc}`, 3), fileEntry("d/plain.txt", 4)] };
    return { provider: memory({}, { listPages: { d: { "": page } } }).provider, enc };
  }

  it("stored names are shown through show.stored, decrypted ones through show.decrypted", async () => {
    const keys = await subkeys();
    const { provider, enc } = await folderPage(keys);
    const res = await listFolder(provider, keys, "d", { o: 0 }, BROWSE_PAGE_SIZE, show);
    const by = (stored: string) => res.entries.find((e) => e.storedName === stored)!;
    expect(by("2023／24")).toMatchObject({ name: "2023/24", storedName: "2023／24", path: "d/2023／24", isDir: true, nameDecrypted: false });
    expect(by(enc)).toMatchObject({ name: "plain:x/y", storedName: enc, path: `d/${enc}`, nameDecrypted: true });
    expect(by("plain.txt")).toMatchObject({ name: "plain.txt", path: "d/plain.txt", nameDecrypted: false });
    // The folder picker (no subkeys) shows every name through show.stored.
    const picker = await listFolder(provider, null, "d", { o: 0 }, BROWSE_PAGE_SIZE, show);
    expect(picker.entries.find((e) => e.storedName === "2023／24")).toMatchObject({ name: "2023/24", path: "d/2023／24" });
    expect(picker.entries.find((e) => e.storedName === enc)).toMatchObject({ name: enc, nameDecrypted: false });
  });

  it("without show nothing changes", async () => {
    const keys = await subkeys();
    const { provider, enc } = await folderPage(keys);
    const res = await listFolder(provider, keys, "d", { o: 0 }, BROWSE_PAGE_SIZE);
    expect(res.entries.map((e) => [e.name, e.storedName, e.path])).toEqual([
      ["2023／24", "2023／24", "d/2023／24"],
      ["plain.txt", "plain.txt", "d/plain.txt"],
      ["x／y", enc, `d/${enc}`],
    ]);
    expect(await displayPath(keys, `2023／24/${enc}`)).toEqual([
      { stored: "2023／24", name: "2023／24", decrypted: false },
      { stored: enc, name: "x／y", decrypted: true },
    ]);
  });

  it("the breadcrumb uses the same rule", async () => {
    const keys = await subkeys();
    const enc = await encryptName(keys, "x／y");
    expect(await displayPath(keys, `2023／24/${enc}`, show)).toEqual([
      { stored: "2023／24", name: "2023/24", decrypted: false },
      { stored: enc, name: "plain:x/y", decrypted: true },
    ]);
    expect(await displayPath(keys, "", show)).toEqual([]);
  });
});

describe("inspectFile", () => {
  it("inspectFile: an ECS1 file gives encrypted, plaintextSize and chunkSize; a plain file gives encrypted false; a header under another key gives problem wrong_key", async () => {
    const keys = await subkeys();
    const plain = new Uint8Array(1000).map((_, i) => i % 251);
    const ecs1 = await encrypt(keys, plain);
    const foreign = await encrypt(await otherKeys(), plain);
    const truncated = ecs1.slice(0, ecs1.length - 1);
    const shortMagic = new TextEncoder().encode("ECS1 but short");
    const rec = memory({
      "e.bin": ecs1,
      "p.txt": new TextEncoder().encode("hello world"),
      "w.bin": foreign,
      "t.bin": truncated,
      "s.bin": shortMagic,
      folder: dirEntry("folder"),
    });

    expect(await inspectFile(rec.provider, keys, "e.bin")).toEqual({
      isDir: false,
      size: ciphertextSize(1000, DEFAULT_CHUNK_SIZE),
      mtime: 1_700_000_000_000,
      encrypted: true,
      plaintextSize: 1000,
      chunkSize: DEFAULT_CHUNK_SIZE,
      validator: "v-e.bin",
      exported: false,
    });
    const p = await inspectFile(rec.provider, keys, "p.txt");
    expect(p).toMatchObject({ size: 11, encrypted: false, exported: false });
    expect(p!.problem).toBeUndefined();
    expect(p!.plaintextSize).toBeUndefined();
    expect(await inspectFile(rec.provider, keys, "w.bin")).toMatchObject({ encrypted: false, problem: "wrong_key" });
    expect(await inspectFile(rec.provider, keys, "t.bin")).toMatchObject({ encrypted: false, problem: "corrupt" });
    expect(await inspectFile(rec.provider, keys, "s.bin")).toMatchObject({ encrypted: false, problem: "bad_header" });
    expect(await inspectFile(rec.provider, keys, "folder")).toMatchObject({ isDir: true, encrypted: false });
    expect(await inspectFile(rec.provider, keys, "missing")).toBeNull();

    // Ranged reads of the first min(96, size) bytes, never past the end; no read for a folder.
    expect(rec.reads).toEqual([
      { path: "e.bin", range: { start: 0, end: 96 } },
      { path: "p.txt", range: { start: 0, end: 11 } },
      { path: "w.bin", range: { start: 0, end: 96 } },
      { path: "t.bin", range: { start: 0, end: 96 } },
      { path: "s.bin", range: { start: 0, end: shortMagic.length } },
    ]);
  });

  it("inspectFile on a provider without rangeRead reads the prefix and cancels the rest", async () => {
    const keys = await subkeys();
    const pieces = 64;
    let pulled = 0;
    let cancelled = false;
    const reads: unknown[] = [];
    const provider: ReadOnlyProvider = {
      capabilities: { ...CAPS, rangeRead: false },
      list: async () => ({ entries: [] }),
      stat: async (path) => fileEntry(path, pieces * 1024),
      read: async (_path, range) => {
        reads.push(range);
        return new ReadableStream<Uint8Array>({
          pull(c) {
            if (pulled === pieces) return c.close();
            pulled++;
            c.enqueue(new Uint8Array(1024).fill(0x41));
          },
          cancel() {
            cancelled = true;
          },
        });
      },
    };
    const found = await inspectFile(provider, keys, "big.bin");
    expect(found).toMatchObject({ size: pieces * 1024, encrypted: false });
    expect(reads).toEqual([undefined]); // a whole read: this provider has no ranges
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(pieces);
  });

  it("inspectFile of an empty file makes no read", async () => {
    const keys = await subkeys();
    const rec = memory({ "empty.txt": new Uint8Array(0) });
    expect(await inspectFile(rec.provider, keys, "empty.txt")).toEqual({
      isDir: false,
      size: 0,
      mtime: 1_700_000_000_000,
      encrypted: false,
      validator: "v-empty.txt",
      exported: false,
    });
    expect(rec.stats).toEqual(["empty.txt"]);
    expect(rec.reads).toEqual([]);
  });

  it("inspectFile of an exported document reads no header and reports no validator", async () => {
    const keys = await subkeys();
    const rec = memory({ "Report.docx": fileEntry("Report.docx", 5000, { validator: null, sizeMayDiffer: true }) });
    expect(await inspectFile(rec.provider, keys, "Report.docx")).toEqual({
      isDir: false,
      size: 5000,
      mtime: 1_700_000_000_000,
      encrypted: false,
      validator: null,
      exported: true,
    });
    expect(rec.reads).toEqual([]);
  });
});

describe("downloadVerdict", () => {
  it("refuses a folder, a file with a problem and a file over 1 GiB (plaintext size for ECS1, stored size otherwise)", () => {
    const base = { isDir: false, size: 10, mtime: null, encrypted: false, validator: null, exported: false };
    expect(downloadVerdict(base)).toEqual({ downloadable: true });
    expect(downloadVerdict({ ...base, isDir: true })).toEqual({ downloadable: false, reason: "is_folder" });
    expect(downloadVerdict({ ...base, problem: "wrong_key" })).toEqual({ downloadable: false, reason: "problem" });
    expect(downloadVerdict({ ...base, size: MAX_DOWNLOAD_BYTES + 1 })).toEqual({ downloadable: false, reason: "too_large" });
    expect(downloadVerdict({ ...base, size: MAX_DOWNLOAD_BYTES })).toEqual({ downloadable: true });
    // An ECS1 copy of exactly 1 GiB is larger than 1 GiB stored, and still served.
    const ecs1 = { ...base, encrypted: true, size: MAX_DOWNLOAD_BYTES + 20_000, plaintextSize: MAX_DOWNLOAD_BYTES, chunkSize: DEFAULT_CHUNK_SIZE };
    expect(downloadVerdict(ecs1)).toEqual({ downloadable: true });
    expect(downloadVerdict({ ...ecs1, plaintextSize: MAX_DOWNLOAD_BYTES + 1 })).toEqual({ downloadable: false, reason: "too_large" });
  });
});

describe("indexPathsOf", () => {
  it("indexPathsOf inverts toDst for encrypt (both name modes), decrypt and plain jobs, and answers an empty list outside dstPath", async () => {
    const keys = await subkeys();
    const src = "a b/c/file.txt";
    for (const [transform, encryptNames] of [
      ["encrypt", true],
      ["encrypt", false],
      ["plain", false],
    ] as const) {
      const job = jobFixture({ transform, encryptNames, dstPath: "backup/photos" });
      const mapper = await pathMapper(job, keys);
      const dst = joinRel(job.dstPath, await mapper.toDst(src));
      expect(await indexPathsOf(job, keys, dst), `${transform} ${encryptNames}`).toEqual([src]);
    }

    // A decrypt job's index holds the encrypted source names.
    const decrypt = jobFixture({ transform: "decrypt", encryptNames: true, dstPath: "restored" });
    const encSrc = await encryptPath(keys, src);
    const restored = joinRel("restored", await (await pathMapper(decrypt, keys)).toDst(encSrc));
    expect(restored).toBe(`restored/${src}`);
    expect(await indexPathsOf(decrypt, keys, restored)).toEqual([encSrc]);

    // A job at the remote's root.
    const atRoot = jobFixture({ transform: "plain", dstPath: "" });
    expect(await indexPathsOf(atRoot, keys, src)).toEqual([src]);

    const enc = jobFixture({ transform: "encrypt", encryptNames: true, dstPath: "backup" });
    const encDst = joinRel("backup", await encryptPath(keys, "x.txt"));
    expect(await indexPathsOf(enc, keys, encDst)).toEqual(["x.txt"]);
    for (const outside of [
      "backup", // the folder itself
      "backupx/a",
      "other/a",
      `Backup/${encDst.slice(7)}`, // differs only in case: nothing is folded
      "backup/plain-name.txt", // not a name this job could have written
      versionPathFor(enc, encDst, Date.UTC(2026, 10, 11)),
      "backup/.ECS-Versions/x",
    ]) {
      expect(await indexPathsOf(enc, keys, outside), outside).toEqual([]);
    }
    const plain = jobFixture({ transform: "plain", dstPath: "backup" });
    expect(await indexPathsOf(plain, keys, "backup/.ecs-versions/a.txt/20261111T093000123Z")).toEqual([]);
    expect(await indexPathsOf(plain, keys, "Backup/a.txt")).toEqual([]);
    expect(await indexPathsOf(plain, keys, "backup/a.txt")).toEqual(["a.txt"]);
  });

  it("indexPathsOf answers an empty list for a name with U+0000 or an unpaired surrogate", async () => {
    // The job's view of a stored path (versions, downloads of the job's files) goes through
    // indexPathsOf: such a name is no file of the job (audit C L-3). Browse's raw listing still
    // shows it (display only; normalizeRelPath refuses control characters, so a name with U+0000
    // cannot be inspected, downloaded or picked).
    const keys = await subkeys();
    const plain = jobFixture({ transform: "plain", dstPath: "backup" });
    for (const stored of ["backup/a\u0000b.txt", "backup/d\u0000/x.txt", "backup/a\uD800.txt", "backup/a\uDC00.txt"]) {
      expect(await indexPathsOf(plain, keys, stored), JSON.stringify(stored)).toEqual([]);
    }
    // Other controls stay names of the job (FORMAT.md §6.1), and so do paired surrogates.
    expect(await indexPathsOf(plain, keys, "backup/a\tb.txt")).toEqual(["a\tb.txt"]);
    expect(await indexPathsOf(plain, keys, "backup/😀.txt")).toEqual(["😀.txt"]);
  });
});

// ------------------------------------------------------------------ downloads (Plan 3D Task 6)

const ALICE = "alice@example.com";
const T0 = 1_800_000_000_000;

function ticketOf(over: Partial<Ticket> = {}): Ticket {
  return { r: "remote-1", p: "backup/a.txt", k: "file", s: 10, v: "etag-1", d: false, ps: 10, u: false, st: false, a: ALICE, e: T0 + TICKET_TTL_MS, ...over };
}

/** "<status> <code>" of the ApiError `p` rejects with, "resolved" when it does not. */
async function failure(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "resolved";
  } catch (err) {
    return err instanceof ApiError ? `${err.status} ${err.code}` : `${(err as Error).name}`;
  }
}

/** Every byte of `stream` until it ends or errors, and the error (null when it ended). */
async function drain(stream: ReadableStream<Uint8Array>): Promise<{ bytes: Uint8Array; error: unknown }> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let error: unknown = null;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }
  } catch (err) {
    error = err;
  }
  const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    bytes.set(p, o);
    o += p.length;
  }
  return { bytes, error };
}

const toBase64Url = (b64: string) => b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const pattern = (n: number, seed = 7) => new Uint8Array(n).map((_, i) => (i * 31 + seed) % 251);

describe("download tickets", () => {
  const sessionKey = async () => (await getAppKeys(env)).sessionKey;

  it("a ticket opens for its actor until it expires; another actor → 403, a flipped character → 403, after 120 s → 410", async () => {
    expect(TICKET_TTL_MS).toBe(120_000);
    expect(TICKET_AAD).toBe("browse-download:v1");
    const key = await sessionKey();
    const t = ticketOf();
    const raw = await sealTicket(key, t);
    expect(raw).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(await openTicket(key, raw, T0, ALICE)).toEqual(t);
    expect(await openTicket(key, raw, t.e, ALICE)).toEqual(t); // the last millisecond still opens
    expect(await failure(openTicket(key, raw, T0, "mallory@example.com"))).toBe("403 ticket_invalid");
    const mid = Math.floor(raw.length / 2);
    const flipped = raw.slice(0, mid) + (raw[mid] === "A" ? "B" : "A") + raw.slice(mid + 1);
    expect(await failure(openTicket(key, flipped, T0, ALICE))).toBe("403 ticket_invalid");
    expect(await failure(openTicket(key, raw, t.e + 1, ALICE))).toBe("410 ticket_expired");
    expect(await failure(openTicket(key, raw, T0 + 120_001, ALICE))).toBe("410 ticket_expired");
    // The same value sealed for another purpose is no ticket.
    const other = toBase64Url(await seal(key, t, "item:run:path"));
    expect(await failure(openTicket(key, other, T0, ALICE))).toBe("403 ticket_invalid");
    // A sealed value of another shape is no ticket either.
    const shapeless = toBase64Url(await seal(key, { ...t, k: "folder" }, TICKET_AAD));
    expect(await failure(openTicket(key, shapeless, T0, ALICE))).toBe("403 ticket_invalid");
  });

  it("a ticket carries no file name; a path long enough to push it over 8 KB → 400 path_too_long at POST; a 9 KB string at GET → 403 without a decryption attempt", async () => {
    const key = await sessionKey();
    const opened = await openTicket(key, await sealTicket(key, ticketOf()), T0, ALICE);
    expect(Object.keys(opened).sort()).toEqual(["a", "d", "e", "k", "p", "ps", "r", "s", "st", "u", "v"]);

    expect(MAX_TICKET_LENGTH).toBe(8192);
    // 4096 characters (the longest path) of a three-byte character cannot fit; of ASCII it can.
    await expect(sealTicket(key, ticketOf({ p: "€".repeat(4096) }))).rejects.toMatchObject({ status: 400, code: "path_too_long" });
    expect((await sealTicket(key, ticketOf({ p: "a".repeat(4096) }))).length).toBeLessThanOrEqual(MAX_TICKET_LENGTH);

    const decrypt = vi.spyOn(crypto.subtle, "decrypt");
    try {
      expect(await failure(openTicket(key, "A".repeat(9 * 1024), T0, ALICE))).toBe("403 ticket_invalid");
      expect(await failure(openTicket(key, "A".repeat(MAX_TICKET_LENGTH + 1), T0, ALICE))).toBe("403 ticket_invalid");
      expect(await failure(openTicket(key, "not+base64url/", T0, ALICE))).toBe("403 ticket_invalid");
      expect(await failure(openTicket(key, "", T0, ALICE))).toBe("403 ticket_invalid");
      expect(decrypt).not.toHaveBeenCalled();
      // The spy does see a decryption when one is attempted.
      expect(await failure(openTicket(key, "A".repeat(100), T0, ALICE))).toBe("403 ticket_invalid");
      expect(decrypt).toHaveBeenCalled();
    } finally {
      decrypt.mockRestore();
    }
  });

  it("downloadName is the display name of the last segment: decrypted under this key, else as stored", async () => {
    const keys = await subkeys();
    const enc = await encryptName(keys, "Report 2026.pdf");
    expect(await downloadName(keys, { p: `backup/${enc}`, k: "file", st: false })).toBe("Report 2026.pdf");
    expect(await downloadName(keys, { p: "notes.txt", k: "file", st: false })).toBe("notes.txt");
    // Asked for as stored: the stored name, since the bytes are not decrypted.
    expect(await downloadName(keys, { p: `backup/${enc}`, k: "file", st: true })).toBe(enc);
    const foreign = await encryptName(await otherKeys(), "secret.txt");
    expect(await downloadName(keys, { p: `x/${foreign}`, k: "file", st: false })).toBe(foreign);
  });

  it("contentDisposition: 'résumé \"final\".pdf' gives an ASCII fallback without quotes and a UTF-8 filename*; a name with CR, LF or / is cleaned", () => {
    expect(contentDisposition('résumé "final".pdf')).toBe(
      `attachment; filename="r_sum_ _final_.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%22final%22.pdf`,
    );
    expect(contentDisposition("a\r\nb/c\\d.txt")).toBe(`attachment; filename="a__b_c_d.txt"; filename*=UTF-8''a__b_c_d.txt`);
    expect(contentDisposition("it's (1)*.txt")).toBe(`attachment; filename="it's (1)*.txt"; filename*=UTF-8''it%27s%20%281%29%2A.txt`);
    expect(contentDisposition("100%.txt")).toBe(`attachment; filename="100_.txt"; filename*=UTF-8''100%25.txt`);
    for (const empty of ["", ".", ".."]) {
      expect(contentDisposition(empty)).toBe(`attachment; filename="download"; filename*=UTF-8''download`);
    }
    for (const name of ['a"b', "x\u0000y", "tab\there", "../../etc/passwd", "C:\\x", "фото ☕.jpg", "\u{1F600}", "lone\uD800"]) {
      const header = contentDisposition(name);
      expect(header, name).not.toMatch(/[\p{Cc}/\\]/u);
      expect(header.split('"').length, name).toBe(3); // the fallback's own two quotes only
      expect(header, name).toMatch(/^attachment; filename="[\x20-\x7e]*"; filename\*=UTF-8''[A-Za-z0-9!#$&+\-.^_`|~%]+$/);
    }
  });

  it("contentDisposition: bidirectional controls become '_' in both forms, so a saved name cannot read reversed (audit B I6)", () => {
    // U+202E (RIGHT-TO-LEFT OVERRIDE) before "fdp.exe" makes "invoice" + that name display as "invoiceexe.pdf".
    expect(contentDisposition("invoice\u202Efdp.exe")).toBe(`attachment; filename="invoice_fdp.exe"; filename*=UTF-8''invoice_fdp.exe`);
    const bidi = ["\u061C", "\u200E", "\u200F", "\u202A", "\u202B", "\u202C", "\u202D", "\u202E", "\u2066", "\u2067", "\u2068", "\u2069"];
    for (const ch of bidi) {
      const code = ch.codePointAt(0)!.toString(16).toUpperCase();
      expect(contentDisposition(`a${ch}b.txt`), code).toBe(`attachment; filename="a_b.txt"; filename*=UTF-8''a_b.txt`);
    }
    // Other format characters a name may need stay: a zero-width joiner in an emoji sequence.
    const family = "\u{1F468}\u200D\u{1F469}.jpg";
    expect(contentDisposition(family)).toBe(`attachment; filename="___.jpg"; filename*=UTF-8''${encodeURIComponent(family)}`);
  });
});

describe("offerDownload", () => {
  /** A provider whose objects are a stat and a 96-byte prefix: only the prefix can be read. */
  function headersOnly(files: Record<string, { size: number; prefix?: Uint8Array; extra?: Partial<Entry> }>) {
    const reads: { path: string; range?: { start: number; end: number } }[] = [];
    const provider: ReadOnlyProvider = {
      capabilities: CAPS,
      list: async () => ({ entries: [] }),
      stat: async (path) => {
        const f = files[path];
        return f === undefined ? null : fileEntry(path, f.size, f.extra);
      },
      read: async (path, range) => {
        reads.push(range === undefined ? { path } : { path, range });
        const f = files[path];
        if (f?.prefix === undefined || range === undefined || range.end > HEADER_LENGTH) throw new Error("only a prefix may be read");
        return new Response(f.prefix.slice(range.start, range.end)).body!;
      },
    };
    return { provider, reads };
  }

  it("a file of exactly 1 GiB plaintext is allowed; one byte more → 413 too_large and no read is made", async () => {
    const keys = await subkeys();
    const at = await prepareFile(keys, { plaintextSize: MAX_DOWNLOAD_BYTES });
    const over = await prepareFile(keys, { plaintextSize: MAX_DOWNLOAD_BYTES + 1 });
    const plainPrefix = new Uint8Array(HEADER_LENGTH).fill(0x61);
    const { provider, reads } = headersOnly({
      "at.bin": { size: at.ciphertextSize, prefix: at.header },
      "over.bin": { size: over.ciphertextSize, prefix: over.header },
      "plain-at.bin": { size: MAX_DOWNLOAD_BYTES, prefix: plainPrefix },
      "plain-over.bin": { size: MAX_DOWNLOAD_BYTES + 1, prefix: plainPrefix },
      "doc-at.docx": { size: MAX_DOWNLOAD_BYTES, extra: { validator: null, sizeMayDiffer: true } },
      "doc-over.docx": { size: MAX_DOWNLOAD_BYTES + 1, extra: { validator: null, sizeMayDiffer: true } },
    });
    expect(await offerDownload(provider, keys, "at.bin")).toEqual({
      s: at.ciphertextSize,
      v: "v-at.bin",
      d: true,
      ps: MAX_DOWNLOAD_BYTES,
      u: false,
      st: false,
    });
    expect(await failure(offerDownload(provider, keys, "over.bin"))).toBe("413 too_large");
    await expect(offerDownload(provider, keys, "over.bin")).rejects.toMatchObject({
      message: "larger than 1 GiB: restore it with a restore job",
    });
    // A previous version over the limit is restored with the CLI (decision 8).
    await expect(offerDownload(provider, keys, "over.bin", { kind: "version" })).rejects.toMatchObject({
      status: 413,
      code: "too_large",
      message: "larger than 1 GiB: restore this version with the offline CLI (storagerelay versions restore)",
    });
    expect(await offerDownload(provider, keys, "plain-at.bin")).toEqual({
      s: MAX_DOWNLOAD_BYTES,
      v: "v-plain-at.bin",
      d: false,
      ps: MAX_DOWNLOAD_BYTES,
      u: false,
      st: false,
    });
    expect(await failure(offerDownload(provider, keys, "plain-over.bin"))).toBe("413 too_large");
    expect(await offerDownload(provider, keys, "doc-at.docx")).toEqual({ s: MAX_DOWNLOAD_BYTES, v: null, d: false, ps: MAX_DOWNLOAD_BYTES, u: true, st: false });
    expect(await failure(offerDownload(provider, keys, "doc-over.docx"))).toBe("413 too_large");
    // Only the 96-byte prefixes were read; an exported document is not read at all.
    expect(reads).toEqual(["at.bin", "over.bin", "over.bin", "over.bin", "plain-at.bin", "plain-over.bin"].map((path) => ({ path, range: { start: 0, end: HEADER_LENGTH } })));
  });

  it("a folder → 400 is_folder, nothing → 404, a file under another key → 409 not_decryptable naming the problem", async () => {
    const keys = await subkeys();
    const foreign = await encrypt(await otherKeys(), pattern(500));
    const rec = memory({ "w.bin": foreign, folder: dirEntry("folder") });
    expect(await failure(offerDownload(rec.provider, keys, "folder"))).toBe("400 is_folder");
    expect(await failure(offerDownload(rec.provider, keys, "missing"))).toBe("404 not_found");

    // A folder that is only a prefix (S3) has no stat: a listing that holds anything makes it one.
    const prefixOnly = memory(
      {},
      {
        listPages: {
          "photos": { "": { entries: [fileEntry("photos/a.jpg")] } },
          "odd": { "": { entries: [], unsupported: [{ path: "odd/x", isDir: false, reason: "link" }] } },
          "empty.bin": { "": { entries: [] } },
        },
      },
    );
    expect(await failure(offerDownload(prefixOnly.provider, keys, "photos"))).toBe("400 is_folder");
    expect(await failure(offerDownload(prefixOnly.provider, keys, "odd"))).toBe("400 is_folder");
    expect(await failure(offerDownload(prefixOnly.provider, keys, "empty.bin"))).toBe("404 not_found");
    // inspectPath (what /inspect uses) says the same.
    expect(await inspectPath(prefixOnly.provider, keys, "photos")).toEqual({
      isDir: true,
      size: 0,
      mtime: null,
      encrypted: false,
      validator: null,
      exported: false,
    });
    expect(await inspectPath(prefixOnly.provider, keys, "empty.bin")).toBeNull();
    expect(await inspectPath(prefixOnly.provider, keys, "missing")).toBeNull();
    expect(prefixOnly.reads).toEqual([]);
    await expect(offerDownload(rec.provider, keys, "w.bin")).rejects.toMatchObject({
      status: 409,
      code: "not_decryptable",
      message: expect.stringContaining("(wrong_key)"),
    });
  });

  it("a plain file that starts with the bytes ECS1 is refused (409 not_decryptable, bad_header) unless asStored, which offers its stored bytes undecrypted", async () => {
    const keys = await subkeys();
    const lookalike = new TextEncoder().encode("ECS1 meeting notes, not encrypted at all");
    const own = await encrypt(keys, pattern(300));
    const rec = memory({ "notes.txt": lookalike, "own.bin": own });
    await expect(offerDownload(rec.provider, keys, "notes.txt")).rejects.toMatchObject({
      status: 409,
      code: "not_decryptable",
      message: expect.stringContaining("(bad_header)"),
    });
    expect(await offerDownload(rec.provider, keys, "notes.txt", { asStored: true })).toEqual({
      s: lookalike.length,
      v: "v-notes.txt",
      d: false,
      ps: lookalike.length,
      u: false,
      st: true,
    });
    // asStored never decrypts, even a file that opens.
    expect(await offerDownload(rec.provider, keys, "own.bin", { asStored: true })).toMatchObject({ d: false, ps: own.length, st: true });
    expect(await offerDownload(rec.provider, keys, "own.bin")).toMatchObject({ d: true, ps: 300, st: false });
  });

  it("in a job that encrypts, a file that is neither ECS1 nor exported is not_encrypted: 409 not_decryptable unless asStored; other items are unchanged (ruling A-I2)", async () => {
    const keys = await subkeys();
    const own = await encrypt(keys, pattern(300));
    const replaced = new TextEncoder().encode("bytes put there by someone else");
    const foreign = await encrypt(await otherKeys(), pattern(200));
    const rec = memory({
      "own.bin": own,
      "replaced.bin": replaced,
      "empty.bin": new Uint8Array(0),
      "foreign.bin": foreign,
      "doc.docx": fileEntry("doc.docx", 10, { validator: null, sizeMayDiffer: true }),
      folder: dirEntry("folder"),
    });
    const inspected = async (path: string) => inEncryptingJob((await inspectFile(rec.provider, keys, path))!);
    expect(await inspected("replaced.bin")).toMatchObject({ encrypted: false, problem: "not_encrypted" });
    expect(downloadVerdict(await inspected("replaced.bin"))).toEqual({ downloadable: false, reason: "problem" });
    // An empty file is never what an encrypting job writes (its copy is at least a header).
    expect(await inspected("empty.bin")).toMatchObject({ problem: "not_encrypted" });
    // Unchanged: an ECS1 file that opens, another problem, an exported document, a folder.
    expect(await inspected("own.bin")).toMatchObject({ encrypted: true });
    expect((await inspected("own.bin")).problem).toBeUndefined();
    expect(await inspected("foreign.bin")).toMatchObject({ problem: "wrong_key" });
    expect((await inspected("doc.docx")).problem).toBeUndefined();
    expect((await inspected("folder")).problem).toBeUndefined();

    const job = { encryptingJob: true };
    await expect(offerDownload(rec.provider, keys, "replaced.bin", job)).rejects.toMatchObject({
      status: 409,
      code: "not_decryptable",
      message: expect.stringContaining("(not_encrypted)"),
    });
    await expect(offerDownload(rec.provider, keys, "replaced.bin", { ...job, kind: "version" })).rejects.toMatchObject({
      status: 409,
      code: "not_decryptable",
    });
    expect(await offerDownload(rec.provider, keys, "replaced.bin", { ...job, asStored: true })).toEqual({
      s: replaced.length,
      v: "v-replaced.bin",
      d: false,
      ps: replaced.length,
      u: false,
      st: true,
    });
    expect(await offerDownload(rec.provider, keys, "own.bin", job)).toMatchObject({ d: true, ps: 300, st: false });
    expect(await offerDownload(rec.provider, keys, "doc.docx", job)).toMatchObject({ u: true, d: false });
    // Remote scope (no job): the same file is an ordinary download of its stored bytes.
    expect(await offerDownload(rec.provider, keys, "replaced.bin")).toMatchObject({ d: false, st: false, ps: replaced.length });
  });
});

describe("openDownload", () => {
  it("decrypts an ECS1 file read whole with ifMatch on its validator, exactly ps bytes", async () => {
    const keys = await subkeys();
    const plain = pattern(3 * DEFAULT_CHUNK_SIZE + 17);
    const rec = memory({ "f.bin": await encrypt(keys, plain) });
    const t = ticketOf({ p: "f.bin", d: true, ps: plain.length, v: "v-f.bin" });
    const { bytes, error } = await drain(await openDownload(rec.provider, keys, t));
    expect(error).toBeNull();
    expect(bytes).toEqual(plain);
    expect(rec.reads).toEqual([{ path: "f.bin", opts: { ifMatch: "v-f.bin" } }]);
  });

  it("a flipped byte in the second chunk: the body carries the first chunk's plaintext and then errors, short of Content-Length", async () => {
    const keys = await subkeys();
    const plain = pattern(DEFAULT_CHUNK_SIZE + 100);
    const bad = await encrypt(keys, plain);
    const at = HEADER_LENGTH + DEFAULT_CHUNK_SIZE + TAG_LENGTH + 5; // inside the second chunk
    bad[at] = bad[at]! ^ 0x01;
    const rec = memory({ "f.bin": bad });
    const t = ticketOf({ p: "f.bin", d: true, ps: plain.length, v: null });
    const { bytes, error } = await drain(await openDownload(rec.provider, keys, t));
    expect(error).toBeInstanceOf(IntegrityError);
    expect(bytes).toEqual(plain.subarray(0, DEFAULT_CHUNK_SIZE));
    expect(rec.reads).toEqual([{ path: "f.bin" }]); // no validator: no ifMatch
  });

  it("bytes after the last chunk error the body before its last piece: a complete-looking body is never sent", async () => {
    const keys = await subkeys();
    const plain = pattern(1000);
    const ecs1 = await encrypt(keys, plain);
    const trailing = new Uint8Array(ecs1.length + 3);
    trailing.set(ecs1);
    const rec = memory({ "f.bin": trailing });
    const { bytes, error } = await drain(await openDownload(rec.provider, keys, ticketOf({ p: "f.bin", d: true, ps: 1000, v: null })));
    expect(error).toBeInstanceOf(IntegrityError);
    expect(bytes.length).toBeLessThan(1000);
  });

  it("a plain file is sent as stored, exactly ps bytes: longer or shorter errors before the body looks complete", async () => {
    const keys = await subkeys();
    const stored = pattern(5000);
    const rec = memory({ "p.bin": stored });
    const exact = await drain(await openDownload(rec.provider, keys, ticketOf({ p: "p.bin", ps: 5000, s: 5000, v: null })));
    expect(exact.error).toBeNull();
    expect(exact.bytes).toEqual(stored);
    const grew = await drain(await openDownload(rec.provider, keys, ticketOf({ p: "p.bin", ps: 4000, s: 4000, v: null })));
    expect(grew.error).toBeInstanceOf(BodyLengthError);
    expect(grew.bytes.length).toBeLessThan(4000);
    const shrank = await drain(await openDownload(rec.provider, keys, ticketOf({ p: "p.bin", ps: 6000, s: 6000, v: null })));
    expect(shrank.error).toBeInstanceOf(BodyLengthError);
    expect(shrank.bytes.length).toBeLessThan(6000);
  });

  it("an exported download whose stream passes 1 GiB errors the body (the limit lowered through a parameter, not a real GiB)", async () => {
    const keys = await subkeys();
    const exported = pattern(1500);
    const rec = memory({ "Doc.docx": exported });
    const t = ticketOf({ p: "Doc.docx", s: 1200, ps: 1200, v: null, u: true });
    expect(MAX_DOWNLOAD_BYTES).toBe(1024 ** 3);
    // Within the limit: the provider's bytes as they come, whatever size the ticket estimated.
    const whole = await drain(await openDownload(rec.provider, keys, t));
    expect(whole.error).toBeNull();
    expect(whole.bytes).toEqual(exported);
    const cut = await drain(await openDownload(rec.provider, keys, t, 1000));
    expect(cut.error).toBeInstanceOf(BodyLengthError);
    expect(cut.bytes.length).toBeLessThanOrEqual(1000);
    expect(rec.reads).toEqual([{ path: "Doc.docx" }, { path: "Doc.docx" }]); // never with ifMatch
  });

  it("a read refused before the stream exists is thrown: nothing is returned", async () => {
    const keys = await subkeys();
    const rec = memory({});
    await expect(openDownload(rec.provider, keys, ticketOf({ p: "gone.bin" }))).rejects.toBeInstanceOf(NotFound);
  });
});

describe("whenDone", () => {
  const source = (pieces: number, failAt?: number) => {
    let n = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (n === failAt) return c.error(new Error("source broke"));
        if (n === pieces) return c.close();
        n++;
        c.enqueue(new Uint8Array(10).fill(n));
      },
      cancel() {
        cancelled = true;
      },
    });
    return { stream, cancelled: () => cancelled };
  };

  it("calls done exactly once when the body ends, errors or is cancelled", async () => {
    const calls = { end: 0, error: 0, cancel: 0 };
    const ended = await drain(whenDone(source(3).stream, async () => void calls.end++));
    expect(ended.error).toBeNull();
    expect(ended.bytes.length).toBe(30);
    expect(calls.end).toBe(1);

    const failed = await drain(whenDone(source(5, 2).stream, async () => void calls.error++));
    expect((failed.error as Error).message).toBe("source broke");
    expect(failed.bytes.length).toBe(20);
    expect(calls.error).toBe(1);

    const src = source(100);
    const reader = whenDone(src.stream, async () => void calls.cancel++).getReader();
    await reader.read();
    await reader.cancel("browser went away");
    await reader.cancel("again").catch(() => undefined);
    expect(src.cancelled()).toBe(true);
    expect(calls.cancel).toBe(1);
  });

  it("a done that fails does not fail the body", async () => {
    const { bytes, error } = await drain(
      whenDone(source(2).stream, async () => {
        throw new Error("close failed");
      }),
    );
    expect(error).toBeNull();
    expect(bytes.length).toBe(20);
  });
});

// ------------------------------------------------------------ previous versions (Plan 3D Task 6)

/** Records versions of `job` (as the transfer engine does), one run each. */
async function addVersions(
  job: Job,
  rows: { path: string; dstPath: string; at: number; reason?: VersionReason; size?: number }[],
): Promise<void> {
  await env.DB.batch(
    rows.map((r, i) =>
      insertVersionStmt(env.DB, {
        jobId: job.id,
        path: r.path,
        dstPath: r.dstPath,
        versionPath: versionPathFor(job, r.dstPath, r.at),
        size: r.size ?? 100,
        validator: null,
        reason: r.reason ?? "replaced",
        createdAt: r.at,
        runId: `t3d6-run-${r.at}-${i}`,
      }),
    ),
  );
}

describe("versionedName and stamps", () => {
  it("versionedName matches every row of test/vectors/versioned-name.json", () => {
    expect(vectors.length).toBe(16);
    for (const v of vectors as { name: string; stamp: string; out: string }[]) {
      expect(versionedName(v.name, v.stamp), v.name).toBe(v.out);
    }
  });

  it("parseStamp reads what versionStamp writes and refuses anything else", () => {
    const at = Date.UTC(2026, 10, 11, 9, 30, 0, 123);
    expect(versionStamp(at)).toBe("20261111T093000123Z");
    expect(parseStamp("20261111T093000123Z")).toBe(at);
    for (const bad of ["20260230T000000000Z", "20261111T240000000Z", "20261111T093000123", "2026111T093000123Z", "notes.txt", ""]) {
      expect(parseStamp(bad), bad).toBeNull();
    }
  });

  it("downloadName of a version is versionedName of the file's display name and the stamp", async () => {
    const keys = await subkeys();
    const enc = await encryptName(keys, "report.docx");
    expect(await downloadName(keys, { p: `backup/.ecs-versions/${enc}/20261111T093000123Z`, k: "version", st: false })).toBe(
      "report.20261111T093000123Z.docx",
    );
    // As stored (ruling A-M3): the file's stored name, never decrypted, with the stamp put in as for any version.
    expect(await downloadName(keys, { p: `backup/.ecs-versions/${enc}/20261111T093000123Z`, k: "version", st: true })).toBe(
      versionedName(enc, "20261111T093000123Z"),
    );
    expect(await downloadName(keys, { p: "b/.ecs-versions/notes.txt/20261111T093000123Z", k: "version", st: true })).toBe(
      "notes.20261111T093000123Z.txt",
    );
    expect(await downloadName(keys, { p: "b/.ecs-versions/sub/README/20261111T093000123Z", k: "version", st: false })).toBe(
      "README.20261111T093000123Z",
    );
  });
});

describe("versionsOf", () => {
  const T1 = Date.UTC(2026, 10, 1, 8, 0, 0, 1);
  const T2 = Date.UTC(2026, 10, 2, 8, 0, 0, 2);
  const T3 = Date.UTC(2026, 10, 3, 8, 0, 0, 3);
  const T4 = Date.UTC(2026, 10, 4, 8, 0, 0, 4);

  it("versions: rows with objects are present, a row whose object is gone is missing, an object without a row is unrecorded, a non-stamp file is ignored; a listing cut at its page budget leaves unseen rows unchecked", async () => {
    const keys = await subkeys();
    const job = await storedJob({ transform: "plain", kind: "migrate", dstPath: "backup" });
    await addVersions(job, [
      { path: "docs/a.txt", dstPath: "backup/docs/a.txt", at: T1, size: 11 },
      { path: "docs/a.txt", dstPath: "backup/docs/a.txt", at: T2, size: 22, reason: "deleted" },
      { path: "docs/other.txt", dstPath: "backup/docs/other.txt", at: T4 }, // another file's version
    ]);
    const folder = "backup/.ecs-versions/docs/a.txt";
    const at = (t: number) => `${folder}/${versionStamp(t)}`;
    const page1 = { entries: [fileEntry(at(T1), 11), fileEntry(`${folder}/notes.txt`, 5), dirEntry(at(T4))], cursor: "p2" };
    const page2 = { entries: [fileEntry(at(T3), 33), fileEntry(`${folder}/20261399T000000000Z`, 1)] };
    const rec = memory({}, { listPages: { [folder]: { "": page1, p2: page2 } } });
    expect(await versionsOf(rec.provider, env.DB, job, keys, "backup/docs/a.txt")).toEqual({
      versions: [
        { at: T3, stamp: versionStamp(T3), size: 33, reason: null, state: "unrecorded" },
        { at: T2, stamp: versionStamp(T2), size: 22, reason: "deleted", state: "missing" },
        { at: T1, stamp: versionStamp(T1), size: 11, reason: "replaced", state: "present" },
      ],
      incomplete: false,
    });
    expect(rec.lists).toEqual([undefined, "p2"]);

    // No versions folder at all: every row is missing.
    const none = memory({});
    expect((await versionsOf(none.provider, env.DB, job, keys, "backup/docs/a.txt")).versions.map((v) => v.state)).toEqual([
      "missing",
      "missing",
    ]);

    // Cut at the 3-page budget with a cursor still to follow: an unseen row is unchecked, never
    // missing, and objects past the cut are not listed.
    const long = memory(
      {},
      {
        listPages: {
          [folder]: {
            "": page1,
            p2: { ...page2, cursor: "p3" },
            p3: { entries: [], cursor: "p4" },
            p4: { entries: [fileEntry(at(T2), 22), fileEntry(at(T4 + 1), 44)] }, // past the budget
          },
        },
      },
    );
    expect(await versionsOf(long.provider, env.DB, job, keys, "backup/docs/a.txt")).toEqual({
      versions: [
        { at: T3, stamp: versionStamp(T3), size: 33, reason: null, state: "unrecorded" },
        { at: T2, stamp: versionStamp(T2), size: 22, reason: "deleted", state: "unchecked" },
        { at: T1, stamp: versionStamp(T1), size: 11, reason: "replaced", state: "present" },
      ],
      incomplete: true,
    });
    expect(long.lists).toEqual([undefined, "p2", "p3"]);
  });

  it("versions are looked up by the index path: on a decrypt job (plain destination, encrypted source) the rows are found", async () => {
    const keys = await subkeys();
    const job = await storedJob({ transform: "decrypt", kind: "migrate", encryptNames: true, dstPath: "restored" });
    const encSrc = await encryptPath(keys, "docs/a.txt");
    const dst = joinRel("restored", await (await pathMapper(job, keys)).toDst(encSrc));
    expect(dst).toBe("restored/docs/a.txt");
    await addVersions(job, [{ path: encSrc, dstPath: dst, at: T1, size: 7 }]);
    const folder = "restored/.ecs-versions/docs/a.txt";
    const rec = memory({}, { listPages: { [folder]: { "": { entries: [fileEntry(`${folder}/${versionStamp(T1)}`, 7)] } } } });
    expect(await versionsOf(rec.provider, env.DB, job, keys, dst)).toEqual({
      versions: [{ at: T1, stamp: versionStamp(T1), size: 7, reason: "replaced", state: "present" }],
      incomplete: false,
    });

    // An encrypt job with encrypted names: the index path is the plaintext, the folder the stored names.
    const enc = await storedJob({ transform: "encrypt", kind: "backup", encryptNames: true, dstPath: "vault" });
    const stored = joinRel("vault", await encryptPath(keys, "docs/a.txt"));
    await addVersions(enc, [{ path: "docs/a.txt", dstPath: stored, at: T2 }]);
    const encFolder = versionPathFor(enc, stored, T2).replace(/\/[^/]+$/, "");
    const encRec = memory({}, { listPages: { [encFolder]: { "": { entries: [fileEntry(versionPathFor(enc, stored, T2), 100)] } } } });
    expect((await versionsOf(encRec.provider, env.DB, enc, keys, stored)).versions.map((v) => [v.at, v.state])).toEqual([[T2, "present"]]);
  });

  it("two objects under one version stamp (reported duplicate by the listing) give the state duplicate and no download", async () => {
    const keys = await subkeys();
    const job = await storedJob({ transform: "plain", kind: "migrate", dstPath: "dup" });
    await addVersions(job, [{ path: "a.txt", dstPath: "dup/a.txt", at: T1, size: 9 }]);
    const folder = "dup/.ecs-versions/a.txt";
    const rec = memory(
      {},
      {
        listPages: {
          [folder]: {
            "": {
              entries: [],
              unsupported: [
                { path: `${folder}/${versionStamp(T1)}`, isDir: false, reason: "duplicate" },
                { path: `${folder}/${versionStamp(T1)}`, isDir: false, reason: "duplicate" },
                { path: `${folder}/${versionStamp(T3)}`, isDir: false, reason: "duplicate" },
                { path: `${folder}/${versionStamp(T2)}`, isDir: false, reason: "link" }, // not a duplicate: ignored
              ],
            },
          },
        },
      },
    );
    expect((await versionsOf(rec.provider, env.DB, job, keys, "dup/a.txt")).versions).toEqual([
      { at: T3, stamp: versionStamp(T3), size: 0, reason: null, state: "duplicate" },
      { at: T1, stamp: versionStamp(T1), size: 9, reason: "replaced", state: "duplicate" },
    ]);
  });

  it("a path the job could not have written → 400 invalid_path, before anything is listed", async () => {
    const keys = await subkeys();
    const job = await storedJob({ transform: "plain", kind: "migrate", dstPath: "backup" });
    const rec = memory({});
    for (const path of ["backup", "other/a.txt", "backup/.ecs-versions/a.txt", "Backup/a.txt"]) {
      await expect(versionsOf(rec.provider, env.DB, job, keys, path), path).rejects.toMatchObject({ status: 400, code: "invalid_path" });
    }
    expect(rec.lists).toEqual([]);
  });
});

// ------------------------------------------------ long names (plan 2026-12-04, Task 4: Browse)

/** A name of `bytes` UTF-8 bytes starting with `label` (ASCII). */
const longName = (label: string, bytes: number) => `${label}${"x".repeat(bytes - label.length)}`;
/** The stored form of one name on a storage whose name limit is 255: a group for a name over 131 bytes. */
const split255 = (keys: Subkeys, name: string) => encryptPath(keys, name, { splitOver: 255 });
const TEMP = ".ecs-tmp-0123abcd-0123456789abcdef";

interface Tree {
  provider: ReadOnlyProvider;
  /** Every folder listed, in the order asked. */
  listed: string[];
  /** The most list calls in flight at once. */
  mostInFlight: () => number;
}

/**
 * A read-only provider over a tree: `entries` (full paths) plus a folder entry for every folder
 * they imply. `list` answers a folder's children in one page (NotFound for no folder), after a
 * turn of the event loop so concurrent calls overlap, and records every call.
 */
function tree(entries: Entry[]): Tree {
  const all = new Map<string, Entry>();
  for (const e of entries) {
    const parts = e.path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (!all.has(dir)) all.set(dir, dirEntry(dir));
    }
    all.set(e.path, e);
  }
  const listed: string[] = [];
  let inFlight = 0;
  let most = 0;
  const provider: ReadOnlyProvider = {
    capabilities: CAPS,
    async list(dir) {
      listed.push(dir);
      inFlight++;
      most = Math.max(most, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (dir !== "" && all.get(dir)?.isDir !== true) throw new NotFound("tree list: no such folder");
        const prefix = dir === "" ? "" : `${dir}/`;
        return { entries: [...all.values()].filter((e) => e.path.startsWith(prefix) && !e.path.slice(prefix.length).includes("/")) };
      } finally {
        inFlight--;
      }
    },
    async stat(path) {
      return all.get(path) ?? null;
    },
    async read() {
      throw new NotFound("tree read: no bytes here");
    },
  };
  return { provider, listed, mostInFlight: () => most };
}

/** Every page of `dir` from the first, with the folders each page listed. */
async function allPages(t: Tree, keys: Subkeys | null, dir: string, pageSize = BROWSE_PAGE_SIZE) {
  const pages: { entries: Awaited<ReturnType<typeof listFolder>>["entries"]; next?: ListCursor; listed: string[] }[] = [];
  let cursor: ListCursor | undefined = { o: 0 };
  while (cursor !== undefined) {
    const before = t.listed.length;
    const page: Awaited<ReturnType<typeof listFolder>> = await listFolder(t.provider, keys, dir, cursor, pageSize);
    pages.push({ entries: page.entries, ...(page.next === undefined ? {} : { next: page.next }), listed: t.listed.slice(before) });
    cursor = page.next;
    expect(pages.length).toBeLessThan(10);
  }
  return pages;
}

describe("long names in Browse (plan 2026-12-04 Rulings 9 to 11)", () => {
  it("displayPath shows a long name stored in the split form as one segment whose stored holds the /; plain 0… and 1… folders, pieces with no last piece and the root's segments stay one segment each", async () => {
    const keys = await subkeys();
    const name = longName("Long report ", 140);
    const group = await split255(keys, name);
    const [piece, last] = group.split("/") as [string, string];
    expect(group.split("/")).toHaveLength(2);
    const x = await encryptName(keys, "x.txt");
    const stored = (s: string) => ({ stored: s, name: s, decrypted: false });

    expect(await displayPath(keys, `dir/${group}/${x}`)).toEqual([
      stored("dir"),
      { stored: group, name, decrypted: true },
      { stored: x, name: "x.txt", decrypted: true },
    ]);
    // The stored path comes back by joining the stored of each segment.
    expect((await displayPath(keys, `dir/${group}/${x}`)).map((s) => s.stored).join("/")).toBe(`dir/${group}/${x}`);
    expect(await displayPath(keys, "01-a/photos")).toEqual([stored("01-a"), stored("photos")]);
    expect(await displayPath(keys, `${piece}/.ecs-versions`)).toEqual([stored(piece), stored(".ecs-versions")]);

    // A path that ends in pieces (a piece folder being browsed): each piece as stored.
    const four = (await split255(keys, longName("Four pieces ", 250))).split("/");
    expect(four).toHaveLength(4);
    expect(await displayPath(keys, `b/${four.slice(0, 3).join("/")}`)).toEqual([stored("b"), ...four.slice(0, 3).map(stored)]);

    // The root's stored segments are one display segment each; grouping starts after them.
    expect(await displayPath(keys, `0a/1b/${group}/${x}`, SHOW_AS_IS, "0a/1b")).toEqual([
      stored("0a"),
      stored("1b"),
      { stored: group, name, decrypted: true },
      { stored: x, name: "x.txt", decrypted: true },
    ]);
    expect(await displayPath(keys, `${group}/${x}`, SHOW_AS_IS, group)).toEqual([
      stored(piece),
      stored(last),
      { stored: x, name: "x.txt", decrypted: true },
    ]);
    expect(await displayPath(keys, group, SHOW_AS_IS, group)).toEqual([stored(piece), stored(last)]);
    // The same path without that root: the group is one name.
    expect(await displayPath(keys, `${group}/${x}`)).toEqual([
      { stored: group, name, decrypted: true },
      { stored: x, name: "x.txt", decrypted: true },
    ]);
  });

  it("listFolder replaces each piece folder by what it holds, one list call per piece folder: long names by their real names; empty and temp-only piece folders left out; a stray or a name that does not decrypt keeps the folder shown as stored", async () => {
    const keys = await subkeys();
    const photos = await encryptName(keys, "Photos");
    const F = longName("File ", 140);
    const G = longName("Folder ", 145);
    const H = longName("Four ", 250);
    const U = longName("With temp ", 135);
    const S = longName("With stray ", 135);
    const [pF, lF] = (await split255(keys, F)).split("/") as [string, string];
    const [pG, lG] = (await split255(keys, G)).split("/") as [string, string];
    const h = (await split255(keys, H)).split("/");
    expect(h).toHaveLength(4);
    const [pE] = (await split255(keys, longName("Empty ", 140))).split("/") as [string];
    const [pT] = (await split255(keys, longName("Temp only ", 140))).split("/") as [string];
    const [pU, lU] = (await split255(keys, U)).split("/") as [string, string];
    const [pS, lS] = (await split255(keys, S)).split("/") as [string, string];
    const [pN, lN] = (await split255(await otherKeys(), longName("Other key ", 140))).split("/") as [string, string];
    const t = tree([
      fileEntry("d/alpha.txt", 5),
      dirEntry(`d/${photos}`),
      fileEntry(`d/${pF}/${lF}`, 10),
      dirEntry(`d/${pG}/${lG}`),
      fileEntry(`d/${pG}/${lG}/inside.txt`, 1),
      fileEntry(`d/${h.join("/")}`, 40),
      dirEntry(`d/${pE}`),
      fileEntry(`d/${pT}/${TEMP}`, 3),
      fileEntry(`d/${pU}/${lU}`, 11),
      fileEntry(`d/${pU}/${TEMP}`, 3),
      fileEntry(`d/${pS}/${lS}`, 12),
      fileEntry(`d/${pS}/stray.txt`, 2),
      fileEntry(`d/${pN}/${lN}`, 13),
    ]);
    const res = await listFolder(t.provider, keys, "d", { o: 0 }, BROWSE_PAGE_SIZE);
    expect(res.next).toBeUndefined();
    expect([...t.listed].sort()).toEqual(
      ["d", `d/${pF}`, `d/${pG}`, `d/${h[0]!}`, `d/${h.slice(0, 2).join("/")}`, `d/${h.slice(0, 3).join("/")}`, `d/${pE}`, `d/${pT}`, `d/${pU}`, `d/${pS}`, `d/${pN}`].sort(),
    );
    const view = (e: (typeof res.entries)[number]) => [e.name, e.storedName, e.path, e.isDir, e.size, e.mtime, e.nameDecrypted];
    const by = (storedName: string) => res.entries.filter((e) => e.storedName === storedName).map(view);
    const M = 1_700_000_000_000;
    expect(by(`${pF}/${lF}`)).toEqual([[F, `${pF}/${lF}`, `d/${pF}/${lF}`, false, 10, M, true]]);
    expect(by(`${pG}/${lG}`)).toEqual([[G, `${pG}/${lG}`, `d/${pG}/${lG}`, true, 0, null, true]]);
    expect(by(h.join("/"))).toEqual([[H, h.join("/"), `d/${h.join("/")}`, false, 40, M, true]]);
    expect(by(`${pU}/${lU}`)).toEqual([[U, `${pU}/${lU}`, `d/${pU}/${lU}`, false, 11, M, true]]);
    expect(by(`${pS}/${lS}`)).toEqual([[S, `${pS}/${lS}`, `d/${pS}/${lS}`, false, 12, M, true]]);
    expect(by(pS)).toEqual([[pS, pS, `d/${pS}`, true, 0, null, false]]);
    expect(by(pN)).toEqual([[pN, pN, `d/${pN}`, true, 0, null, false]]);
    for (const gone of [pE, pT, pU, pF, pG, h[0]!]) expect(by(gone), gone).toEqual([]);
    expect(by(photos)).toEqual([["Photos", photos, `d/${photos}`, true, 0, null, true]]);
    expect(by("alpha.txt")).toEqual([["alpha.txt", "alpha.txt", "d/alpha.txt", false, 5, M, false]]);
    expect(res.entries).toHaveLength(9);
    for (const e of res.entries) expect(e.reserved || e.exported).toBe(false);
    // Expanded names sit where their piece folder sorted: in the folders block, before every plain file.
    expect(res.entries.at(-1)!.name).toBe("alpha.txt");
  });

  it("a plain folder named 01-archive, one named 0 and 142 characters outside the alphabet, and a lone 1… folder cost no extra list call and are shown as today", async () => {
    const keys = await subkeys();
    const odd = `0${"9".repeat(142)}`;
    const t = tree([dirEntry("p/01-archive"), dirEntry(`p/${odd}`), dirEntry("p/1-docs"), fileEntry("p/notes.txt", 1)]);
    const res = await listFolder(t.provider, keys, "p", { o: 0 }, BROWSE_PAGE_SIZE);
    expect(t.listed).toEqual(["p"]);
    const rows = res.entries.map((e) => [e.name, e.storedName, e.path, e.isDir, e.nameDecrypted]);
    expect(rows).toHaveLength(4);
    expect(rows).toEqual(
      expect.arrayContaining([
        ["01-archive", "01-archive", "p/01-archive", true, false],
        [odd, odd, `p/${odd}`, true, false],
        ["1-docs", "1-docs", "p/1-docs", true, false],
        ["notes.txt", "notes.txt", "p/notes.txt", false, false],
      ]),
    );
  });

  it(`a page follows piece folders 4 at a time and starts no further ones once ${BROWSE_PIECE_LISTS} list calls are spent: 45 two-segment names → 40 then 5; 20 four-segment names → 16 (48 calls) then 4`, async () => {
    const keys = await subkeys();
    expect(BROWSE_PIECE_LISTS).toBe(40);
    for (const { count, bytes, segments, first, firstCalls } of [
      { count: 45, bytes: 135, segments: 2, first: 40, firstCalls: 40 },
      { count: 20, bytes: 250, segments: 4, first: 16, firstCalls: 48 },
    ]) {
      const names = Array.from({ length: count }, (_, i) => longName(`name ${String(i).padStart(2, "0")} `, bytes));
      const groups = await Promise.all(names.map((n) => split255(keys, n)));
      for (const g of groups) expect(g.split("/")).toHaveLength(segments);
      const t = tree(groups.map((g, i) => fileEntry(`many/${g}`, i + 1)));
      // The order of the piece folders as stored (the picker's order).
      const order = (await listFolder(tree(groups.map((g) => fileEntry(`many/${g}`))).provider, null, "many", { o: 0 }, BROWSE_PAGE_SIZE)).entries.map(
        (e) => e.storedName,
      );
      const pages = await allPages(t, keys, "many");
      expect(pages.map((p) => p.entries.length), `${count}`).toEqual([first, count - first]);
      expect(pages[0]!.next).toEqual({ o: first });
      expect(pages[1]!.next).toBeUndefined();
      // The folder itself, then the piece folders' calls.
      expect(pages.map((p) => p.listed.length)).toEqual([1 + firstCalls, 1 + (count - first) * (segments - 1)]);
      expect(pages.flatMap((p) => p.listed).filter((d) => d === "many")).toHaveLength(2);
      const shown = pages.flatMap((p) => p.entries);
      expect(shown.map((e) => e.storedName.split("/")[0])).toEqual(order);
      expect(new Set(shown.map((e) => e.name)).size).toBe(count);
      expect([...shown.map((e) => e.name)].sort()).toEqual([...names].sort());
      for (const e of shown) expect(e).toMatchObject({ nameDecrypted: true, isDir: false });
      expect(t.mostInFlight()).toBe(4);
    }
  });

  it("45 empty piece folders and nothing else: the first page has no entry and a cursor, the second no entry and none", async () => {
    const keys = await subkeys();
    const pieces = await Promise.all(
      Array.from({ length: 45 }, async (_, i) => (await split255(keys, longName(`empty ${i} `, 140))).split("/")[0]!),
    );
    const t = tree(pieces.map((p) => dirEntry(`e/${p}`)));
    const pages = await allPages(t, keys, "e");
    expect(pages.map((p) => [p.entries.length, p.next])).toEqual([
      [0, { o: 40 }],
      [0, undefined],
    ]);
    expect(pages.map((p) => p.listed.length)).toEqual([41, 6]);
  });

  it("listFolder of a piece folder decrypts its 1 child with the folder's pieces: storedName is the whole group and path ends with it", async () => {
    const keys = await subkeys();
    const F = longName("File ", 140);
    const H = longName("Four ", 250);
    const [pF, lF] = (await split255(keys, F)).split("/") as [string, string];
    const h = (await split255(keys, H)).split("/");
    const t = tree([fileEntry(`d/${pF}/${lF}`, 10), fileEntry(`d/${pF}/stray.txt`, 1), fileEntry(`d/${h.join("/")}`, 40)]);

    const inF = await listFolder(t.provider, keys, `d/${pF}`, { o: 0 }, BROWSE_PAGE_SIZE);
    expect(inF.entries.map((e) => [e.name, e.storedName, e.path, e.nameDecrypted])).toEqual([
      [F, `${pF}/${lF}`, `d/${pF}/${lF}`, true],
      ["stray.txt", "stray.txt", `d/${pF}/stray.txt`, false],
    ]);
    // Two levels down: its piece child is followed, the group starts in the listed folder.
    const at2 = await listFolder(t.provider, keys, `d/${h.slice(0, 2).join("/")}`, { o: 0 }, BROWSE_PAGE_SIZE);
    expect(at2.entries.map((e) => [e.name, e.storedName, e.path])).toEqual([[H, h.join("/"), `d/${h.join("/")}`]]);
    const at3 = await listFolder(t.provider, keys, `d/${h.slice(0, 3).join("/")}`, { o: 0 }, BROWSE_PAGE_SIZE);
    expect(at3.entries.map((e) => [e.name, e.storedName, e.path])).toEqual([[H, h.join("/"), `d/${h.join("/")}`]]);
  });

  it("the folder picker (subkeys null) makes no extra call and shows piece folders by their stored names", async () => {
    const keys = await subkeys();
    const [pF, lF] = (await split255(keys, longName("File ", 140))).split("/") as [string, string];
    const t = tree([fileEntry(`d/${pF}/${lF}`, 10), fileEntry("d/a.txt", 1)]);
    const res = await listFolder(t.provider, null, "d", { o: 0 }, BROWSE_PAGE_SIZE);
    expect(t.listed).toEqual(["d"]);
    expect(res.entries.map((e) => [e.name, e.storedName, e.path, e.isDir])).toEqual([
      [pF, pF, `d/${pF}`, true],
      ["a.txt", "a.txt", "d/a.txt", false],
    ]);
  });

  it("downloadName of a long-name file and of its version (…/<group>/<stamp>)", async () => {
    const keys = await subkeys();
    const F = `${longName("Long report ", 140)}.pdf`;
    const group = await split255(keys, F);
    const last = group.split("/").at(-1)!;
    const stamp = "20261111T093000123Z";
    expect(await downloadName(keys, { p: `backup/${group}`, k: "file", st: false })).toBe(F);
    expect(await downloadName(keys, { p: `backup/.ecs-versions/${group}/${stamp}`, k: "version", st: false })).toBe(versionedName(F, stamp));
    expect(versionedName(F, stamp)).toBe(`${F.slice(0, -4)}.${stamp}.pdf`);
    // As stored: the segments as they are, never grouped.
    expect(await downloadName(keys, { p: `backup/${group}`, k: "file", st: true })).toBe(last);
    expect(await downloadName(keys, { p: `backup/.ecs-versions/${group}/${stamp}`, k: "version", st: true })).toBe(versionedName(last, stamp));
  });

  it("indexPathsOf: one source path for an encrypt job's split path; a decrypt job's long names give the whole and the split candidates, short ones one; outside the job none", async () => {
    const keys = await subkeys();
    const caps = { maxNameBytes: 255, maxPathBytes: 4096 };
    const n132 = longName("a ", 132);
    const n600 = longName("b ", 600);
    const n300 = longName("c ", 300);

    const enc = jobFixture({ transform: "encrypt", encryptNames: true, dstPath: "backup" });
    const dst = joinRel("backup", await (await pathMapper(enc, keys, caps)).toDst(`docs/${n132}`));
    expect(dst.split("/")).toHaveLength(4); // backup, docs, a piece, the last piece
    expect(await indexPathsOf(enc, keys, dst)).toEqual([`docs/${n132}`]);

    const dec = jobFixture({ transform: "decrypt", encryptNames: true, dstPath: "restored" });
    expect(await indexPathsOf(dec, keys, `restored/docs/${n132}`)).toEqual([
      await encryptPath(keys, `docs/${n132}`),
      await encryptPath(keys, `docs/${n132}`, { splitOver: 255 }),
    ]);
    // A name of 600 bytes is over both limits: its split form is the same at 255 and at 1,000.
    expect(await encryptPath(keys, n600, { splitOver: 255 })).toBe(await encryptPath(keys, n600, { splitOver: 1000 }));
    expect(await indexPathsOf(dec, keys, `restored/${n600}`)).toEqual([
      await encryptPath(keys, n600),
      await encryptPath(keys, n600, { splitOver: 255 }),
    ]);
    // One name between the limits and one over both: three candidates, one per known limit and none.
    expect(KNOWN_NAME_LIMITS).toEqual([255, 1000]);
    expect(await indexPathsOf(dec, keys, `restored/${n300}/${n600}`)).toEqual([
      await encryptPath(keys, `${n300}/${n600}`),
      await encryptPath(keys, `${n300}/${n600}`, { splitOver: 255 }),
      await encryptPath(keys, `${n300}/${n600}`, { splitOver: 1000 }),
    ]);
    expect(await indexPathsOf(dec, keys, "restored/docs/a.txt")).toEqual([await encryptPath(keys, "docs/a.txt")]);
    for (const outside of ["restored", "other/a.txt", "restored/.ecs-versions/a.txt/20261111T093000123Z"]) {
      expect(await indexPathsOf(dec, keys, outside), outside).toEqual([]);
    }
  });

  it("a decrypt job whose source folder ends in a whole group (a restored long-name folder): the candidates are the paths below it, with nothing of srcPath in them, and hold the index path a run writes (Ruling 20)", async () => {
    const keys = await subkeys();
    const folder = await split255(keys, longName("Long folder ", 140));
    expect(folder.split("/")).toHaveLength(2);
    const job = jobFixture({ transform: "decrypt", encryptNames: true, srcPath: `vault/${folder}`, dstPath: "restored" });
    const mapper = await pathMapper(job, keys);
    const short = await encryptPath(keys, "a.txt");
    const long = await split255(keys, longName("Long file ", 140));
    // What a run indexes: the stored source path relative to job.srcPath; what it writes: toDst of it.
    for (const rel of [short, long]) {
      const dst = joinRel(job.dstPath, await mapper.toDst(rel));
      const candidates = await indexPathsOf(job, keys, dst);
      expect(candidates).toContain(rel);
      for (const c of candidates) for (const s of folder.split("/")) expect(c.split("/")).not.toContain(s);
    }
    expect(await indexPathsOf(job, keys, joinRel(job.dstPath, await mapper.toDst(short)))).toEqual([short]);
  });

  it("versionsOf finds a long-name file's versions: an encrypt job's versions folder holds the group; a decrypt job's rows under the split source path and under the whole one are both found, merged by time", async () => {
    const T1 = Date.UTC(2026, 10, 1, 8, 0, 0, 1);
    const T2 = Date.UTC(2026, 10, 2, 8, 0, 0, 2);
    const T3 = Date.UTC(2026, 10, 3, 8, 0, 0, 3);
    const keys = await subkeys();
    const F = longName("Long ", 140);

    const enc = await storedJob({ transform: "encrypt", kind: "backup", encryptNames: true, dstPath: "lvault" });
    const stored = joinRel("lvault", await encryptPath(keys, `docs/${F}`, { splitOver: 255 }));
    expect(stored.split("/")).toHaveLength(4);
    await addVersions(enc, [{ path: `docs/${F}`, dstPath: stored, at: T2 }]);
    const encFolder = versionPathFor(enc, stored, T2).replace(/\/[^/]+$/, "");
    expect(encFolder).toBe(`lvault/.ecs-versions/${stored.slice("lvault/".length)}`);
    const encRec = memory({}, { listPages: { [encFolder]: { "": { entries: [fileEntry(versionPathFor(enc, stored, T2), 100)] } } } });
    expect((await versionsOf(encRec.provider, env.DB, enc, keys, stored)).versions.map((v) => [v.at, v.reason, v.state])).toEqual([
      [T2, "replaced", "present"],
    ]);

    const splitSrc = await encryptPath(keys, `docs/${F}`, { splitOver: 255 });
    const wholeSrc = await encryptPath(keys, `docs/${F}`);
    const dst = `lrestored/docs/${F}`;
    const folder = `lrestored/.ecs-versions/docs/${F}`;
    const listing = (at: number[]) =>
      memory({}, { listPages: { [folder]: { "": { entries: at.map((t) => fileEntry(`${folder}/${versionStamp(t)}`, 7)) } } } }).provider;

    const underSplit = await storedJob({ transform: "decrypt", kind: "migrate", encryptNames: true, dstPath: "lrestored" });
    await addVersions(underSplit, [{ path: splitSrc, dstPath: dst, at: T1, size: 7 }]);
    expect((await versionsOf(listing([T1]), env.DB, underSplit, keys, dst)).versions.map((v) => [v.at, v.reason, v.state])).toEqual([
      [T1, "replaced", "present"],
    ]);

    const underWhole = await storedJob({ transform: "decrypt", kind: "migrate", encryptNames: true, dstPath: "lrestored" });
    await addVersions(underWhole, [
      { path: wholeSrc, dstPath: dst, at: T1, size: 7 },
      { path: splitSrc, dstPath: dst, at: T3, size: 7, reason: "deleted" },
    ]);
    expect((await versionsOf(listing([T1, T3]), env.DB, underWhole, keys, dst)).versions.map((v) => [v.at, v.reason, v.state])).toEqual([
      [T3, "deleted", "present"],
      [T1, "replaced", "present"],
    ]);
  });

  // ---- fix round 1: one piece folder spends at most BROWSE_PIECE_DEPTH list requests

  /** A folder name of the piece shape ("0" + 142 alphabet characters) that is no real name: `fill` then `i` in letters. */
  const fakePiece = (fill: string, i: number) =>
    `0${fill.repeat(139)}${[...String(i).padStart(3, "0")].map((d) => "abcdefghij"[Number(d)]).join("")}`;
  /** The folders listed at or below `dir`. */
  const under = (t: Tree, dir: string) => t.listed.filter((d) => d === dir || d.startsWith(`${dir}/`));

  it("a piece folder holding 30 piece-shaped folders, or a two-level branching tree of them, spends at most 16 list calls and is shown as stored; a real long name beside it is shown as before", async () => {
    const keys = await subkeys();
    expect(BROWSE_PIECE_DEPTH).toBe(16);
    const F = longName("Real ", 140);
    const [pF, lF] = (await split255(keys, F)).split("/") as [string, string];
    const wide = fakePiece("b", 0);
    const branch = fakePiece("c", 0);
    const t = tree([
      fileEntry(`w/${pF}/${lF}`, 10),
      ...Array.from({ length: 30 }, (_, i) => dirEntry(`w/${wide}/${fakePiece("d", i)}`)),
      ...Array.from({ length: 25 }, (_, i) => dirEntry(`w/${branch}/${fakePiece("e", Math.floor(i / 5))}/${fakePiece("f", i)}`)),
    ]);
    const res = await listFolder(t.provider, keys, "w", { o: 0 }, BROWSE_PAGE_SIZE);
    // Uncapped: 1 + 30 for the wide one, 1 + 5 + 25 for the branching one.
    expect(under(t, `w/${wide}`)).toHaveLength(16);
    expect(under(t, `w/${branch}`)).toHaveLength(16);
    expect(t.listed).toHaveLength(1 + 1 + 16 + 16);
    expect(res.next).toBeUndefined();
    expect(res.entries.map((e) => [e.name, e.storedName, e.path, e.isDir, e.nameDecrypted])).toEqual(
      expect.arrayContaining([
        [F, `${pF}/${lF}`, `w/${pF}/${lF}`, false, true],
        [wide, wide, `w/${wide}`, true, false],
        [branch, branch, `w/${branch}`, true, false],
      ]),
    );
    expect(res.entries).toHaveLength(3);
  });

  it(`whatever the storage holds, a page makes at most ${BROWSE_PIECE_LISTS} - 1 + 4 × 16 = 103 piece-folder list calls`, async () => {
    const keys = await subkeys();
    const bound = BROWSE_PIECE_LISTS - 1 + BROWSE_PIECE_CONCURRENCY * BROWSE_PIECE_DEPTH;
    expect(bound).toBe(103);
    // In stored order: 35 empty piece folders (1 call each), one straight chain of 4 empty levels
    // (4 calls), so 39 are spent after nine rounds; then five folders of 30 piece folders each.
    const chain = [1, 2, 3, 4].map((i) => fakePiece("b", i));
    const wide = Array.from({ length: 5 }, (_, i) => fakePiece("c", i));
    const t = tree([
      ...Array.from({ length: 35 }, (_, i) => dirEntry(`h/${fakePiece("a", i)}`)),
      dirEntry(`h/${chain.join("/")}`),
      ...wide.flatMap((w) => Array.from({ length: 30 }, (_, i) => dirEntry(`h/${w}/${fakePiece("d", i)}`))),
    ]);
    const pages = await allPages(t, keys, "h");
    expect(pages[0]!.listed).toHaveLength(1 + bound);
    expect(pages[0]!.next).toEqual({ o: 40 });
    expect(pages[0]!.entries.map((e) => e.storedName)).toEqual(wide.slice(0, 4));
    expect(pages[1]!.entries.map((e) => e.storedName)).toEqual(wide.slice(4));
    expect(pages[1]!.listed).toHaveLength(1 + 16);
    expect(pages).toHaveLength(2);
  });

  it("a chain deeper than 16 levels is shown as stored after 16 calls; one of exactly 16 empty levels is left out", async () => {
    const keys = await subkeys();
    const deep = Array.from({ length: 17 }, (_, i) => fakePiece("a", i));
    const exact = Array.from({ length: 16 }, (_, i) => fakePiece("b", i));
    const t = tree([dirEntry(`z/${deep.join("/")}`), dirEntry(`z/${exact.join("/")}`)]);
    const res = await listFolder(t.provider, keys, "z", { o: 0 }, BROWSE_PAGE_SIZE);
    expect(under(t, `z/${deep[0]}`)).toHaveLength(16);
    expect(under(t, `z/${exact[0]}`)).toHaveLength(16);
    expect(res.entries.map((e) => [e.storedName, e.path, e.isDir])).toEqual([[deep[0], `z/${deep[0]}`, true]]);
  });

  it("a piece folder whose first listing page has a cursor, or reports an unsupported name, is also shown as stored", async () => {
    const keys = await subkeys();
    const paged = fakePiece("a", 1);
    const odd = fakePiece("a", 2);
    const rec = memory(
      {},
      {
        listPages: {
          u: { "": { entries: [dirEntry(`u/${paged}`), dirEntry(`u/${odd}`)] } },
          [`u/${paged}`]: { "": { entries: [], cursor: "more" } },
          [`u/${odd}`]: { "": { entries: [], unsupported: [{ path: `u/${odd}/link`, isDir: false, reason: "link" }] } },
        },
      },
    );
    const res = await listFolder(rec.provider, keys, "u", { o: 0 }, BROWSE_PAGE_SIZE);
    expect(res.entries.map((e) => [e.storedName, e.isDir, e.nameDecrypted])).toEqual([
      [paged, true, false],
      [odd, true, false],
    ]);
    expect(rec.lists).toEqual([undefined, undefined, undefined]);
  });

  it("a piece folder the storage refuses to list for good is shown as stored and the rest of the page is listed; a retryable error, an expired login or a connect failure still fails the page", async () => {
    const keys = await subkeys();
    const F = longName("Beside ", 140);
    const [pF, lF] = (await split255(keys, F)).split("/") as [string, string];
    const refused = fakePiece("a", 7);
    const t = tree([fileEntry(`r/${pF}/${lF}`, 10), dirEntry(`r/${refused}`), fileEntry("r/plain.txt", 2)]);
    /** The tree, except that listing the refused piece folder throws `err`. */
    const failing = (err: Error): ReadOnlyProvider => ({
      ...t.provider,
      async list(dir, cursor) {
        if (dir === `r/${refused}`) throw err;
        return t.provider.list(dir, cursor);
      },
    });

    for (const err of [new Fatal("tree list: refused", { status: 400 }), new Fatal("tree list: no code")]) {
      const res = await listFolder(failing(err), keys, "r", { o: 0 }, BROWSE_PAGE_SIZE);
      expect(res.next).toBeUndefined();
      expect(res.entries.map((e) => [e.name, e.storedName, e.path, e.isDir, e.nameDecrypted])).toEqual(
        expect.arrayContaining([
          [F, `${pF}/${lF}`, `r/${pF}/${lF}`, false, true],
          [refused, refused, `r/${refused}`, true, false],
          ["plain.txt", "plain.txt", "r/plain.txt", false, false],
        ]),
      );
      expect(res.entries).toHaveLength(3);
    }

    const passedOn = [
      new Transient("tree list: 503", { status: 503 }),
      new AuthExpired("tree list: 401", { status: 401 }),
      connectFatal("HostKeyMismatch", "tree list: connect"),
      new TypeError("a bug, not a provider answer"),
    ];
    for (const err of passedOn) {
      await expect(listFolder(failing(err), keys, "r", { o: 0 }, BROWSE_PAGE_SIZE), err.name).rejects.toBe(err);
    }
  });
});
