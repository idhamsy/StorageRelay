import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KeyError, toBase64 } from "@storagerelay/crypto";
import { resolveMasterKey } from "../src/key.js";

const keyOf = (fill: number, length = 32): string => toBase64(new Uint8Array(length).fill(fill));
const A = keyOf(1);
const B = keyOf(2);
const C = keyOf(3);

describe("resolveMasterKey", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "storagerelay-key-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function keyFile(contents: string): Promise<string> {
    const path = join(dir, "master.key");
    await writeFile(path, contents);
    return path;
  }

  it("prefers --key over --key-file and ECS_MASTER_KEY", async () => {
    const raw = await resolveMasterKey({
      key: A,
      keyFile: await keyFile(B),
      env: { ECS_MASTER_KEY: C },
    });
    expect(raw).toEqual(new Uint8Array(32).fill(1));
  });

  it("prefers --key-file over ECS_MASTER_KEY", async () => {
    const raw = await resolveMasterKey({ keyFile: await keyFile(B), env: { ECS_MASTER_KEY: C } });
    expect(raw).toEqual(new Uint8Array(32).fill(2));
  });

  it("falls back to ECS_MASTER_KEY", async () => {
    const raw = await resolveMasterKey({ env: { ECS_MASTER_KEY: C } });
    expect(raw).toEqual(new Uint8Array(32).fill(3));
  });

  it("throws KeyError with a hint when no key is given", async () => {
    const err = await resolveMasterKey({ env: {} }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KeyError);
    expect((err as KeyError).message).toBe(
      "no master key given: use --key, --key-file or ECS_MASTER_KEY",
    );
  });

  it("throws the no-key KeyError when env is omitted entirely", async () => {
    await expect(resolveMasterKey({})).rejects.toThrow(
      "no master key given: use --key, --key-file or ECS_MASTER_KEY",
    );
  });

  it("accepts a key file with a trailing newline", async () => {
    const raw = await resolveMasterKey({ keyFile: await keyFile(`${B}\n`) });
    expect(raw).toEqual(new Uint8Array(32).fill(2));
  });

  it("trims surrounding whitespace from --key and ECS_MASTER_KEY", async () => {
    expect(await resolveMasterKey({ key: `  ${A}\n` })).toEqual(new Uint8Array(32).fill(1));
    expect(await resolveMasterKey({ env: { ECS_MASTER_KEY: `${C}\r\n` } })).toEqual(
      new Uint8Array(32).fill(3),
    );
  });

  it("wraps an unreadable --key-file in a KeyError that never names the path", async () => {
    const missing = join(dir, "no-such-dir", "master.key");
    const err = await resolveMasterKey({ keyFile: missing }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KeyError);
    expect((err as Error).message).toBe("could not read --key-file (ENOENT)");
  });

  it("wraps a --key-file that is a directory in a KeyError", async () => {
    const err = await resolveMasterKey({ keyFile: dir }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KeyError);
    expect((err as Error).message).toMatch(/^could not read --key-file( \(E[A-Z]+\))?$/);
  });

  it("treats a blank ECS_MASTER_KEY as not given", async () => {
    await expect(resolveMasterKey({ env: { ECS_MASTER_KEY: "   " } })).rejects.toThrow(
      "no master key given: use --key, --key-file or ECS_MASTER_KEY",
    );
  });

  it("falls through a blank --key to the next source", async () => {
    expect(await resolveMasterKey({ key: "", env: { ECS_MASTER_KEY: C } })).toEqual(
      new Uint8Array(32).fill(3),
    );
    expect(await resolveMasterKey({ key: " \n", keyFile: await keyFile(B) })).toEqual(
      new Uint8Array(32).fill(2),
    );
  });

  it("rejects a 31-byte key with KeyError", async () => {
    await expect(resolveMasterKey({ key: keyOf(1, 31) })).rejects.toBeInstanceOf(KeyError);
  });

  it("never includes key material in the error message", async () => {
    const bad = "not-a-valid-base64-key!!";
    const err = await resolveMasterKey({ key: bad }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KeyError);
    expect((err as Error).message).not.toContain(bad);
  });
});
