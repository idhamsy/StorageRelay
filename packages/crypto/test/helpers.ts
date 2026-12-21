import { concat } from "../src/bytes.js";
import { deriveSubkeys, type Subkeys } from "../src/keys.js";

/** Reads a byte stream to the end and returns everything it produced. */
export async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return concat(...parts);
}

/**
 * A stream that yields `bytes` split into pieces of the given sizes (each piece a copy),
 * or one byte at a time with "bytewise". The sizes must add up to bytes.length.
 */
export function fromPieces(
  bytes: Uint8Array,
  pieceSizes: number[] | "bytewise",
): ReadableStream<Uint8Array> {
  const sizes = pieceSizes === "bytewise" ? Array.from(bytes, () => 1) : pieceSizes;
  const total = sizes.reduce((a, b) => a + b, 0);
  if (total !== bytes.length) {
    throw new Error(`piece sizes add up to ${total}, not ${bytes.length}`);
  }
  let offset = 0;
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i === sizes.length) {
        controller.close();
        return;
      }
      const size = sizes[i++]!;
      controller.enqueue(bytes.slice(offset, offset + size));
      offset += size;
    },
  });
}

/** Deterministic subkeys from a master key of `seed` repeated 32 times. */
export function testSubkeys(seed: number): Promise<Subkeys> {
  return deriveSubkeys(new Uint8Array(32).fill(seed));
}
