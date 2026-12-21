// Byte, provider and fake-control helpers shared by the whole-run provider suites
// (test/worker/workflow/cloud-providers.test.ts and test/worker/all-providers-read.test.ts),
// which used to carry copies of each.
import type { Provider } from "../../src/providers/types.js";
import { DRIVE } from "./api/oauth-flow.js";

const MiB = 1024 * 1024;

/** Deterministic pseudo-random bytes (xorshift32). */
export function testBytes(n: number, seed: number): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

/** `bytes` as a stream of 1 MiB pieces. */
export function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let o = 0;
  return new ReadableStream({
    pull(controller) {
      if (o >= bytes.length) return controller.close();
      const n = Math.min(MiB, bytes.length - o);
      controller.enqueue(bytes.slice(o, o + n));
      o += n;
    },
  });
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Every byte of `path` as `p` reads it. */
export async function readAll(p: Provider, path: string): Promise<Uint8Array> {
  return new Uint8Array(await new Response(await p.read(path)).arrayBuffer());
}

export function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** `p` with some methods replaced; every other member is `p`'s own, bound to it. */
export function wrap(p: Provider, overrides: Partial<Record<keyof Provider, unknown>>): Provider {
  return new Proxy(p, {
    get(target, key) {
      if (Object.hasOwn(overrides, key)) return overrides[key as keyof Provider];
      const v = Reflect.get(target, key) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/** A fake's control endpoint (`/__reset`, `/__mutate`, …): 200 or 204, else it throws. Answers the body. */
export async function controlPost(origin: string, path: string, body: unknown): Promise<string> {
  const r = await fetch(`${origin}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  if (r.status !== 200 && r.status !== 204) throw new Error(`${origin}${path}: ${r.status} ${text}`);
  return text;
}

/** `/__mutate` on the Drive fake; answers the file's id. */
export async function driveMutate(body: Record<string, unknown>): Promise<string> {
  return (JSON.parse(await controlPost(DRIVE, "/__mutate", body)) as { id: string }).id;
}
