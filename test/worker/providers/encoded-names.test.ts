// withEncodedNames (name encoding, Task 5): a provider seen through a name codec. Against an
// in-memory fake that records every call, with OneDrive's codec: each path argument reaches the
// inner provider in native form, each path it answers comes back standard, an upload session
// carries the standard path out and the native path in, and the rest is forwarded.
import { describe, expect, it } from "vitest";
import { withEncodedNames } from "../../../src/providers/encoded-names.js";
import { NAME_CODECS } from "../../../src/providers/name-codec.js";
import { sided } from "../../../src/providers/side.js";
import type {
  Capabilities,
  Entry,
  ListPage,
  PartReceipt,
  PartResult,
  PlaceOptions,
  Provider,
  ReadOptions,
  UploadHint,
  UploadSession,
} from "../../../src/providers/types.js";

const codec = NAME_CODECS.onedrive;

const INNER_CAPS: Capabilities = {
  rangeRead: true,
  multipartUpload: true,
  fixedPartSize: false,
  minPartSize: 327_680,
  maxParts: 10_000,
  maxSingleUpload: 5 * 1024 ** 3,
  maxRequestBody: Number.MAX_SAFE_INTEGER,
  maxNameBytes: 255,
  maxPathBytes: 400,
  atomicMove: false,
  backslashInNames: false,
  caseSensitiveNames: false,
  uploadCarryBytes: 327_680,
  secretSession: true,
  restrictedNames: true,
  scanConcurrency: 6,
  smallReads: 4,
  smallWrites: 4,
};

const OVERRIDE = { restrictedNames: false, backslashInNames: true } as const;

type Call = [method: string, ...args: unknown[]];

/** A provider that records each call and its arguments; its methods use `this`. */
class Recording implements Provider {
  readonly capabilities = INNER_CAPS;
  readonly calls: Call[] = [];
  closes = 0;
  /** What `list` answers. */
  page: ListPage = { entries: [] };

  async testConnection() {
    this.calls.push(["testConnection"]);
    return { ok: true as const, note: "inner note" };
  }
  async checkAccess(): Promise<void> {
    this.calls.push(["checkAccess"]);
  }
  async list(dir: string, cursor?: string): Promise<ListPage> {
    this.calls.push(["list", dir, cursor]);
    return this.page;
  }
  async stat(path: string): Promise<Entry | null> {
    this.calls.push(["stat", path]);
    if (path === "gone") return null;
    return { path, size: 5, mtime: 7, isDir: false, validator: "quickxor:abc" };
  }
  async read(path: string, range?: { start: number; end: number }, opts?: ReadOptions): Promise<ReadableStream<Uint8Array>> {
    this.calls.push(["read", path, range, opts]);
    return new ReadableStream<Uint8Array>({ start: (c) => c.close() });
  }
  async write(path: string, body: ReadableStream<Uint8Array>, size: number): Promise<void> {
    this.calls.push(["write", path, body, size]);
  }
  async beginUpload(path: string, hint?: UploadHint): Promise<UploadSession> {
    this.calls.push(["beginUpload", path, hint]);
    return { kind: "recording", path, url: "https://upload.fake.test/session", total: 10 };
  }
  async uploadPart(s: UploadSession, partNumber: number, body: ReadableStream<Uint8Array>, size: number, carry?: Uint8Array): Promise<PartResult> {
    this.calls.push(["uploadPart", s, partNumber, body, size, carry]);
    return { partNumber, etag: `e${partNumber}`, carry: new Uint8Array([9]) };
  }
  async finishUpload(s: UploadSession, parts: PartReceipt[], carry?: Uint8Array): Promise<void> {
    this.calls.push(["finishUpload", s, parts, carry]);
  }
  async abortUpload(s: UploadSession): Promise<void> {
    this.calls.push(["abortUpload", s]);
  }
  async mkdirs(dir: string): Promise<void> {
    this.calls.push(["mkdirs", dir]);
  }
  async move(from: string, to: string): Promise<void> {
    this.calls.push(["move", from, to]);
  }
  async copy(from: string, to: string, known?: { size: number; validator: string | null }): Promise<void> {
    this.calls.push(["copy", from, to, known]);
  }
  async delete(path: string): Promise<void> {
    this.calls.push(["delete", path]);
  }
  async close(): Promise<void> {
    this.closes++;
  }
}

function setup() {
  const inner = new Recording();
  return { inner, p: withEncodedNames(inner, codec, OVERRIDE) };
}

const empty = () => new ReadableStream<Uint8Array>({ start: (c) => c.close() });

describe("withEncodedNames (OneDrive's codec)", () => {
  it("every path argument reaches the inner provider in native form", async () => {
    const { inner, p } = setup();
    const body = empty();
    await p.write("a:b/con.txt", body, 3);
    expect(inner.calls.pop()).toEqual(["write", "a：b/‛con.txt", body, 3]);

    const range = { start: 1, end: 4 };
    const opts = { ifMatch: "quickxor:abc" };
    await p.read("a:b/x?.txt", range, opts);
    expect(inner.calls.pop()).toEqual(["read", "a：b/x？.txt", range, opts]);

    await p.stat("q*/draft.");
    expect(inner.calls.pop()).toEqual(["stat", "q＊/draft．"]);

    await p.list("a:b", "tok");
    expect(inner.calls.pop()).toEqual(["list", "a：b", "tok"]);

    await p.mkdirs("q?/r*");
    expect(inner.calls.pop()).toEqual(["mkdirs", "q？/r＊"]);

    await p.move("a:b/c", "d|e/f");
    expect(inner.calls.pop()).toEqual(["move", "a：b/c", "d｜e/f"]);

    const known = { size: 5, validator: "quickxor:abc" };
    await p.copy("x\\y", "draft.", known);
    expect(inner.calls.pop()).toEqual(["copy", "x＼y", "draft．", known]);

    await p.delete("~$Report.docx");
    expect(inner.calls.pop()).toEqual(["delete", "‛~$Report.docx"]);

    await p.write(" lead/trail /desktop.ini", empty(), 0);
    expect(inner.calls.pop()?.[1]).toBe("␠lead/trail␠/‛desktop.ini");

    const hint = { partSize: 10, totalSize: 20 };
    await p.beginUpload("12:30 notes.txt", hint);
    expect(inner.calls.pop()).toEqual(["beginUpload", "12：30 notes.txt", hint]);

    // Names standard form and native form share pass unchanged; so do the reserved names.
    await p.write("plain/name.txt", empty(), 0);
    expect(inner.calls.pop()?.[1]).toBe("plain/name.txt");
    await p.mkdirs(".ecs-versions/.ecs-tmp-0123abcd-0123456789abcdef");
    expect(inner.calls.pop()).toEqual(["mkdirs", ".ecs-versions/.ecs-tmp-0123abcd-0123456789abcdef"]);
  });

  it("listed paths come back standard", async () => {
    const { inner, p } = setup();
    inner.page = {
      entries: [
        { path: "d：e/a：b", size: 0, mtime: null, isDir: true, validator: null },
        { path: "d：e/‛con.txt", size: 3, mtime: 1, isDir: false, validator: "quickxor:x", sizeMayDiffer: true },
        { path: "d：e/x‛：y", size: 4, mtime: 2, isDir: false, validator: null },
      ],
      unsupported: [{ path: "d：e/note‛．", isDir: false, reason: "native" }],
      cursor: "next-token",
    };
    const page = await p.list("d:e");
    expect(inner.calls).toEqual([["list", "d：e", undefined]]);
    expect(page).toEqual({
      entries: [
        { path: "d:e/a:b", size: 0, mtime: null, isDir: true, validator: null },
        { path: "d:e/con.txt", size: 3, mtime: 1, isDir: false, validator: "quickxor:x", sizeMayDiffer: true },
        { path: "d:e/x：y", size: 4, mtime: 2, isDir: false, validator: null },
      ],
      unsupported: [{ path: "d:e/note．", isDir: false, reason: "native" }],
      cursor: "next-token",
    });
    // Without unsupported names or a cursor, the page has neither.
    inner.page = { entries: [] };
    const last = await p.list("d:e", "next-token");
    expect(last).toEqual({ entries: [] });
    expect("unsupported" in last).toBe(false);
    expect("cursor" in last).toBe(false);
  });

  it("stat answers the asked path", async () => {
    const { inner, p } = setup();
    expect(await p.stat("a:b/con.txt")).toEqual({ path: "a:b/con.txt", size: 5, mtime: 7, isDir: false, validator: "quickxor:abc" });
    expect(inner.calls).toEqual([["stat", "a：b/‛con.txt"]]);
    expect(await p.stat("gone")).toBeNull();
  });

  it("an upload session carries the standard path out and the native path in", async () => {
    const { inner, p } = setup();
    const s = await p.beginUpload("up/12:30.bin", { partSize: 10, totalSize: 20 });
    // Out: the standard path (the engine compares it with the item's destination path); the rest as the inner made it.
    expect(s).toEqual({ kind: "recording", path: "up/12:30.bin", url: "https://upload.fake.test/session", total: 10 });
    // As the engine persists it between steps.
    const persisted = JSON.parse(JSON.stringify(s)) as UploadSession;
    const nativeSession = { kind: "recording", path: "up/12：30.bin", url: "https://upload.fake.test/session", total: 10 };

    const body = empty();
    const carry = new Uint8Array([1, 2]);
    const r = await p.uploadPart(persisted, 2, body, 10, carry);
    expect(r).toEqual({ partNumber: 2, etag: "e2", carry: new Uint8Array([9]) });
    expect(inner.calls.pop()).toEqual(["uploadPart", nativeSession, 2, body, 10, carry]);

    const receipts = [{ partNumber: 1, etag: "e1" }];
    await p.finishUpload(persisted, receipts, carry);
    expect(inner.calls.pop()).toEqual(["finishUpload", nativeSession, receipts, carry]);

    await p.abortUpload(persisted);
    expect(inner.calls.pop()).toEqual(["abortUpload", nativeSession]);
    // The clear stub of a sealed session (kind and path only) is translated the same way.
    await p.abortUpload({ kind: "recording", path: "up/12:30.bin" });
    expect(inner.calls.pop()).toEqual(["abortUpload", { kind: "recording", path: "up/12：30.bin" }]);
    // The caller's session object is never changed.
    expect(persisted.path).toBe("up/12:30.bin");
  });

  it("capabilities are overridden, names is set, close, testConnection and checkAccess are forwarded", async () => {
    const { inner, p } = setup();
    expect(p.capabilities).toEqual({ ...INNER_CAPS, restrictedNames: false, backslashInNames: true });
    expect(inner.capabilities.restrictedNames).toBe(true); // the inner's own are untouched
    expect(p.names).toBeDefined();
    expect(p.names!.native("con.txt")).toBe("‛con.txt");
    expect(p.names!.native("a:b")).toBe("a：b");
    expect(p.names!.display("a:b")).toBe(codec.display("a:b"));
    expect(await p.testConnection()).toEqual({ ok: true, note: "inner note" });
    await p.checkAccess();
    expect(inner.calls).toEqual([["testConnection"], ["checkAccess"]]);
    await p.close!();
    await p.close!();
    expect(inner.closes).toBe(2);

    // An inner provider without close gives a wrapper without close (scope.ts tracks by it).
    const noClose = new Recording() as Provider;
    Object.defineProperty(noClose, "close", { value: undefined });
    expect(withEncodedNames(noClose, codec, OVERRIDE).close).toBeUndefined();
  });

  it("(Task 11 fix) works behind the Workflow's sided Proxy: every method call goes through, translated", async () => {
    // A frozen wrapper made each method a non-writable, non-configurable property, which a Proxy
    // `get` may not answer with another function: every call threw a TypeError and the run failed.
    const { inner, p } = setup();
    expect(Object.isFrozen(p)).toBe(false);
    const s = sided(p, "destination");
    const body = empty();
    await s.write("a:b/con.txt", body, 3);
    expect(inner.calls.pop()).toEqual(["write", "a：b/‛con.txt", body, 3]);
    expect(await s.stat("q*/draft.")).toMatchObject({ path: "q*/draft." });
    expect(inner.calls.pop()).toEqual(["stat", "q＊/draft．"]);
    inner.page = { entries: [{ path: "a：b/‛con.txt", size: 1, mtime: null, isDir: false, validator: null }] };
    expect((await s.list("a:b")).entries.map((e) => e.path)).toEqual(["a:b/con.txt"]);
    await s.move("x|y", "z<");
    expect(inner.calls.pop()).toEqual(["move", "x｜y", "z＜"]);
    expect(s.capabilities).toBe(p.capabilities);
    expect(s.names).toBe(p.names);
    await s.close!();
    expect(inner.closes).toBe(1);
  });

  it("(plan 2026-11-23 Task 5) readWithEntry is there only when the inner adapter has it: the path goes in native, the entry answers the path asked for, the body as it is", async () => {
    expect(setup().p.readWithEntry).toBeUndefined();

    class WithEntry extends Recording {
      /** What `readWithEntry` answers for its entry (null: no entry). */
      answer: "file" | "null" = "file";
      readonly body = empty();
      async readWithEntry(path: string): Promise<{ entry: Entry | null; body: ReadableStream<Uint8Array> }> {
        this.calls.push(["readWithEntry", path]);
        const entry: Entry = { path, size: 5, mtime: 7, isDir: false, validator: "quickxor:abc" };
        return { entry: this.answer === "null" ? null : entry, body: this.body };
      }
    }
    const inner = new WithEntry();
    const p = withEncodedNames(inner, codec, OVERRIDE);
    expect(typeof p.readWithEntry).toBe("function");
    const got = await p.readWithEntry!("a:b/x?.txt");
    expect(inner.calls.pop()).toEqual(["readWithEntry", "a：b/x？.txt"]);
    expect(got.entry).toEqual({ path: "a:b/x?.txt", size: 5, mtime: 7, isDir: false, validator: "quickxor:abc" });
    expect(got.body).toBe(inner.body);
    inner.answer = "null";
    expect((await p.readWithEntry!("q*/draft.")).entry).toBeNull();
    expect(inner.calls.pop()).toEqual(["readWithEntry", "q＊/draft．"]);
    // Behind the Workflow's sided Proxy as well.
    const s = sided(p, "source");
    inner.answer = "file";
    expect((await s.readWithEntry!("a:b/x?.txt")).entry).toMatchObject({ path: "a:b/x?.txt" });
    expect(inner.calls.pop()).toEqual(["readWithEntry", "a：b/x？.txt"]);
  });

  it("(plan 2026-12-18, Task 1) write and move pass the engine's PlaceOptions through unchanged, paths translated as before; without options the inner call gets undefined", async () => {
    /** Records the options argument of `write` and `move` ("absent" when it is undefined). */
    class WithOptions extends Recording {
      readonly placed: [method: string, path: string, opts: PlaceOptions | "absent"][] = [];
      override async write(path: string, body: ReadableStream<Uint8Array>, size: number, opts?: PlaceOptions): Promise<void> {
        this.placed.push(["write", path, opts === undefined ? "absent" : opts]);
        await super.write(path, body, size);
      }
      override async move(from: string, to: string, opts?: PlaceOptions): Promise<void> {
        this.placed.push(["move", to, opts === undefined ? "absent" : opts]);
        await super.move(from, to);
      }
    }
    const inner = new WithOptions();
    const p = withEncodedNames(inner, codec, OVERRIDE);
    const yes: PlaceOptions = { expectNew: true };
    const no: PlaceOptions = { expectNew: false };

    const body = empty();
    await p.write("a:b/con.txt", body, 3, yes);
    expect(inner.placed.pop()).toEqual(["write", "a：b/‛con.txt", { expectNew: true }]);
    expect(inner.calls.pop()).toEqual(["write", "a：b/‛con.txt", body, 3]);
    await p.write("a:b/con.txt", empty(), 3, no);
    expect(inner.placed.pop()?.[2]).toBe(no); // the very object, not a copy
    await p.write("plain/name.txt", empty(), 0);
    expect(inner.placed.pop()).toEqual(["write", "plain/name.txt", "absent"]);

    await p.move("a:b/c", "d|e/f", yes);
    expect(inner.placed.pop()).toEqual(["move", "d｜e/f", { expectNew: true }]);
    expect(inner.calls.pop()).toEqual(["move", "a：b/c", "d｜e/f"]);
    await p.move("a:b/c", "d|e/f", no);
    expect(inner.placed.pop()?.[2]).toBe(no);
    await p.move("x|y", "z<");
    expect(inner.placed.pop()).toEqual(["move", "z＜", "absent"]);

    // Behind the Workflow's sided Proxy as well.
    const s = sided(p, "destination");
    await s.write("q*/draft.", empty(), 1, yes);
    expect(inner.placed.pop()).toEqual(["write", "q＊/draft．", { expectNew: true }]);
    await s.move("q*/a", "q*/b", yes);
    expect(inner.placed.pop()).toEqual(["move", "q＊/b", { expectNew: true }]);
  });

  it("(pCloud plan 10.5, R24) moveWithEntry is there only when the inner adapter has it: both paths go in native, the entry answers the engine's `to`", async () => {
    expect(setup().p.moveWithEntry).toBeUndefined();

    class WithMoveEntry extends Recording {
      /** What `moveWithEntry` answers (null: nothing proved). */
      answer: "file" | "null" = "file";
      async moveWithEntry(from: string, to: string): Promise<Entry | null> {
        this.calls.push(["moveWithEntry", from, to]);
        return this.answer === "null" ? null : { path: to, size: 5, mtime: 7, isDir: false, validator: "pc:123" };
      }
    }
    const inner = new WithMoveEntry();
    const p = withEncodedNames(inner, codec, OVERRIDE);
    expect(typeof p.moveWithEntry).toBe("function");
    const got = await p.moveWithEntry!("a:b/.ecs-tmp-x", "a:b/x?.txt");
    expect(inner.calls.pop()).toEqual(["moveWithEntry", "a：b/.ecs-tmp-x", "a：b/x？.txt"]);
    expect(got).toEqual({ path: "a:b/x?.txt", size: 5, mtime: 7, isDir: false, validator: "pc:123" });
    inner.answer = "null";
    expect(await p.moveWithEntry!("q*/t", "q*/draft.")).toBeNull();
    expect(inner.calls.pop()).toEqual(["moveWithEntry", "q＊/t", "q＊/draft．"]);
    // Behind the Workflow's sided Proxy as well.
    inner.answer = "file";
    expect(await sided(p, "destination").moveWithEntry!("a:b/t", "a:b/x?.txt")).toMatchObject({ path: "a:b/x?.txt" });
  });

  it("the root is the root", async () => {
    const { inner, p } = setup();
    await p.list("");
    expect(inner.calls.pop()).toEqual(["list", "", undefined]);
    await p.mkdirs("");
    expect(inner.calls.pop()).toEqual(["mkdirs", ""]);
    inner.page = { entries: [{ path: "‛con", size: 0, mtime: null, isDir: true, validator: null }] };
    expect((await p.list("")).entries.map((e) => e.path)).toEqual(["con"]);
  });
});

describe("withEncodedNames: the WebDAV probe (plan 2026-12-18, Task 3)", () => {
  it("refusesOverwrite is there only when the inner adapter has it: `dir` goes in native, the answer comes back as it is", async () => {
    expect(setup().p.refusesOverwrite).toBeUndefined();
    expect("refusesOverwrite" in setup().p).toBe(false);

    class Probing extends Recording {
      answer = true;
      async refusesOverwrite(dir: string): Promise<boolean> {
        this.calls.push(["refusesOverwrite", dir]);
        return this.answer;
      }
    }
    const inner = new Probing();
    const p = withEncodedNames(inner, codec, OVERRIDE);
    expect(typeof p.refusesOverwrite).toBe("function");
    expect(await p.refusesOverwrite!("a:b/con")).toBe(true);
    expect(inner.calls.pop()).toEqual(["refusesOverwrite", "a：b/‛con"]);
    inner.answer = false;
    expect(await p.refusesOverwrite!("")).toBe(false);
    expect(inner.calls.pop()).toEqual(["refusesOverwrite", ""]);
    // Behind the Workflow's sided Proxy as well.
    const s = sided(p, "destination");
    inner.answer = true;
    expect(await s.refusesOverwrite!("q*/x")).toBe(true);
    expect(inner.calls.pop()).toEqual(["refusesOverwrite", "q＊/x"]);
  });
});
