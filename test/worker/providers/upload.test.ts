// sendSized (src/providers/upload.ts): the fixed-length body is tied to its source only while the
// request is in flight (final review B, I-2). A source that fails before the request settles
// fails the body, as pipeTo's own abort did; one that fails after it (the engine abandoning the
// source after an early 503 or 429) is not passed to the native stream, whose body read by the
// runtime would otherwise report an unhandled rejection.
import { describe, expect, it } from "vitest";
import { sendSized } from "../../../src/providers/upload.js";

/** A source the test drives by hand. */
function handSource(): { stream: ReadableStream<Uint8Array>; ctl: ReadableStreamDefaultController<Uint8Array> } {
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      ctl = c;
    },
  });
  return { stream, ctl };
}

const tick = (ms: number) => new Promise<"pending">((r) => setTimeout(() => r("pending"), ms));

describe("sendSized", () => {
  it("a source that fails while the request is in flight errors the body the request reads", async () => {
    const { stream, ctl } = handSource();
    let bodyFailed = false;
    const sent = sendSized(stream, 10, async (body) => {
      const reader = body.getReader();
      ctl.enqueue(new Uint8Array(4).fill(1));
      const first = await reader.read();
      expect(first.value?.byteLength).toBe(4);
      ctl.error(new Error("source broke"));
      try {
        await reader.read();
      } catch {
        bodyFailed = true;
      }
      throw new Error("request failed");
    });
    await expect(sent).rejects.toThrow("request failed");
    expect(bodyFailed).toBe(true);
  });

  for (const settles of ["answers 503", "rejects"] as const) {
    it(`a source that fails after the request ${settles} is not passed to the body (no abort of the native stream)`, async () => {
      const { stream, ctl } = handSource();
      let body!: ReadableStream<Uint8Array>;
      const sent = sendSized(stream, 10, async (b) => {
        body = b; // an early answer: the body is not read
        if (settles === "rejects") throw new Error("request failed early");
        return new Response("busy", { status: 503 });
      });
      if (settles === "rejects") await expect(sent).rejects.toThrow("request failed early");
      else expect((await sent).status).toBe(503);

      ctl.error(new Error("transfer abandoned")); // what countedSource.cancel does
      await tick(20); // let the error travel the pipe
      const reader = body.getReader();
      const outcome = await Promise.race([
        reader.read().then(
          () => "read" as const,
          () => "errored" as const,
        ),
        tick(50),
      ]);
      // Before the fix the error aborted the native stream, and this read failed.
      expect(outcome).toBe("pending");
      await reader.cancel().catch(() => undefined);
    });
  }

  it("a source of the declared size is sent whole; a shorter one is Fatal(source size changed during upload)", async () => {
    const whole = handSource();
    const sent = sendSized(whole.stream, 6, async (body) => {
      whole.ctl.enqueue(new TextEncoder().encode("abcdef"));
      whole.ctl.close();
      return new Response(await new Response(body).text(), { status: 200 });
    });
    expect(await (await sent).text()).toBe("abcdef");

    const short = handSource();
    const failed = sendSized(short.stream, 6, async (body) => {
      short.ctl.enqueue(new TextEncoder().encode("abc"));
      short.ctl.close();
      await new Response(body).arrayBuffer();
      return new Response(null, { status: 200 });
    });
    await expect(failed).rejects.toThrow("source size changed during upload");
  });
});
