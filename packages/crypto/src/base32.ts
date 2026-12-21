import { FormatError } from "./errors.js";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** Encoded length mod 8 that no input length can produce. */
const IMPOSSIBLE_REMAINDERS = new Set([1, 3, 6]);

export function encodeBase32(b: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of b) {
    buffer = ((buffer << 8) | byte) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

export function decodeBase32(s: string): Uint8Array {
  if (IMPOSSIBLE_REMAINDERS.has(s.length % 8)) {
    throw new FormatError(`invalid base32 length: ${s.length}`);
  }
  const out = new Uint8Array(Math.floor((s.length * 5) / 8));
  let buffer = 0;
  let bits = 0;
  let index = 0;
  for (const ch of s) {
    const value = ALPHABET.indexOf(ch);
    if (value === -1) {
      throw new FormatError("invalid base32 character");
    }
    buffer = ((buffer << 5) | value) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out[index++] = (buffer >> bits) & 0xff;
    }
  }
  return out;
}
