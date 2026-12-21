// The provider contract: one describe block every adapter (S3 in Task 6, WebDAV in Task 7)
// runs against its fake server. It only uses the Provider interface, so it says nothing
// about how an adapter talks to its server — only what the engine may rely on.
import { beforeEach, describe, expect, it } from "vitest";
import { MAX_UPLOAD_CARRY_BYTES } from "../../../src/engine/transfer-parts.js";
import { NotFound, type Entry, type PartReceipt, type Provider, type UploadSession } from "../../../src/providers/types.js";

export interface ContractOptions {
  /** Restore the backing server to an empty state (called before every case). */
  reset(): Promise<void>;
  /** Run the multipart cases (the adapter's capabilities must say multipartUpload: true). */
  multipart: boolean;
  /** Run the server-side `copy` cases (false for adapters that move instead, e.g. WebDAV). */
  copy: boolean;
  /**
   * Number of in-progress multipart uploads on the backing server, e.g. from the fake's
   * `GET /__dump` (`uploads.length`). Required when `multipart` is true.
   */
  pendingUploads?: () => Promise<number>;
  /**
   * The adapter declares `restrictedNames` (Windows-style name rules, OneDrive): the odd-names
   * case then leaves out the names with `?` and `<`. Default false.
   */
  restrictedNames?: boolean;
  /** Part size of the multipart case whose parts are never aligned (default 5 MiB). */
  partSize?: number;
  /**
   * The storage has no call to drop an upload session; it ends by itself (Dropbox, whose sessions
   * last 7 days; plan R14). The abort case then asserts only that `abortUpload` resolves and that
   * nothing is at the path; `pendingUploads` still proves that a finish consumes the session.
   */
  abortKeepsSession?: true;
}

const MiB = 1024 * 1024;

/** Deterministic bytes (an LCG), so a mismatch shows where it happened. */
export function testBytes(n: number, seed = 1): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

export function streamOf(bytes: Uint8Array, chunk = 64 * 1024): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + chunk));
      offset += chunk;
    },
  });
}

export async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Compare without handing vitest megabytes to diff. */
function expectSameBytes(actual: Uint8Array, expected: Uint8Array): void {
  expect(actual.length).toBe(expected.length);
  let first = -1;
  for (let i = 0; i < actual.length; i++) {
    if (actual[i] !== expected[i]) {
      first = i;
      break;
    }
  }
  expect(first, "index of the first differing byte").toBe(-1);
}

async function listAll(p: Provider, dir: string): Promise<{ entries: Entry[]; pages: number }> {
  const entries: Entry[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await p.list(dir, cursor);
    entries.push(...page.entries);
    cursor = page.cursor;
    pages++;
    if (pages > 10_000) throw new Error("list did not terminate");
  } while (cursor !== undefined);
  return { entries, pages };
}

async function inBatches<T>(items: T[], size: number, fn: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += size) await Promise.all(items.slice(i, i + size).map(fn));
}

async function put(p: Provider, path: string, bytes: Uint8Array): Promise<void> {
  await p.write(path, streamOf(bytes), bytes.length);
}

/** Names an adapter with `restrictedNames` refuses (the engine fails them before any request). */
const RESTRICTED_ODD = new Set(["que?ry.txt", "less<than.txt"]);

const ODD_NAMES = [
  "with space.txt",
  "per%cent.txt",
  "ha#sh.txt",
  "que?ry.txt",
  "ünïcödé 🚀.txt",
  "plus+sign.txt",
  "amp&ersand.txt",
  "less<than.txt",
  "it's.txt",
];

/**
 * Uploads `parts` in order as the engine does: the session and the receipts go through JSON (they
 * are persisted between Workflow steps), and each part's `carry` (bytes the adapter has not sent
 * yet) is handed to the next uploadPart and the last one to finishUpload. Returns the receipts.
 */
async function uploadInParts(p: Provider, path: string, parts: Uint8Array[], partSize: number): Promise<PartReceipt[]> {
  const total = parts.reduce((n, x) => n + x.length, 0);
  // The hint the engine always passes: every part but the last is `partSize` bytes.
  const s = await p.beginUpload(path, { partSize, totalSize: total });
  expect(s.path).toBe(path);
  const session = JSON.parse(JSON.stringify(s)) as UploadSession;
  const receipts: PartReceipt[] = [];
  let carry: Uint8Array | undefined;
  for (const [i, part] of parts.entries()) {
    const { carry: left, ...receipt } = await p.uploadPart(session, i + 1, streamOf(part), part.length, carry);
    if (left !== undefined) expect(left.length).toBeLessThanOrEqual(p.capabilities.uploadCarryBytes);
    receipts.push(receipt);
    carry = left === undefined || left.length === 0 ? undefined : left.slice(); // persisted, then handed back
  }
  expect(receipts.map((r) => r.partNumber)).toEqual(parts.map((_, i) => i + 1));
  await p.finishUpload(session, JSON.parse(JSON.stringify(receipts)) as PartReceipt[], carry);
  return receipts;
}

function joined(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const part of parts) {
    out.set(part, o);
    o += part.length;
  }
  return out;
}

export function providerContract(name: string, make: () => Provider, opts: ContractOptions): void {
  const oddNames = opts.restrictedNames ? ODD_NAMES.filter((n) => !RESTRICTED_ODD.has(n)) : ODD_NAMES;
  describe(`provider contract: ${name}`, () => {
    let p: Provider;
    beforeEach(async () => {
      await opts.reset();
      p = make();
    });

    it("declares sane capabilities and connects", async () => {
      const c = p.capabilities;
      expect(c.multipartUpload).toBe(opts.multipart);
      expect(c.maxNameBytes).toBeGreaterThan(0);
      expect(c.maxPathBytes).toBeGreaterThanOrEqual(c.maxNameBytes);
      expect(c.maxSingleUpload).toBeGreaterThan(0);
      if (c.multipartUpload) {
        expect(c.minPartSize).toBeGreaterThan(0);
        expect(c.maxParts).toBeGreaterThanOrEqual(3);
      }
      expect(Number.isSafeInteger(c.uploadCarryBytes) && c.uploadCarryBytes >= 0).toBe(true);
      // The engine refuses to begin an upload on a destination that declares more.
      expect(c.uploadCarryBytes).toBeLessThanOrEqual(MAX_UPLOAD_CARRY_BYTES);
      expect(typeof c.secretSession).toBe("boolean");
      expect(c.restrictedNames).toBe(opts.restrictedNames ?? false);
      // A working connection may carry a note (SFTP); never a detail.
      const test = await p.testConnection();
      expect(test).toMatchObject({ ok: true });
      expect(test).not.toHaveProperty("detail");
      // Every run's access check: resolves on a working connection, with nothing to answer.
      await expect(p.checkAccess()).resolves.toBeUndefined();
    });

    for (const size of [0, 1, MiB + 3]) {
      it(`write + stat + read round-trips ${size} bytes`, async () => {
        const data = testBytes(size, size + 1);
        await p.mkdirs("rt");
        await put(p, `rt/file-${size}.bin`, data);
        const st = await p.stat(`rt/file-${size}.bin`);
        expect(st).not.toBeNull();
        expect(st).toMatchObject({ path: `rt/file-${size}.bin`, size, isDir: false });
        expect(st!.mtime === null || Number.isFinite(st!.mtime)).toBe(true);
        expectSameBytes(await collect(await p.read(`rt/file-${size}.bin`)), data);
      });
    }

    it("write replaces an existing file", async () => {
      await put(p, "replace.bin", testBytes(100, 1));
      const next = testBytes(50, 2);
      await put(p, "replace.bin", next);
      expect((await p.stat("replace.bin"))?.size).toBe(50);
      expectSameBytes(await collect(await p.read("replace.bin")), next);
    });

    it("range read [5, 1000) returns exactly those bytes", async () => {
      const data = testBytes(4096, 7);
      await put(p, "range.bin", data);
      const got = await collect(await p.read("range.bin", { start: 5, end: 1000 }));
      expectSameBytes(got, data.subarray(5, 1000));
      const tail = await collect(await p.read("range.bin", { start: 4000, end: 4096 }));
      expectSameBytes(tail, data.subarray(4000));
    });

    it(
      "list pages through 2,503 entries, one level deep, without duplicates",
      async () => {
        await p.mkdirs("big");
        const files = Array.from({ length: 2500 }, (_, i) => `big/f${String(i).padStart(4, "0")}`);
        await inBatches(files, 6, (f) => put(p, f, testBytes(1, f.length)));
        for (const d of ["big/d0", "big/d1", "big/d2"]) {
          await p.mkdirs(d);
          await put(p, `${d}/nested.txt`, testBytes(3));
        }
        const { entries } = await listAll(p, "big");
        const paths = entries.map((e) => e.path);
        expect(new Set(paths).size).toBe(paths.length);
        expect(paths).toHaveLength(2503);
        const dirs = entries.filter((e) => e.isDir).map((e) => e.path).sort();
        expect(dirs).toEqual(["big/d0", "big/d1", "big/d2"]);
        const sample = entries.find((e) => e.path === "big/f1234");
        expect(sample).toMatchObject({ size: 1, isDir: false });
        expect(paths.some((x) => x.includes("nested"))).toBe(false);
      },
      120_000,
    );

    it("list of an empty directory is empty, not an error", async () => {
      await p.mkdirs("empty");
      expect((await listAll(p, "empty")).entries).toEqual([]);
    });

    it("lists the root with dir \"\"", async () => {
      await put(p, "top.txt", testBytes(2));
      await p.mkdirs("topdir");
      await put(p, "topdir/x", testBytes(1));
      const { entries } = await listAll(p, "");
      expect(entries.map((e) => [e.path, e.isDir]).sort()).toEqual([
        ["top.txt", false],
        ["topdir", true],
      ]);
    });

    it("mkdirs creates nested directories and is idempotent", async () => {
      await p.mkdirs("m/a/b/c");
      await p.mkdirs("m/a/b/c");
      await p.mkdirs("m/a");
      await put(p, "m/a/b/c/file.txt", testBytes(4));
      const level = await listAll(p, "m/a/b");
      expect(level.entries.map((e) => [e.path, e.isDir])).toEqual([["m/a/b/c", true]]);
      expectSameBytes(await collect(await p.read("m/a/b/c/file.txt")), testBytes(4));
    });

    it("move replaces the target and removes the source", async () => {
      const src = testBytes(300, 3);
      await put(p, "mv-src.bin", src);
      await put(p, "mv-dst.bin", testBytes(10, 4));
      await p.move("mv-src.bin", "mv-dst.bin");
      expect(await p.stat("mv-src.bin")).toBeNull();
      expect((await p.stat("mv-dst.bin"))?.size).toBe(300);
      expectSameBytes(await collect(await p.read("mv-dst.bin")), src);
    });

    if (opts.copy) {
      it("copy leaves the source, creates the target with the same bytes, and replaces an existing target", async () => {
        const src = testBytes(300, 5);
        await p.mkdirs("cp");
        await put(p, "cp/src.bin", src);
        await put(p, "cp/dst.bin", testBytes(10, 6));
        await p.copy("cp/src.bin", "cp/dst.bin");
        expect((await p.stat("cp/src.bin"))?.size).toBe(300);
        expectSameBytes(await collect(await p.read("cp/src.bin")), src);
        expect((await p.stat("cp/dst.bin"))?.size).toBe(300);
        expectSameBytes(await collect(await p.read("cp/dst.bin")), src);
        // A target that did not exist, in another folder; `known` from a stat the caller made.
        const st = await p.stat("cp/src.bin");
        await p.mkdirs("cp/sub");
        await p.copy("cp/src.bin", "cp/sub/new.bin", { size: st!.size, validator: st!.validator });
        expectSameBytes(await collect(await p.read("cp/sub/new.bin")), src);
        expectSameBytes(await collect(await p.read("cp/src.bin")), src);
      });

      it("copy of a missing source → NotFound", async () => {
        await expect(p.copy("cp/missing.bin", "cp/target.bin")).rejects.toBeInstanceOf(NotFound);
        expect(await p.stat("cp/target.bin")).toBeNull();
      });
    }

    it("delete then stat → null", async () => {
      await put(p, "gone.txt", testBytes(5));
      await p.delete("gone.txt");
      expect(await p.stat("gone.txt")).toBeNull();
    });

    it("stat of a missing path → null; read of a missing path → NotFound", async () => {
      expect(await p.stat("missing/nothing.bin")).toBeNull();
      await expect(p.read("missing/nothing.bin")).rejects.toBeInstanceOf(NotFound);
    });

    it(`names with spaces, %, #, ${opts.restrictedNames ? "" : "?, "}unicode, +, &, ${opts.restrictedNames ? "" : "< "}and ' round-trip through write, list and read`, async () => {
      await p.mkdirs("odd");
      for (const [i, n] of oddNames.entries()) await put(p, `odd/${n}`, testBytes(i + 1, i + 10));
      const { entries } = await listAll(p, "odd");
      expect(entries.map((e) => e.path).sort()).toEqual(oddNames.map((n) => `odd/${n}`).sort());
      for (const [i, n] of oddNames.entries()) {
        expect((await p.stat(`odd/${n}`))?.size).toBe(i + 1);
        expectSameBytes(await collect(await p.read(`odd/${n}`)), testBytes(i + 1, i + 10));
      }
    });

    it("close() can be called twice and the provider works again afterwards", async (ctx) => {
      if (p.close === undefined) ctx.skip(); // only providers that hold something open have close
      await p.mkdirs("close");
      await put(p, "close/before.txt", testBytes(7, 41));
      await p.close!();
      await p.close!(); // safe to call twice, never throws
      expectSameBytes(await collect(await p.read("close/before.txt")), testBytes(7, 41));
      await put(p, "close/after.txt", testBytes(9, 42));
      expect((await p.stat("close/after.txt"))?.size).toBe(9);
      await p.close!();
    });

    if (opts.multipart) {
      // Parts are all minPartSize except a shorter last one: valid whether or not the provider
      // requires fixed part sizes (fixedPartSize), and the shape the engine always produces.
      it(
        "multipart: three parts round-trip",
        async () => {
          const size = p.capabilities.minPartSize;
          const parts = [testBytes(size, 21), testBytes(size, 22), testBytes(Math.max(1, size >> 1), 23)];
          await uploadInParts(p, "mp/joined.bin", parts, size);
          const all = joined(parts);
          expect((await p.stat("mp/joined.bin"))?.size).toBe(all.length);
          expectSameBytes(await collect(await p.read("mp/joined.bin")), all);
          if (opts.pendingUploads) expect(await opts.pendingUploads()).toBe(0);
        },
        120_000,
      );

      // An encrypt part is m × (1 MiB + 16) bytes: never a multiple of 256 KiB (Drive) or 320 KiB
      // (Graph). An adapter with resumable sessions must carry the unaligned rest across parts.
      it(
        "multipart: three parts of partSize + 16 bytes (never aligned) round-trip, the carry handed along",
        async () => {
          const size = (opts.partSize ?? 5 * MiB) + 16;
          const parts = [testBytes(size, 24), testBytes(size, 25), testBytes(size, 26)];
          await uploadInParts(p, "mp/unaligned.bin", parts, size);
          const all = joined(parts);
          expect((await p.stat("mp/unaligned.bin"))?.size).toBe(all.length);
          expectSameBytes(await collect(await p.read("mp/unaligned.bin")), all);
          if (opts.pendingUploads) expect(await opts.pendingUploads()).toBe(0);
        },
        120_000,
      );

      const abortTitle =
        opts.abortKeepsSession === true
          ? "multipart: abortUpload resolves and leaves nothing at the path (the storage drops the session itself)"
          : "multipart: abortUpload leaves no upload behind";
      it(abortTitle, async () => {
        if (!opts.pendingUploads) throw new Error("providerContract: multipart needs opts.pendingUploads");
        const size = p.capabilities.minPartSize;
        const s = await p.beginUpload("mp/aborted.bin", { partSize: size, totalSize: size + 1 });
        await p.uploadPart(s, 1, streamOf(testBytes(size, 31)), size);
        expect(await opts.pendingUploads()).toBe(1);
        await p.abortUpload(s);
        if (opts.abortKeepsSession !== true) expect(await opts.pendingUploads()).toBe(0);
        expect(await p.stat("mp/aborted.bin")).toBeNull();
      }, 120_000);
    }
  });
}
