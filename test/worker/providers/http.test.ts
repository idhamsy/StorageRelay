import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { LINK_LOOP_CODE } from "../../../src/engine/scan.js";
import { DESTINATION_TOO_SLOW_CODE, SOURCE_TOO_SLOW_CODE, STEP_TOO_SLOW_CODE } from "../../../src/engine/streams.js";
import { OBJECT_ERROR_CODES } from "../../../src/engine/verify.js";
import { EXPORT_TOO_LARGE_CODE } from "../../../src/providers/gdrive-export.js";
import { CONNECT_FATAL_CODES } from "../../../src/providers/types.js";
import {
  ADAPTER_CODES,
  serverCode,
  BODY_HEADERS_TIMEOUT_MS,
  ENDPOINT_HOST_REFUSED,
  HEADERS_TIMEOUT_MS,
  MAX_LISTING_BYTES,
  boundedText,
  classifyResponse,
  hasUploadBytes,
  headersWithin,
  localHttpAllowed,
  parseRetryAfter,
  parseServiceUrl,
  uncachedFetch,
  cacheModeFor,
  UPLOAD_MIN_BYTES_PER_SECOND,
  uploadDeadlineMs,
  withRetry,
  type LocalHttpVars,
} from "../../../src/providers/http.js";
import { MAX_REQUEST_BODY } from "../../../shared/request-limit.js";
import { adapterCapabilities } from "../engine/helpers.js";
import {
  AuthExpired,
  Fatal,
  NotFound,
  ProviderError,
  RateLimited,
  Transient,
} from "../../../src/providers/types.js";

const noSleep = async (_ms: number) => {};

function res(status: number, body = "", headers: Record<string, string> = {}): Response {
  return new Response(status === 204 || status === 304 ? null : body, { status, headers });
}

describe("classifyResponse", () => {
  it("returns null only for 2xx", async () => {
    for (const status of [200, 201, 204, 206, 207]) {
      expect(await classifyResponse(res(status), "s3 GET")).toBeNull();
    }
  });

  it("maps every 3xx to Fatal: a redirect is never success (e.g. S3 301 PermanentRedirect, wrong region)", async () => {
    const body = "<Error><Code>PermanentRedirect</Code><Endpoint>b.s3.eu-west-1.amazonaws.com</Endpoint></Error>";
    for (const status of [301, 302, 304, 307]) {
      const err = await classifyResponse(res(status, body, { location: "https://elsewhere.example/x" }), "s3 HEAD");
      expect(err, String(status)).toBeInstanceOf(Fatal);
      expect(err?.retryable).toBe(false);
      expect(err?.status).toBe(status);
      expect(err?.message).toBe(status === 304 ? "s3 HEAD failed: HTTP 304" : `s3 HEAD failed: HTTP ${status} (PermanentRedirect)`);
      expect(err?.message).not.toContain("elsewhere");
    }
  });

  it("maps 403 InvalidObjectState (archived object) to Fatal, not AuthExpired", async () => {
    const body = "<Error><Code>InvalidObjectState</Code><Message>The operation is not valid for the object's storage class</Message></Error>";
    const err = await classifyResponse(res(403, body), "s3 GetObject");
    expect(err).toBeInstanceOf(Fatal);
    expect(err?.message).toBe("object is archived (e.g. Glacier) — restore it before transferring");
    expect(err?.code).toBe("InvalidObjectState");
    expect(err?.status).toBe(403);
  });

  it("maps 429 with Retry-After seconds to RateLimited with retryAfterMs", async () => {
    const err = await classifyResponse(res(429, "", { "Retry-After": "2" }), "s3 GET");
    expect(err).toBeInstanceOf(RateLimited);
    expect((err as RateLimited).retryAfterMs).toBe(2000);
    expect(err?.retryable).toBe(true);
  });

  it("parses the HTTP-date form of Retry-After", async () => {
    const when = new Date(Date.now() + 10_000).toUTCString(); // second resolution
    const err = await classifyResponse(res(429, "", { "Retry-After": when }), "webdav PUT");
    expect(err).toBeInstanceOf(RateLimited);
    const ms = (err as RateLimited).retryAfterMs!;
    expect(ms).toBeGreaterThan(8_000);
    expect(ms).toBeLessThanOrEqual(10_000);
  });

  it("parseRetryAfter handles seconds, dates in the past, and garbage", () => {
    const now = Date.parse("Wed, 21 Oct 2026 07:28:00 GMT");
    expect(parseRetryAfter("0", now)).toBe(0);
    expect(parseRetryAfter("120", now)).toBe(120_000);
    expect(parseRetryAfter("Wed, 21 Oct 2026 07:28:30 GMT", now)).toBe(30_000);
    expect(parseRetryAfter("Wed, 21 Oct 2026 07:27:00 GMT", now)).toBe(0);
    expect(parseRetryAfter("soon", now)).toBeNull();
    expect(parseRetryAfter("-5", now)).toBeNull();
    expect(parseRetryAfter(null, now)).toBeNull();
  });

  it("maps 429 without Retry-After to RateLimited with retryAfterMs null", async () => {
    const err = await classifyResponse(res(429), "s3 GET");
    expect(err).toBeInstanceOf(RateLimited);
    expect((err as RateLimited).retryAfterMs).toBeNull();
  });

  it("maps 401 and 403 to AuthExpired (not retryable)", async () => {
    for (const status of [401, 403]) {
      const err = await classifyResponse(res(status), "webdav PROPFIND");
      expect(err).toBeInstanceOf(AuthExpired);
      expect(err?.retryable).toBe(false);
    }
  });

  it("maps 404 to NotFound (not retryable)", async () => {
    const err = await classifyResponse(res(404), "s3 HEAD");
    expect(err).toBeInstanceOf(NotFound);
    expect(err?.retryable).toBe(false);
  });

  it("maps 5xx to Transient (retryable) and keeps a 503 Retry-After", async () => {
    for (const status of [500, 502, 503, 504]) {
      const err = await classifyResponse(res(status), "s3 PUT");
      expect(err).toBeInstanceOf(Transient);
      expect(err?.retryable).toBe(true);
    }
    const slow = await classifyResponse(res(503, "", { "Retry-After": "3" }), "s3 PUT");
    expect(slow).toBeInstanceOf(Transient);
    expect(slow?.retryAfterMs).toBe(3000);
  });

  it("maps other 4xx to Fatal (not retryable)", async () => {
    for (const status of [400, 405, 409, 411, 412, 416]) {
      const err = await classifyResponse(res(status), "webdav MKCOL");
      expect(err).toBeInstanceOf(Fatal);
      expect(err?.retryable).toBe(false);
    }
  });

  it("treats 408 and an S3 RequestTimeout as Transient", async () => {
    expect(await classifyResponse(res(408), "s3 PUT")).toBeInstanceOf(Transient);
    const body = "<Error><Code>RequestTimeout</Code><Message>idle</Message></Error>";
    expect(await classifyResponse(res(400, body), "s3 PUT")).toBeInstanceOf(Transient);
  });

  it("names the operation, status and S3 error code, never the body or URL", async () => {
    const body =
      '<?xml version="1.0"?><Error><Code>NoSuchKey</Code><Message>The key secret/plain-name.txt does not exist</Message><Key>secret/plain-name.txt</Key></Error>';
    const r = new Response(body, { status: 404 });
    const err = (await classifyResponse(r, "s3 GET object"))!;
    expect(err).toBeInstanceOf(NotFound);
    expect(err.message).toContain("s3 GET object");
    expect(err.message).toContain("404");
    expect(err.message).toContain("NoSuchKey");
    expect(err.code).toBe("NoSuchKey");
    expect(err.status).toBe(404);
    expect(err.message).not.toContain("plain-name");
    expect(err.message).not.toContain("http");
  });

  it("extracts a sabre/WebDAV exception name as the code", async () => {
    const body =
      '<?xml version="1.0" encoding="utf-8"?><d:error xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns"><s:exception>Sabre\\DAV\\Exception\\Conflict</s:exception><s:message>Parent of /secret does not exist</s:message></d:error>';
    const err = (await classifyResponse(new Response(body, { status: 409 }), "webdav PUT"))!;
    expect(err).toBeInstanceOf(Fatal);
    expect(err.code).toBe("Conflict");
    expect(err.message).not.toContain("secret");
  });

  // Audit B L2: an S3 or WebDAV server cannot pick a code the app's adapters mint, and with it
  // another storage type's fixed text (a pCloud folder too large, a Drive twin, a path pCloud
  // could not send); its error keeps the status only.
  it.each([...ADAPTER_CODES])("drops a server's own code %s, which only the app's adapters set", async (code) => {
    const s3 = (await classifyResponse(res(400, `<Error><Code>${code}</Code></Error>`), "s3 PUT"))!;
    expect(s3.code).toBeNull();
    expect(s3.message).toBe("s3 PUT failed: HTTP 400");
    const dav = `<d:error xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns"><s:exception>Sabre\\DAV\\${code}</s:exception></d:error>`;
    expect((await classifyResponse(res(409, dav), "webdav MOVE"))!.code).toBeNull();
    expect(serverCode(` ${code} `)).toBeNull();
  });

  it("keeps the codes servers send themselves", () => {
    for (const code of ["NoSuchKey", "InvalidObjectState", "QuotaExceeded", "EntityTooLarge", "FileLocked", "Conflict", "AccessDenied"]) {
      expect(serverCode(code)).toBe(code);
    }
    expect(serverCode("a b")).toBeNull();
    expect(serverCode(null)).toBeNull();
  });

  it("lists every code the engine and the adapters mint and read (audit B L2)", () => {
    const minted = [
      LINK_LOOP_CODE,
      STEP_TOO_SLOW_CODE,
      SOURCE_TOO_SLOW_CODE,
      DESTINATION_TOO_SLOW_CODE,
      EXPORT_TOO_LARGE_CODE,
      ...CONNECT_FATAL_CODES,
      ...Object.keys(OBJECT_ERROR_CODES),
      "folder_too_large",
      "path_too_long",
      "concurrent_create",
      "duplicate_name",
      "name_case_conflict",
      "not_a_file",
      "not_a_folder",
      "PutNotFound",
      "MoveNotFound",
      "PutNotVisibleYet",
      "MoveNotVisibleYet",
    ];
    for (const code of minted) expect(ADAPTER_CODES.has(code), code).toBe(true);
  });

  it("reads at most 2 KiB of the error body", async () => {
    let pulled = 0;
    const big = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1024;
        if (pulled > 64 * 1024) controller.close();
        else controller.enqueue(new Uint8Array(1024).fill(0x41));
      },
    });
    const err = await classifyResponse(new Response(big, { status: 500 }), "s3 GET");
    expect(err).toBeInstanceOf(Transient);
    expect(pulled).toBeLessThanOrEqual(4 * 1024); // 2 KiB plus stream look-ahead
  });

  it("ProviderError subclasses are ProviderErrors with their name set", () => {
    const e = new Transient("s3 GET failed: HTTP 500");
    expect(e).toBeInstanceOf(ProviderError);
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe("Transient");
    expect(new RateLimited("x", 5).retryAfterMs).toBe(5);
  });
});

describe("boundedText (M11)", () => {
  /** A body of `pieces` chunks of `size` bytes ("a"), with no Content-Length. */
  const streamed = (pieces: number, size: number) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          for (let i = 0; i < pieces; i++) c.enqueue(new Uint8Array(size).fill(0x61));
          c.close();
        },
      }),
    );

  it("reads a body up to the cap, decoding UTF-8 across chunk boundaries", async () => {
    expect(await boundedText(streamed(3, 4), "s3 ListObjectsV2", 12)).toBe("a".repeat(12));
    const euro = new TextEncoder().encode("€"); // three bytes, split over two chunks
    const split = new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(euro.subarray(0, 1));
          c.enqueue(euro.subarray(1));
          c.close();
        },
      }),
    );
    expect(await boundedText(split, "webdav PROPFIND", 3)).toBe("€");
  });

  it("fails Fatal past the cap, whether or not the size was declared", async () => {
    const e1 = await boundedText(streamed(4, 4), "s3 ListObjectsV2", 12).catch((e: unknown) => e);
    expect(e1).toBeInstanceOf(Fatal);
    expect((e1 as Error).message).toBe("s3 ListObjectsV2 response is too large");
    // Refused from its declared size alone, before any byte is read.
    const declared = { headers: new Headers({ "content-length": String(MAX_LISTING_BYTES + 1) }), body: null } as unknown as Response;
    const e2 = await boundedText(declared, "webdav PROPFIND").catch((e: unknown) => e);
    expect(e2).toBeInstanceOf(Fatal);
    expect((e2 as Error).message).toBe("webdav PROPFIND response is too large");
  });
});

describe("withRetry", () => {
  it("retries a Transient twice, then returns the result", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const result = await withRetry(
      async () => {
        calls++;
        if (calls <= 2) throw new Transient("s3 GET failed: HTTP 503");
        return "ok";
      },
      { sleep: async (ms) => void sleeps.push(ms) },
    );
    expect(result).toBe("ok");
    expect(calls).toBe(3);
    expect(sleeps).toHaveLength(2);
  });

  for (const [name, make] of [
    ["AuthExpired", () => new AuthExpired("webdav GET failed: HTTP 401")],
    ["NotFound", () => new NotFound("s3 GET failed: HTTP 404")],
    ["Fatal", () => new Fatal("s3 PUT failed: HTTP 400")],
  ] as const) {
    it(`never retries ${name}`, async () => {
      let calls = 0;
      await expect(
        withRetry(
          async () => {
            calls++;
            throw make();
          },
          { sleep: noSleep },
        ),
      ).rejects.toBeInstanceOf(ProviderError);
      expect(calls).toBe(1);
    });
  }

  it("never retries an unknown error", async () => {
    let calls = 0;
    const boom = new Error("bug");
    await expect(
      withRetry(
        async () => {
          calls++;
          throw boom;
        },
        { sleep: noSleep },
      ),
    ).rejects.toBe(boom);
    expect(calls).toBe(1);
  });

  it("caps the number of attempts (default 4) and rethrows the last error", async () => {
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          throw new Transient(`attempt ${calls}`);
        },
        { sleep: noSleep },
      ),
    ).rejects.toThrow("attempt 4");
    expect(calls).toBe(4);

    calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          throw new Transient("x");
        },
        { attempts: 2, sleep: noSleep },
      ),
    ).rejects.toBeInstanceOf(Transient);
    expect(calls).toBe(2);
  });

  it("honours retryAfterMs, capped at maxMs", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    await withRetry(
      async () => {
        calls++;
        if (calls === 1) throw new RateLimited("s3 GET failed: HTTP 429", 2000);
        if (calls === 2) throw new RateLimited("s3 GET failed: HTTP 429", 120_000);
        return 1;
      },
      { sleep: async (ms) => void sleeps.push(ms), maxMs: 30_000 },
    );
    expect(sleeps).toEqual([2000, 30_000]);
  });

  it("uses exponential backoff with full jitter, capped at maxMs", async () => {
    const sleeps: number[] = [];
    await expect(
      withRetry(
        async () => {
          throw new Transient("x");
        },
        {
          attempts: 6,
          baseMs: 500,
          maxMs: 3000,
          random: () => 0.999999,
          sleep: async (ms) => void sleeps.push(ms),
        },
      ),
    ).rejects.toBeInstanceOf(Transient);
    // ceilings 500, 1000, 2000, 3000 (capped), 3000
    expect(sleeps.map((s) => Math.round(s))).toEqual([500, 1000, 2000, 3000, 3000]);

    const zero: number[] = [];
    await expect(
      withRetry(
        async () => {
          throw new Transient("x");
        },
        { random: () => 0, sleep: async (ms) => void zero.push(ms) },
      ),
    ).rejects.toBeInstanceOf(Transient);
    expect(zero).toEqual([0, 0, 0]);
  });

  it("treats a TypeError from fetch as Transient and surfaces it typed", async () => {
    let calls = 0;
    const result = await withRetry(
      async () => {
        calls++;
        if (calls === 1) throw new TypeError("Network connection lost.");
        return "ok";
      },
      { sleep: noSleep },
    );
    expect(result).toBe("ok");

    await expect(
      withRetry(
        async () => {
          throw new TypeError("Network connection lost.");
        },
        { sleep: noSleep },
      ),
    ).rejects.toBeInstanceOf(Transient);
  });
});

describe("headersWithin and hasUploadBytes (C2 L-4, R18)", () => {
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  async function rejection(p: Promise<unknown>): Promise<unknown> {
    try {
      await p;
    } catch (e) {
      return e;
    }
    throw new Error("expected a rejection");
  }

  it("a response in time passes through; the timer is cleared, so its signal never aborts (the body is never cut)", async () => {
    const signals: AbortSignal[] = [];
    const answer = new Response("body");
    const got = await headersWithin("op", 30, undefined, async (signal) => {
      signals.push(signal);
      return answer;
    });
    expect(got).toBe(answer);
    await wait(80);
    expect(signals[0]!.aborted).toBe(false);
    expect(await got.text()).toBe("body");
  });

  it("a fetch that never answers fails Transient 'timed out' without a cause, and its request is aborted", async () => {
    const signals: AbortSignal[] = [];
    const e = await rejection(
      headersWithin("gdrive files.list", 20, undefined, (signal) => {
        signals.push(signal);
        return new Promise<Response>(() => {});
      }),
    );
    expect(e).toBeInstanceOf(Transient);
    expect((e as Transient).message).toBe("gdrive files.list failed: timed out");
    expect((e as Transient).cause).toBeUndefined();
    expect(signals[0]!.aborted).toBe(true);
  });

  it("a fetch that ignores its signal is given up on too, and a response that arrives after all is cancelled unread", async () => {
    let cancelled = false;
    const late = new Response(
      new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
      }),
    );
    const e = await rejection(headersWithin("op", 20, undefined, () => wait(60).then(() => late)));
    expect((e as Transient).message).toBe("op failed: timed out");
    await wait(100);
    expect(cancelled).toBe(true);
  });

  it("a network error, and a TimeoutError or AbortError that is not the timer's, is 'network error'; a ProviderError passes through", async () => {
    for (const failure of [
      new TypeError("connection reset"),
      new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      new DOMException("timed out", "AbortError"),
    ]) {
      const e = await rejection(headersWithin("op", 60_000, undefined, () => Promise.reject(failure)));
      expect(e, String(failure)).toBeInstanceOf(Transient);
      expect((e as Transient).message, String(failure)).toBe("op failed: network error");
      expect((e as Transient).cause, String(failure)).toBeUndefined();
    }
    const own = new Fatal("op: refused");
    expect(await rejection(headersWithin("op", 60_000, undefined, () => Promise.reject(own)))).toBe(own);
    // A `send` that throws instead of returning a rejected promise is handled the same way.
    const thrown = await rejection(
      headersWithin("op", 60_000, undefined, () => {
        throw new TypeError("bad request");
      }),
    );
    expect((thrown as Transient).message).toBe("op failed: network error");
  });

  it("the caller's own signal aborts the request, and that abort is not reported as a timeout", async () => {
    const outer = new AbortController();
    const signals: AbortSignal[] = [];
    const pending = headersWithin("op", 60_000, outer.signal, (signal) => {
      signals.push(signal);
      return new Promise<Response>((_, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    });
    await wait(10);
    outer.abort();
    const e = await rejection(pending);
    expect((e as Transient).message).toBe("op failed: network error");
    expect(signals[0]!.aborted).toBe(true);
  });

  it("only a non-empty byte array is upload bytes; a JSON string body is not", () => {
    expect(hasUploadBytes(new Uint8Array(1))).toBe(true);
    expect(hasUploadBytes(new Uint8Array(0))).toBe(false);
    expect(hasUploadBytes('{"name":"a"}')).toBe(false);
    expect(hasUploadBytes(null)).toBe(false);
    expect(hasUploadBytes(undefined)).toBe(false);
  });

  it("the defaults: 2 minutes, 5 with upload bytes; one stuck fragment stays under half the one-hour step", () => {
    expect(HEADERS_TIMEOUT_MS).toBe(2 * 60_000);
    expect(BODY_HEADERS_TIMEOUT_MS).toBe(5 * 60_000);
    expect(4 * BODY_HEADERS_TIMEOUT_MS + 3 * HEADERS_TIMEOUT_MS + 3 * 30_000).toBe(27.5 * 60_000);
    expect(4 * HEADERS_TIMEOUT_MS + 3 * 30_000).toBe(9.5 * 60_000);
  });
});

describe("uploadDeadlineMs (plan 2026-11-29-pcloud-api, 10.7, R26): an upload's deadline by its size, for the adapters and the part watch", () => {
  const ONE_MBIT = { bytesPerSecond: 125_000, floorMs: 300_000 };

  it("is the floor up to 37,500,000 bytes, then the body at 1 Mbit/s: 805,320 ms for MAX_REQUEST_BODY", () => {
    expect(UPLOAD_MIN_BYTES_PER_SECOND).toBe(125_000);
    expect(BODY_HEADERS_TIMEOUT_MS).toBe(ONE_MBIT.floorMs);
    expect(MAX_REQUEST_BODY).toBe(100_664_928);
    expect(uploadDeadlineMs(ONE_MBIT, 1)).toBe(300_000);
    expect(uploadDeadlineMs(ONE_MBIT, 16 * 1024 * 1024)).toBe(300_000);
    expect(uploadDeadlineMs(ONE_MBIT, 37_500_000)).toBe(300_000);
    expect(uploadDeadlineMs(ONE_MBIT, 37_500_001)).toBe(300_001);
    expect(uploadDeadlineMs(ONE_MBIT, MAX_REQUEST_BODY)).toBe(805_320);
    // A 96 MiB part (plan row 4): 805,307 ms, so the watch's deadline is 835.307 s after its first byte was asked for.
    expect(uploadDeadlineMs(ONE_MBIT, 100_663_296)).toBe(805_307);
    // Another floor or pace is taken as it is.
    expect(uploadDeadlineMs({ bytesPerSecond: 1_000, floorMs: 20 }, 5_000)).toBe(5_000);
    expect(uploadDeadlineMs({ bytesPerSecond: 1_000, floorMs: 20 }, 1)).toBe(20);
  });

  it("Dropbox and pCloud declare the upload deadline of 1 Mbit/s and 5 minutes; S3, WebDAV, SFTP, Google Drive and OneDrive declare none", async () => {
    const caps = await adapterCapabilities();
    expect(caps.dropbox.uploadDeadline).toEqual(ONE_MBIT);
    expect(caps.pcloud.uploadDeadline).toEqual(ONE_MBIT);
    for (const t of ["s3", "webdav", "sftp", "gdrive", "onedrive"] as const) expect(caps[t].uploadDeadline, t).toBeUndefined();
  });
});

describe("parseServiceUrl", () => {
  const LOCAL_HTTP = ["http://localhost:9000", "http://127.0.0.1/dav/", "http://s3.fake.test", "http://dav.fake.test/dav/"];

  it("accepts https and rejects other schemes, credentials, queries and fragments", () => {
    const vars = {};
    expect(parseServiceUrl("https://s3.eu-west-1.amazonaws.com", vars)).toHaveProperty("url");
    expect(parseServiceUrl("https://s3.fake.test:9000", vars)).toHaveProperty("url");
    expect(parseServiceUrl("not a url", vars)).toEqual({ problem: "is not a valid URL" });
    expect(parseServiceUrl("ftp://x.com", vars)).toEqual({ problem: "must be an https URL" });
    for (const url of ["https://u:p@x.com", "https://x.com/?q=1", "https://x.com/#f"]) {
      expect(parseServiceUrl(url, vars), url).toEqual({ problem: "must not contain credentials, a query or a fragment" });
    }
  });

  it("rejects plain http to every host without ALLOW_LOCAL_HTTP (production)", () => {
    for (const vars of [{}, { ALLOW_LOCAL_HTTP: "false" }, { ALLOW_LOCAL_HTTP: "1" }, { DEV_BYPASS_ACCESS: "true" }]) {
      expect(localHttpAllowed(vars), JSON.stringify(vars)).toBe(false);
      for (const url of [...LOCAL_HTTP, "http://example.com"]) {
        expect(parseServiceUrl(url, vars), `${url} ${JSON.stringify(vars)}`).toEqual({ problem: "must be an https URL" });
      }
    }
  });

  it("allows plain http only to local hosts with ALLOW_LOCAL_HTTP=true (tests, local dev)", () => {
    const vars = { ALLOW_LOCAL_HTTP: "true" };
    expect(localHttpAllowed(vars)).toBe(true);
    for (const url of LOCAL_HTTP) expect(parseServiceUrl(url, vars), url).toHaveProperty("url");
    for (const url of ["http://example.com", "http://localhost.evil.com", "http://fake.test.evil.com"]) {
      expect(parseServiceUrl(url, vars), url).toEqual({ problem: "must be an https URL" });
    }
  });

  it("reads the flag from the Worker's env by default (this test run sets it)", () => {
    expect(env.ALLOW_LOCAL_HTTP).toBe("true");
    expect(parseServiceUrl("http://s3.fake.test")).toHaveProperty("url");
  });
});

describe("parseServiceUrl: public hosts only (audit B L1, C L-1; host-rules.ts)", () => {
  const PROD: LocalHttpVars = {};
  const LOCAL: LocalHttpVars = { ALLOW_LOCAL_HTTP: "true" };
  const REFUSED = { problem: ENDPOINT_HOST_REFUSED, hostNotAllowed: true };

  /** Refused whatever ALLOW_LOCAL_HTTP says. */
  const ALWAYS_REFUSED = [
    "https://10.0.0.5",
    "https://172.16.0.1",
    "https://192.168.1.1",
    "https://169.254.169.254",
    "https://100.64.0.1",
    "https://0.0.0.0",
    "https://127.0.0.2",
    "https://198.18.0.1",
    "https://192.0.2.1",
    "https://224.0.0.1",
    "https://167772165", // 10.0.0.5 in decimal
    "https://0xa000005",
    "https://012.0.0.5",
    "https://10.0.0.%35",
    "https://[::1]",
    "https://[0:0:0:0:0:0:0:1]",
    "https://[::ffff:10.0.0.1]",
    "https://[::ffff:a00:1]",
    "https://[64:ff9b::a00:1]",
    "https://[2002:a00:1::]",
    "https://[2001::1]",
    "https://[fe80::1]",
    "https://[fd00::1]",
    "https://[ff02::1]",
    "https://[2001:db8::1]",
    "https://foo.localhost",
    "https://nas.local",
    "https://db.internal",
    "https://nas.lan",
    "https://router.home.arpa",
    "https://nas",
    "https://localhost.",
  ];
  /** Refused without ALLOW_LOCAL_HTTP. */
  const LOOPBACK = [
    "https://localhost",
    "https://LOCALHOST",
    "https://127.0.0.1",
    "https://127.1",
    "https://2130706433",
    "https://0x7f000001",
    "https://0x7f.1",
    "https://0177.0.0.1",
    "https://127.0.0.%31",
    "https://[::ffff:127.0.0.1]",
    "https://[::ffff:7f00:1]",
  ];
  /** Refused even with ALLOW_LOCAL_HTTP: the exception compares the host literal before any address parsing. */
  const LOOPBACK_UNDER_LOCAL = [
    "https://[::1]",
    "https://127.0.0.2",
    "https://[::ffff:127.0.0.1]",
    "https://[::ffff:7f00:1]",
    "https://[64:ff9b::7f00:1]",
    "https://localhost.",
    "https://foo.localhost",
  ];
  const withPort = (urls: string[]) => urls.flatMap((u) => [u, `${u}:9000`]);

  it("parseServiceUrl refuses every private, loopback, link-local, CGNAT, documentation and local-name host, in every spelling", () => {
    for (const vars of [PROD, LOCAL]) {
      for (const url of withPort(ALWAYS_REFUSED)) {
        expect(parseServiceUrl(url, vars), `${url} ${JSON.stringify(vars)}`).toEqual(REFUSED);
      }
    }
  });

  it("without ALLOW_LOCAL_HTTP, localhost and loopback are refused in every spelling", () => {
    for (const vars of [PROD, { ALLOW_LOCAL_HTTP: "false" }, { ALLOW_LOCAL_HTTP: "TRUE" }]) {
      for (const url of withPort(LOOPBACK)) {
        expect(parseServiceUrl(url, vars), `${url} ${JSON.stringify(vars)}`).toEqual(REFUSED);
      }
    }
  });

  it("under ALLOW_LOCAL_HTTP exactly localhost and 127.0.0.1 pass, over http and https", () => {
    const pass = [
      "https://localhost",
      "https://localhost:9000/dav/",
      "http://localhost:9000",
      "https://LOCALHOST", // the URL parser lower-cases it to localhost
      "https://127.0.0.1",
      "https://127.0.0.1:9000",
      "http://127.0.0.1:9000/dav/",
      // Spellings the URL parser turns into 127.0.0.1 are 127.0.0.1.
      "https://127.1",
      "https://0x7f000001",
      "http://2130706433:9000",
    ];
    for (const url of pass) {
      const parsed = parseServiceUrl(url, LOCAL);
      expect(parsed, url).toHaveProperty("url");
      expect(["localhost", "127.0.0.1"], url).toContain((parsed as { url: URL }).url.hostname);
    }
  });

  it("under ALLOW_LOCAL_HTTP every other loopback spelling stays refused", () => {
    for (const url of withPort(LOOPBACK_UNDER_LOCAL)) {
      expect(parseServiceUrl(url, LOCAL), url).toEqual(REFUSED);
    }
    // Plain http to them is still refused by the scheme rule first.
    expect(parseServiceUrl("http://[::1]:9000", LOCAL)).toEqual({ problem: "must be an https URL" });
  });

  it("public names and public literals pass", () => {
    const pass = [
      "https://s3.eu-west-1.amazonaws.com",
      "https://0123456789abcdef.r2.cloudflarestorage.com",
      "https://dav.example.com:8443/dav/",
      "https://8.8.8.8",
      "https://[2001:4860:4860::8888]",
      "https://s3.fake.test",
      "https://104.16.0.1", // a Cloudflare literal: left to the platform for HTTP (SFTP refuses it)
    ];
    for (const vars of [PROD, LOCAL]) {
      for (const url of pass) expect(parseServiceUrl(url, vars), `${url} ${JSON.stringify(vars)}`).toHaveProperty("url");
    }
  });

  it("the unroutable special-purpose IPv6 blocks are refused (discard-only, benchmarking, ORCHID, RFC 9637 documentation, SRv6 SIDs)", () => {
    const refused = [
      "https://[100::1]",
      "https://[100::ffff:ffff:ffff:ffff]",
      "https://[2001:2::1]",
      "https://[2001:2:0:ffff::1]",
      "https://[2001:10::1]",
      "https://[2001:1f::1]",
      "https://[2001:20::1]",
      "https://[2001:2f:ffff::1]",
      "https://[3fff::1]",
      "https://[3fff:fff:ffff::1]",
      "https://[5f00::1]",
      "https://[5f00:ffff::1]",
    ];
    for (const vars of [PROD, LOCAL]) {
      for (const url of withPort(refused)) {
        expect(parseServiceUrl(url, vars), `${url} ${JSON.stringify(vars)}`).toEqual(REFUSED);
      }
    }
    // The neighbours just outside each block stay public.
    const edges = ["https://[100:0:0:1::1]", "https://[2001:2:1::1]", "https://[2001:f::1]", "https://[2001:30::1]", "https://[3fff:1000::1]", "https://[5f01::1]"];
    for (const url of edges) expect(parseServiceUrl(url, PROD), url).toHaveProperty("url");
  });

  it("the refusal text never contains the host", () => {
    const cases: [string, LocalHttpVars][] = [
      ...withPort(ALWAYS_REFUSED).flatMap((u): [string, LocalHttpVars][] => [[u, PROD], [u, LOCAL]]),
      ...withPort(LOOPBACK).map((u): [string, LocalHttpVars] => [u, PROD]),
      ...withPort(LOOPBACK_UNDER_LOCAL).map((u): [string, LocalHttpVars] => [u, LOCAL]),
    ];
    for (const [url, vars] of cases) {
      const parsed = parseServiceUrl(url, vars);
      expect(parsed, url).toHaveProperty("problem");
      const { problem } = parsed as { problem: string };
      const hostname = new URL(url).hostname;
      for (const h of new Set([hostname, hostname.replace(/^\[|\]$/g, "")])) {
        expect(problem, url).not.toContain(h);
      }
    }
  });
});

describe("uncachedFetch (bug 2026-11-30: Cloudflare's cache turned a signed HEAD of a .bin into a GET)", () => {
  /** An inner fetch that records exactly what it was handed. */
  function recorder() {
    const calls: { input: RequestInfo | URL; init: RequestInit | undefined }[] = [];
    const inner = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input, init });
      return new Response("ok");
    }) as typeof fetch;
    return { calls, f: uncachedFetch(inner) };
  }

  it("a lone Request without a cache mode goes on as one Request with no-store; a HEAD stays a HEAD, its headers, redirect and signal kept", async () => {
    const { calls, f } = recorder();
    const signal = new AbortController().signal;
    const req = new Request("https://s3.fake.test/b/k.bin", {
      method: "HEAD",
      headers: { authorization: "AWS4-HMAC-SHA256 x", "x-amz-date": "20261130T000000Z" },
      redirect: "manual",
      signal,
    });
    await f(req);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init).toBeUndefined();
    const sent = calls[0]!.input as Request;
    expect(sent).toBeInstanceOf(Request);
    expect(sent.cache).toBe("no-store");
    expect(sent.method).toBe("HEAD");
    expect(sent.url).toBe("https://s3.fake.test/b/k.bin");
    expect(sent.redirect).toBe("manual");
    expect(sent.headers.get("authorization")).toBe("AWS4-HMAC-SHA256 x");
    expect(sent.headers.get("x-amz-date")).toBe("20261130T000000Z");
  });

  it("a lone Request of any other method goes on as it is (the same object, no cache mode, its body unread): no-store would only add a Cache-Control S3 keeps as metadata", async () => {
    const { calls, f } = recorder();
    for (const method of ["PUT", "POST", "DELETE", "PROPFIND", "MKCOL", "MOVE", "COPY"]) {
      const req = new Request("https://dav.fake.test/dav/a.bin", { method, body: method === "DELETE" ? null : "bytes-1", redirect: "manual" });
      await f(req);
      const last = calls[calls.length - 1]!;
      expect(last.input, method).toBe(req);
      expect(last.init, method).toBeUndefined();
      expect(req.cache, method).toBeUndefined();
      expect(req.headers.get("cache-control"), method).toBeNull();
      expect(req.bodyUsed, method).toBe(false);
    }
    expect(await (calls[0]!.input as Request).text()).toBe("bytes-1");
  });

  it("a Request that already has no-store is passed on as it is (the same object)", async () => {
    const { calls, f } = recorder();
    const req = new Request("https://s3.fake.test/b/k.bin", { method: "HEAD", cache: "no-store" });
    await f(req);
    expect(calls[0]!.input).toBe(req);
    expect(calls[0]!.init).toBeUndefined();
  });

  it("a URL with a GET or HEAD init goes on with the same init plus no-store; a Request with an init too; no init is a GET", async () => {
    const { calls, f } = recorder();
    const signal = new AbortController().signal;
    const init: RequestInit = { method: "GET", headers: { range: "bytes=0-0" }, redirect: "manual", signal };
    await f("https://graph.microsoft.com/v1.0/drives/d/items/i/content", init);
    expect(calls[0]!.input).toBe("https://graph.microsoft.com/v1.0/drives/d/items/i/content");
    expect(calls[0]!.init).toEqual({ ...init, cache: "no-store" });
    expect(calls[0]!.init!.signal).toBe(signal);
    expect(init.cache).toBeUndefined(); // the caller's init is not changed
    const req = new Request("https://graph.microsoft.com/v1.0/me/drive");
    await f(req, { method: "HEAD" });
    expect(calls[1]!.input).toBe(req);
    expect(calls[1]!.init).toEqual({ method: "HEAD", cache: "no-store" });
    await f("https://www.googleapis.com/drive/v3/about");
    expect(calls[2]!.init).toEqual({ cache: "no-store" });
    // A Request whose own method is GET, with an init that names none: the Request's method counts.
    const get = new Request("https://s3.fake.test/b/k.bin");
    await f(get, { redirect: "manual" });
    expect(calls[3]!.init).toEqual({ redirect: "manual", cache: "no-store" });
    // A lower-case method is the same method.
    await f("https://s3.fake.test/b/k.bin", { method: "head" });
    expect(calls[4]!.init).toEqual({ method: "head", cache: "no-store" });
  });

  it("a URL or Request with an init of any other method goes on with the same init, unchanged (the same object, no cache mode)", async () => {
    const { calls, f } = recorder();
    const signal = new AbortController().signal;
    const init: RequestInit = { method: "POST", headers: { "content-type": "application/json" }, body: "null", redirect: "manual", signal };
    await f("https://api.dropboxapi.com/2/files/get_metadata", init);
    expect(calls[0]!.input).toBe("https://api.dropboxapi.com/2/files/get_metadata");
    expect(calls[0]!.init).toBe(init);
    expect(init.cache).toBeUndefined();
    // The init's method counts over the Request's.
    const req = new Request("https://s3.fake.test/b/k.bin");
    const put: RequestInit = { method: "PUT", body: "x" };
    await f(req, put);
    expect(calls[1]!.input).toBe(req);
    expect(calls[1]!.init).toBe(put);
    expect(put.cache).toBeUndefined();
    // A Request whose own method is DELETE, with an init that names none.
    const del = new Request("https://s3.fake.test/b/k.bin", { method: "DELETE" });
    const bare: RequestInit = { redirect: "manual" };
    await f(del, bare);
    expect(calls[2]!.init).toBe(bare);
    expect(bare.cache).toBeUndefined();
  });

  it("cacheModeFor: no-store for GET and HEAD (any case), nothing for every other method", () => {
    expect(cacheModeFor("GET")).toEqual({ cache: "no-store" });
    expect(cacheModeFor("HEAD")).toEqual({ cache: "no-store" });
    expect(cacheModeFor("head")).toEqual({ cache: "no-store" });
    for (const m of ["PUT", "POST", "DELETE", "PATCH", "PROPFIND", "MKCOL", "MOVE", "COPY", "OPTIONS"]) {
      expect(cacheModeFor(m), m).toEqual({});
    }
  });

  it("with no inner fetch, the global fetch is looked up at each call (a spy installed later sees the request)", async () => {
    const f = uncachedFetch();
    const seen: (string | undefined)[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      seen.push(new Request(input as RequestInfo, init).cache);
      return new Response(null, { status: 204 });
    });
    try {
      expect((await f(new Request("https://s3.fake.test/b/x.zip", { method: "HEAD" }))).status).toBe(204);
      expect((await f("https://s3.fake.test/b/x.iso", { method: "GET" })).status).toBe(204);
      expect((await f("https://s3.fake.test/b/x.iso", { method: "PUT", body: "x" })).status).toBe(204);
    } finally {
      spy.mockRestore();
    }
    expect(seen).toEqual(["no-store", "no-store", undefined]);
  });
});
