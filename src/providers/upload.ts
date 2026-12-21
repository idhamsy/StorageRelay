/**
 * Streamed uploads shared by the fetch-based adapters (S3, WebDAV).
 *
 * Workers drop a hand-set Content-Length on a plain ReadableStream body and send it chunked,
 * which S3 rejects and many WebDAV servers handle badly. Piping through FixedLengthStream gives
 * workerd the length to send. The source is also counted, so a file that grew or shrank while
 * being read fails as Fatal("source size changed during upload") instead of a vague network
 * error: retrying the same bytes cannot help, the engine must re-plan the file.
 */
import { Fatal } from "./types.js";

export const SIZE_CHANGED = "source size changed during upload";

interface SizedBody {
  stream: ReadableStream<Uint8Array>;
  /** The source yielded more bytes than declared, or ended short of it. */
  sizeChanged(): boolean;
  /** The request has settled: a later failure of the source is no longer passed to the native stream. */
  detach(): void;
}

/** Gives a stream the known length workerd needs to send Content-Length, counting the source. */
function fixedLength(body: ReadableStream<Uint8Array>, size: number): SizedBody {
  let seen = 0;
  let ended = false;
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      controller.enqueue(chunk);
    },
    flush() {
      ended = true;
    },
  });
  const fls = new FixedLengthStream(size);
  let attached = true;
  body
    .pipeThrough(counter)
    // preventAbort: the abort is done by hand below, and only while the request is in flight.
    .pipeTo(fls.writable, { preventAbort: true })
    .catch((err: unknown) => {
      // A source that fails mid-request must fail the request (what pipeTo's own abort did): it
      // surfaces as the request's failure.
      if (attached) return fls.writable.abort(err).catch(() => {});
      // After the request settled (an early 503 or 429 on a large body) the engine abandons the
      // source (countedSource.cancel errors it). Aborted into the native stream, that error
      // fails the body read of a request that has already answered, and workerd reports it as
      // an unhandled rejection (final review B, I-2). The native stream is released with the
      // request instead.
      return undefined;
    });
  return {
    stream: fls.readable,
    sizeChanged: () => seen > size || (ended && seen !== size),
    detach: () => {
      attached = false;
    },
  };
}

/**
 * Sends `body` (exactly `size` bytes) through `send`, which makes the request with the given
 * fixed-length stream as its body. Not retryable: the source stream is consumed. A size mismatch
 * becomes Fatal(SIZE_CHANGED) whether the request failed or (oddly) succeeded; any other failure
 * is rethrown as is. Once `send` settles, either way, the body is detached from its source: a
 * source failure before that fails the request, one after it is not passed on.
 */
export async function sendSized(
  body: ReadableStream<Uint8Array>,
  size: number,
  send: (stream: ReadableStream<Uint8Array>) => Promise<Response>,
): Promise<Response> {
  const sized = fixedLength(body, size);
  let res: Response;
  try {
    res = await send(sized.stream);
  } catch (e) {
    sized.detach();
    if (sized.sizeChanged()) throw new Fatal(SIZE_CHANGED);
    throw e;
  }
  sized.detach();
  if (sized.sizeChanged()) {
    await res.body?.cancel();
    throw new Fatal(SIZE_CHANGED);
  }
  return res;
}

/** Throws Fatal unless `size` is a non-negative safe integer no larger than `max`. */
export function checkSize(size: number, max: number, op: string): void {
  if (!Number.isSafeInteger(size) || size < 0) throw new Fatal(`${op}: size is invalid`);
  if (size > max) throw new Fatal(`${op}: ${size} bytes is over the ${max}-byte limit`);
}
