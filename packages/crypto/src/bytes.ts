import { FormatError } from "./errors.js";

const TWO_POW_32 = 0x1_0000_0000;

export function concat(...parts: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const p of parts) length += p.length;
  const out = new Uint8Array(length);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function u32be(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 0 || n >= TWO_POW_32) {
    throw new FormatError(`not a u32: ${n}`);
  }
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n, false);
  return out;
}

export function u64be(n: number): Uint8Array {
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new FormatError(`not a safe non-negative integer: ${n}`);
  }
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setUint32(0, Math.floor(n / TWO_POW_32), false);
  view.setUint32(4, n % TWO_POW_32, false);
  return out;
}

function view(b: Uint8Array, off: number, size: number): DataView {
  if (!Number.isInteger(off) || off < 0 || off + size > b.length) {
    throw new FormatError(`cannot read ${size} bytes at offset ${off} of ${b.length}`);
  }
  return new DataView(b.buffer, b.byteOffset + off, size);
}

export function readU32be(b: Uint8Array, off: number): number {
  return view(b, off, 4).getUint32(0, false);
}

export function readU64be(b: Uint8Array, off: number): number {
  const v = view(b, off, 8);
  const n = v.getUint32(0, false) * TWO_POW_32 + v.getUint32(4, false);
  if (n > Number.MAX_SAFE_INTEGER) {
    throw new FormatError("u64 value exceeds Number.MAX_SAFE_INTEGER");
  }
  return n;
}

const encoder = new TextEncoder();
/** Exact decoding: rejects invalid UTF-8 and keeps a leading BOM (U+FEFF) as content. */
const fatalDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function utf8(s: string): Uint8Array {
  return encoder.encode(s);
}

export function fromUtf8(b: Uint8Array): string {
  try {
    return fatalDecoder.decode(b);
  } catch (cause) {
    throw new FormatError("invalid UTF-8", { cause });
  }
}

export function hex(b: Uint8Array): string {
  let s = "";
  for (const byte of b) s += byte.toString(16).padStart(2, "0");
  return s;
}

export function fromHex(s: string): Uint8Array {
  if (s.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(s)) {
    throw new FormatError("invalid hex");
  }
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export function fromBase64(s: string): Uint8Array {
  if (!/^[A-Za-z0-9+/=]*$/.test(s)) {
    throw new FormatError("invalid base64");
  }
  let binary: string;
  try {
    binary = atob(s);
  } catch (cause) {
    throw new FormatError("invalid base64", { cause });
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function toBase64(b: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < b.length; i += CHUNK) {
    binary += String.fromCharCode(...b.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}
