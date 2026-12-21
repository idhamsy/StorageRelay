// The ECS1 vector suite, run inside workerd: the Worker must produce and read exactly the
// bytes the Node-tested library does.
import {
  IntegrityError,
  createDecryptStream,
  decryptName,
  decryptPath,
  deriveSubkeys,
  encryptFile,
  encryptName,
  encryptPath,
  fromBase64,
  fromHex,
  hex,
  prepareFile,
  type Subkeys,
} from "@storagerelay/crypto";
import { beforeAll, describe, expect, it } from "vitest";
import vectors from "../../packages/crypto/vectors/ecs1-vectors.json";

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      if (bytes.length > 0) controller.enqueue(bytes.slice());
      controller.close();
    },
  });
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

let subkeys: Subkeys;
beforeAll(async () => {
  subkeys = await deriveSubkeys(fromBase64(vectors.master_key_b64));
});

describe("ECS1 vectors under workerd", () => {
  it("runs inside workerd", () => {
    expect(navigator.userAgent).toBe("Cloudflare-Workers");
  });

  it("has file and name vectors to check", () => {
    expect(vectors.files.length).toBeGreaterThan(0);
    expect(vectors.names.length).toBeGreaterThan(0);
  });

  for (const v of vectors.files) {
    it(`${v.name}: encryptFile reproduces the ciphertext`, async () => {
      const plaintext = fromHex(v.plaintext_hex);
      const plan = await prepareFile(subkeys, {
        plaintextSize: plaintext.length,
        chunkSize: v.chunk_size,
        fileKeyRaw: fromHex(v.file_key_hex),
        noncePrefix: fromHex(v.nonce_prefix_hex),
        wrapIv: fromHex(v.wrap_iv_hex),
      });
      const ciphertext = await collect(streamOf(plaintext).pipeThrough(encryptFile(plan)));
      expect(hex(ciphertext)).toBe(v.ciphertext_hex);
    });

    it(`${v.name}: createDecryptStream recovers the plaintext`, async () => {
      const decrypt = createDecryptStream(subkeys);
      const plaintext = await collect(streamOf(fromHex(v.ciphertext_hex)).pipeThrough(decrypt));
      expect(hex(plaintext)).toBe(v.plaintext_hex);
      expect((await decrypt.done).bytesWritten).toBe(plaintext.length);
    });
  }

  it("createDecryptStream's done rejects as cancelled when its readable side is cancelled", async () => {
    const plaintext = new Uint8Array(100).map((_, i) => i);
    const plan = await prepareFile(subkeys, { plaintextSize: plaintext.length, chunkSize: 16 });
    const ciphertext = await collect(streamOf(plaintext).pipeThrough(encryptFile(plan)));
    const decrypt = createDecryptStream(subkeys);
    const writer = decrypt.writable.getWriter();
    writer.write(ciphertext.subarray(0, 50)).catch(() => {}); // the header and part of chunk 0
    await decrypt.readable.cancel(new Error("consumer gave up"));
    const error = await decrypt.done.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(IntegrityError);
    expect((error as Error).message).toMatch(/cancelled/);
  });

  for (const v of vectors.names) {
    it(`name ${JSON.stringify(v.plaintext)} round-trips`, async () => {
      expect(await encryptName(subkeys, v.plaintext)).toBe(v.stored);
      expect(await decryptName(subkeys, v.stored)).toBe(v.plaintext);
    });
  }

  it("a long name in the split form round-trips", async () => {
    const name = `${"long name ".repeat(25)}end.txt`; // 257 bytes: 456 characters stored
    const path = `docs/${name}`;
    const docs = await encryptName(subkeys, "docs");
    const whole = await encryptName(subkeys, name);
    expect(whole).toHaveLength(456);
    const stored = await encryptPath(subkeys, path, { splitOver: 255 });
    const segments = stored.split("/");
    expect(segments[0]).toBe(docs);
    expect(segments.slice(1).map((s) => [s[0], s.length])).toEqual([
      ["0", 143],
      ["0", 143],
      ["0", 143],
      ["1", 31],
    ]);
    expect(segments.slice(1).map((s) => s.slice(1)).join("")).toBe(whole);
    expect(await decryptPath(subkeys, stored)).toBe(path);
    expect(await decryptName(subkeys, segments.slice(1).join("/"))).toBe(name);
    expect(await encryptPath(subkeys, path)).toBe(`${docs}/${whole}`);
  });
});
