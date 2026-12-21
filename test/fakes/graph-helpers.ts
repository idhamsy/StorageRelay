/**
 * QuickXorHash, the content hash OneDrive (personal and business) reports as
 * `file.hashes.quickXorHash`. Written from Microsoft's published reference (the C#
 * `QuickXorHash` class in "Code snippets: QuickXorHash", learn.microsoft.com/onedrive/developer/
 * code-snippets/quickxorhash): width 160 bits, shift 11.
 *
 * The reference keeps the 160-bit state as three 64-bit cells (64 + 64 + 32 bits) and XORs
 * byte n of the input into the state at bit offset (11 · n) mod 160, wrapping from the end of
 * the last cell to the start of the first. That makes the state a 160-bit ring, so this version
 * XORs each byte into one of 160 accumulators (by n mod 160) and places the accumulators on the
 * ring once at the end: the same result, with one XOR per input byte. The digest is the ring as
 * 20 little-endian bytes (cell 0's bytes, then cell 1's, then the low 4 bytes of cell 2) with the
 * input length as a little-endian int64 XORed into bytes 12..19, then standard base64.
 *
 * Checked in test/worker/fake-graph.test.ts against the test vectors rclone publishes for its
 * implementation (backend/onedrive/quickxorhash/quickxorhash_test.go).
 */

const WIDTH_BITS = 160;
const SHIFT = 11;
const DIGEST_BYTES = WIDTH_BITS / 8; // 20

export class QuickXorHash {
  /** acc[r] = XOR of every input byte whose absolute index n has n mod 160 = r. */
  private readonly acc = new Uint8Array(WIDTH_BITS);
  private length = 0;

  update(data: Uint8Array): this {
    const acc = this.acc;
    let r = this.length % WIDTH_BITS;
    for (let i = 0; i < data.length; i++) {
      acc[r] = acc[r]! ^ data[i]!;
      r = r === WIDTH_BITS - 1 ? 0 : r + 1;
    }
    this.length += data.length;
    return this;
  }

  digest(): Uint8Array {
    const out = new Uint8Array(DIGEST_BYTES);
    for (let r = 0; r < WIDTH_BITS; r++) {
      const b = this.acc[r]!;
      if (b === 0) continue;
      const bit = (r * SHIFT) % WIDTH_BITS;
      const i = bit >> 3;
      const s = bit & 7;
      out[i] = out[i]! ^ ((b << s) & 0xff);
      if (s !== 0) {
        const j = (i + 1) % DIGEST_BYTES;
        out[j] = out[j]! ^ (b >> (8 - s));
      }
    }
    // The length as a little-endian int64 into the last 8 bytes (exact up to 2^53).
    let n = this.length;
    for (let k = 0; k < 8; k++) {
      const at = DIGEST_BYTES - 8 + k;
      out[at] = out[at]! ^ n % 256;
      n = Math.floor(n / 256);
    }
    return out;
  }

  digestBase64(): string {
    let s = "";
    for (const b of this.digest()) s += String.fromCharCode(b);
    return btoa(s);
  }
}

/** QuickXorHash of `bytes`, base64 (28 chars), as Graph reports it. */
export function quickXorBase64(bytes: Uint8Array): string {
  return new QuickXorHash().update(bytes).digestBase64();
}
