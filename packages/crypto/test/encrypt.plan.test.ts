import { describe, it, expect } from "vitest";
import {
  prepareFile,
  restoreFilePlan,
  serializeFilePlan,
  type SerializedFilePlan,
} from "../src/encrypt.js";
import { deriveSubkeys } from "../src/keys.js";
import { headerHash, decodeHeader, encodeHeader } from "../src/header.js";
import { unwrapFileKey, wrapFileKey } from "../src/filekey.js";
import { DEFAULT_CHUNK_SIZE } from "../src/sizes.js";
import { toBase64 } from "../src/bytes.js";
import { FormatError, IntegrityError, KeyError } from "../src/errors.js";

const subkeysA = () => deriveSubkeys(new Uint8Array(32).fill(1));
const subkeysB = () => deriveSubkeys(new Uint8Array(32).fill(2));

describe("prepareFile", () => {
  it("builds a plan with the expected sizes and header", async () => {
    const subkeys = await subkeysA();
    const plan = await prepareFile(subkeys, { plaintextSize: 100, chunkSize: 32 });
    expect(plan.chunkCount).toBe(4);
    expect(plan.ciphertextSize).toBe(96 + 100 + 64);
    expect(plan.parsed.keyId).toEqual(subkeys.keyId);
    expect(plan.header.length).toBe(96);
    expect(plan.headerHash).toEqual(await headerHash(plan.header));
    expect(plan.parsed).toEqual(decodeHeader(plan.header));
    expect(plan.parsed.plaintextSize).toBe(100);
    expect(plan.parsed.chunkSize).toBe(32);
    expect(plan.fileKeyRaw.length).toBe(32);
    expect(plan.fileKey.algorithm.name).toBe("AES-GCM");
    expect(await unwrapFileKey(subkeys, plan.parsed.wrappedFileKey)).toEqual(plan.fileKeyRaw);
  });

  it("defaults chunkSize to DEFAULT_CHUNK_SIZE", async () => {
    const plan = await prepareFile(await subkeysA(), { plaintextSize: 0 });
    expect(plan.parsed.chunkSize).toBe(DEFAULT_CHUNK_SIZE);
    expect(plan.chunkCount).toBe(1);
    expect(plan.ciphertextSize).toBe(96 + 16);
  });

  it("uses a fresh nonce prefix and file key per call", async () => {
    const subkeys = await subkeysA();
    const a = await prepareFile(subkeys, { plaintextSize: 100, chunkSize: 32 });
    const b = await prepareFile(subkeys, { plaintextSize: 100, chunkSize: 32 });
    expect(a.parsed.noncePrefix).not.toEqual(b.parsed.noncePrefix);
    expect(a.fileKeyRaw).not.toEqual(b.fileKeyRaw);
  });

  it("honours provided fileKeyRaw, noncePrefix and wrapIv deterministically", async () => {
    const subkeys = await subkeysA();
    const opts = {
      plaintextSize: 100,
      chunkSize: 32,
      fileKeyRaw: new Uint8Array(32).fill(7),
      noncePrefix: new Uint8Array(8).fill(9),
      wrapIv: new Uint8Array(12).fill(3),
    };
    const a = await prepareFile(subkeys, opts);
    const b = await prepareFile(subkeys, opts);
    expect(a.header).toEqual(b.header);
    expect(a.fileKeyRaw).toEqual(opts.fileKeyRaw);
    expect(a.parsed.noncePrefix).toEqual(opts.noncePrefix);
    expect(a.parsed.wrappedFileKey.subarray(0, 12)).toEqual(opts.wrapIv);
  });

  it("does not share mutable buffers with caller inputs", async () => {
    const fileKeyRaw = new Uint8Array(32).fill(7);
    const noncePrefix = new Uint8Array(8).fill(9);
    const plan = await prepareFile(await subkeysA(), {
      plaintextSize: 100,
      chunkSize: 32,
      fileKeyRaw,
      noncePrefix,
    });
    fileKeyRaw.fill(0);
    noncePrefix.fill(0);
    expect(plan.fileKeyRaw).toEqual(new Uint8Array(32).fill(7));
    expect(plan.parsed.noncePrefix).toEqual(new Uint8Array(8).fill(9));
  });

  it.each([-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    "rejects plaintextSize %s with FormatError",
    async (plaintextSize) => {
      await expect(prepareFile(await subkeysA(), { plaintextSize })).rejects.toThrow(FormatError);
    },
  );

  it("rejects an invalid chunkSize with FormatError", async () => {
    await expect(
      prepareFile(await subkeysA(), { plaintextSize: 1, chunkSize: 15 }),
    ).rejects.toThrow(FormatError);
  });

  it("refuses more than 2^32 chunks up front with FormatError", async () => {
    const subkeys = await subkeysA();
    await expect(
      prepareFile(subkeys, { plaintextSize: 2 ** 36 + 1, chunkSize: 16 }),
    ).rejects.toThrow(FormatError);
    await expect(
      prepareFile(subkeys, { plaintextSize: 2 ** 32 * 1_048_576 + 1, chunkSize: 1_048_576 }),
    ).rejects.toThrow(FormatError);
    // Exactly 2^32 chunks (last index 2^32 - 1) is still allowed.
    const plan = await prepareFile(subkeys, { plaintextSize: 2 ** 36, chunkSize: 16 });
    expect(plan.chunkCount).toBe(2 ** 32);
  });

  it.each([
    ["fileKeyRaw", { fileKeyRaw: new Uint8Array(31) }],
    ["noncePrefix", { noncePrefix: new Uint8Array(7) }],
    ["wrapIv", { wrapIv: new Uint8Array(11) }],
  ])("rejects a wrong-length %s with FormatError", async (_name, extra) => {
    await expect(
      prepareFile(await subkeysA(), { plaintextSize: 1, ...extra }),
    ).rejects.toThrow(FormatError);
  });
});

describe("serializeFilePlan / restoreFilePlan", () => {
  it("serializes to JSON-safe plain strings", async () => {
    const plan = await prepareFile(await subkeysA(), { plaintextSize: 100, chunkSize: 32 });
    const s = serializeFilePlan(plan);
    expect(s.v).toBe(1);
    expect(typeof s.header).toBe("string");
    expect(typeof s.fileKey).toBe("string");
    expect(JSON.parse(JSON.stringify(s))).toEqual(s);
  });

  it("round-trips header, headerHash and fileKeyRaw byte-exact", async () => {
    const subkeys = await subkeysA();
    const plan = await prepareFile(subkeys, { plaintextSize: 100, chunkSize: 32 });
    const json = JSON.parse(JSON.stringify(serializeFilePlan(plan))) as SerializedFilePlan;
    const restored = await restoreFilePlan(subkeys, json);
    expect(restored.header).toEqual(plan.header);
    expect(restored.headerHash).toEqual(plan.headerHash);
    expect(restored.fileKeyRaw).toEqual(plan.fileKeyRaw);
    expect(restored.parsed).toEqual(plan.parsed);
    expect(restored.chunkCount).toBe(plan.chunkCount);
    expect(restored.ciphertextSize).toBe(plan.ciphertextSize);
    expect(restored.fileKey.algorithm.name).toBe("AES-GCM");
  });

  it("throws KeyError when restored with another key's subkeys", async () => {
    const plan = await prepareFile(await subkeysA(), { plaintextSize: 100, chunkSize: 32 });
    await expect(restoreFilePlan(await subkeysB(), serializeFilePlan(plan))).rejects.toThrow(
      KeyError,
    );
  });

  it("throws IntegrityError when the file key does not match the header", async () => {
    const subkeys = await subkeysA();
    const plan = await prepareFile(subkeys, { plaintextSize: 100, chunkSize: 32 });
    const s = serializeFilePlan(plan);
    const other = { ...s, fileKey: toBase64(new Uint8Array(32).fill(0xaa)) };
    await expect(restoreFilePlan(subkeys, other)).rejects.toThrow(IntegrityError);
  });

  it("refuses a hand-built plan whose header implies more than 2^32 chunks", async () => {
    const subkeys = await subkeysA();
    const fileKeyRaw = new Uint8Array(32).fill(0x5a);
    const wrapped = await wrapFileKey(subkeys, fileKeyRaw);
    const plan = (plaintextSize: number): SerializedFilePlan => ({
      v: 1,
      header: toBase64(
        encodeHeader({
          version: 1,
          keyId: subkeys.keyId,
          chunkSize: 16,
          noncePrefix: new Uint8Array(8),
          wrappedFileKey: wrapped,
          plaintextSize,
        }),
      ),
      fileKey: toBase64(fileKeyRaw),
    });
    await expect(restoreFilePlan(subkeys, plan(2 ** 36 + 1))).rejects.toThrow(FormatError);
    // Exactly 2^32 chunks is still a valid plan.
    expect((await restoreFilePlan(subkeys, plan(2 ** 36))).chunkCount).toBe(2 ** 32);
  });

  it("rejects malformed serialized plans with FormatError", async () => {
    const subkeys = await subkeysA();
    const plan = await prepareFile(subkeys, { plaintextSize: 100, chunkSize: 32 });
    const s = serializeFilePlan(plan);
    const bad: unknown[] = [
      null,
      "x",
      { ...s, v: 2 },
      { ...s, header: 5 },
      { ...s, fileKey: undefined },
      { ...s, header: "!!!" },
      { ...s, header: toBase64(new Uint8Array(95)) },
      { ...s, fileKey: toBase64(new Uint8Array(31)) },
    ];
    for (const b of bad) {
      await expect(restoreFilePlan(subkeys, b as SerializedFilePlan)).rejects.toThrow(FormatError);
    }
  });
});
