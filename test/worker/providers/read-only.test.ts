// Plan 3D Task 1: readOnly() hands Browse and Verify a provider object with no way to write, and
// the test helper readOnlyGuard counts any mutating call a read-only path makes.
import { describe, expect, it } from "vitest";
import { readOnly } from "../../../src/providers/read-only.js";
import type { Capabilities, Entry, ListPage, Provider } from "../../../src/providers/types.js";
import { MUTATING_METHODS, privateS3, readOnlyGuard } from "../engine/helpers.js";

/** Every Provider member that is not one of the four read-only ones. */
const OTHER_MEMBERS = [...MUTATING_METHODS, "testConnection", "checkAccess", "close"] as const;

/** A provider whose methods use `this`, recording what reaches it. */
function recordingProvider(): { provider: Provider; calls: string[] } {
  const calls: string[] = [];
  const entry: Entry = { path: "a.txt", size: 3, mtime: 1, isDir: false, validator: null };
  class Recording {
    readonly label = "recording";
    readonly capabilities = { rangeRead: true } as unknown as Capabilities;
    async testConnection() {
      calls.push("testConnection");
      return { ok: true as const };
    }
    async list(dir: string): Promise<ListPage> {
      calls.push(`list:${dir}:${this.label}`);
      return { entries: [entry] } as unknown as ListPage;
    }
    async stat(path: string): Promise<Entry | null> {
      calls.push(`stat:${path}:${this.label}`);
      return entry;
    }
    async read(path: string): Promise<ReadableStream<Uint8Array>> {
      calls.push(`read:${path}:${this.label}`);
      return new Response(new Uint8Array([1, 2, 3])).body!;
    }
    async write() {
      calls.push("write");
    }
    async delete() {
      calls.push("delete");
    }
    async close() {
      calls.push("close");
    }
  }
  return { provider: new Recording() as unknown as Provider, calls };
}

describe("readOnly", () => {
  it("readOnly exposes capabilities, list, stat and read only: every other Provider member is undefined", async () => {
    const { provider, calls } = recordingProvider();
    const ro = readOnly(provider);

    expect(Object.keys(ro).sort()).toEqual(["capabilities", "list", "read", "stat"]);
    const loose = ro as unknown as Record<string, unknown>;
    for (const member of OTHER_MEMBERS) {
      expect(loose[member], member).toBeUndefined();
      expect(member in ro, member).toBe(false);
    }
    // Not the original, not a proxy of it, and it cannot be given a method later.
    expect(ro).not.toBe(provider);
    expect(Object.isFrozen(ro)).toBe(true);
    expect(() => {
      loose.write = async () => undefined;
    }).toThrow(TypeError);
    expect(loose.write).toBeUndefined();

    // The four members reach the original, bound to it.
    expect(ro.capabilities).toBe(provider.capabilities);
    const { list, stat, read } = ro; // detached calls still work
    expect((await list("dir")).entries).toHaveLength(1);
    expect(await stat("a.txt")).toMatchObject({ path: "a.txt", size: 3 });
    expect(new Uint8Array(await new Response(await read("a.txt")).arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(calls).toEqual(["list:dir:recording", "stat:a.txt:recording", "read:a.txt:recording"]);
  });

  it("readOnly passes the provider's names through, and has none when the provider has none", () => {
    const { provider } = recordingProvider();
    expect("names" in readOnly(provider)).toBe(false);
    expect(readOnly(provider).names).toBeUndefined();

    const names = Object.freeze({ native: (s: string) => (s === "‛" ? "" : s), display: (s: string) => s });
    const named = Object.assign(provider, { names }) as Provider;
    const ro = readOnly(named);
    expect(ro.names).toBe(named.names);
    expect(Object.keys(ro).sort()).toEqual(["capabilities", "list", "names", "read", "stat"]);
    expect(Object.isFrozen(ro)).toBe(true);
    const loose = ro as unknown as Record<string, unknown>;
    for (const member of OTHER_MEMBERS) expect(member in ro, member).toBe(false);
    expect(() => {
      loose.write = async () => undefined;
    }).toThrow(TypeError);
    expect(loose.write).toBeUndefined();
  });

  it("readOnlyGuard rejects and counts every mutating call, and passes reads through", async () => {
    const fake = privateS3(`ro-guard-${crypto.randomUUID().slice(0, 8)}`);
    await fake.put("a.bin", 10);
    const { provider, mutations } = readOnlyGuard(fake.provider);

    expect(await provider.stat("a.bin")).toMatchObject({ path: "a.bin", size: 10 });
    expect((await provider.list("")).entries.map((e) => e.path)).toEqual(["a.bin"]);
    expect(mutations).toEqual([]);

    await expect(provider.delete("a.bin")).rejects.toThrow(/readOnlyGuard: delete/);
    await expect(provider.mkdirs("x")).rejects.toThrow(/readOnlyGuard: mkdirs/);
    await expect(provider.write("b.bin", new Response("x").body!, 1)).rejects.toThrow(/readOnlyGuard: write/);
    expect(mutations).toEqual(["delete", "mkdirs", "write"]);
    // Nothing reached the storage.
    expect(await fake.provider.stat("a.bin")).toMatchObject({ size: 10 });
    expect(await fake.provider.stat("b.bin")).toBeNull();
  });
});
