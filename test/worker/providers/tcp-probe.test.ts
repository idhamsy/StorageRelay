// TCP probe (Plan 3B, I-3): can workerd in the vitest pool open a raw TCP socket to 127.0.0.1?
// The pool sends outbound `fetch` to `outboundService`; whether a `connect()` leaves the isolate
// at all there was never tried. The answer decides the SFTP tests' transport: "tcp" when this
// passes, "tunnel" when it fails (then it is marked `it.fails` with the reason, so a pool version
// that starts to allow it is noticed). The echo server lives in vitest.worker.config.ts.
import { connect } from "cloudflare:sockets";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

/** Rejects after `ms` instead of waiting for the test timeout: the answer arrives quickly. */
function within<T>(ms: number, what: string, promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: no answer within ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

describe("TCP from the vitest pool's workerd", () => {
  it("connect() from cloudflare:sockets reaches a node:net echo server on 127.0.0.1 and reads back what it wrote", async () => {
    const socket = connect({ hostname: "127.0.0.1", port: env.TEST_TCP_ECHO_PORT });
    try {
      await within(10_000, "socket opened", socket.opened);
      const sent = new Uint8Array([0x65, 0x63, 0x73, 0x31]); // "ecs1"
      const writer = socket.writable.getWriter();
      await within(10_000, "write", writer.write(sent));
      writer.releaseLock();

      // The echo may come back in more than one chunk: read until 4 bytes arrived.
      const reader = socket.readable.getReader();
      const received: number[] = [];
      while (received.length < sent.length) {
        const { value, done } = await within(10_000, "read", reader.read());
        if (done) break;
        received.push(...value);
      }
      reader.releaseLock();
      expect(new Uint8Array(received)).toEqual(sent);
    } finally {
      await socket.close().catch(() => undefined);
    }
  });
});
