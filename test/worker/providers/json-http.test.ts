import { describe, expect, it } from "vitest";
import { MAX_JSON_BYTES, boundedJson, jsonErrorCode, providerUrl } from "../../../src/providers/json-http.js";
import { Fatal } from "../../../src/providers/types.js";

const SECRET = "/Taxes/2026 return.pdf";

describe("jsonErrorCode", () => {
  it("jsonErrorCode reads Google and Graph error bodies and never returns free text", () => {
    const google = (errors: unknown[], status?: string) =>
      JSON.stringify({ error: { code: 403, message: `No access to ${SECRET}`, errors, ...(status ? { status } : {}) } });
    const graph = (error: Record<string, unknown>) => JSON.stringify({ error: { message: `Item ${SECRET} exists`, ...error } });

    // Google: the first reason, else the status; the numeric code is never taken.
    expect(jsonErrorCode(google([{ domain: "usageLimits", reason: "rateLimitExceeded", message: SECRET }]))).toBe(
      "rateLimitExceeded",
    );
    expect(jsonErrorCode(google([{ domain: "global", reason: "storageQuotaExceeded" }], "PERMISSION_DENIED"))).toBe(
      "storageQuotaExceeded",
    );
    expect(jsonErrorCode(google([{ message: SECRET }], "PERMISSION_DENIED"))).toBe("PERMISSION_DENIED");
    expect(jsonErrorCode(google([], "NOT_FOUND"))).toBe("NOT_FOUND");
    expect(jsonErrorCode(google([{ reason: "Rate limit exceeded for /a/b" }]))).toBeNull();

    // Graph: the code, else the innermost innerError code; innerError metadata is ignored.
    expect(
      jsonErrorCode(graph({ code: "nameAlreadyExists", innerError: { date: "2026-11-12T00:00:00", "request-id": "abc" } })),
    ).toBe("nameAlreadyExists");
    expect(jsonErrorCode(graph({ innerError: { code: "quotaLimitReached" } }))).toBe("quotaLimitReached");
    expect(
      jsonErrorCode(graph({ code: "a path /x", innererror: { code: "fileValidation", innererror: { code: "fileExtensionNotAllowed" } } })),
    ).toBe("fileExtensionNotAllowed");
    // The copy monitor's failed status has the same shape.
    expect(jsonErrorCode(JSON.stringify({ status: "failed", error: { code: "nameAlreadyExists", message: SECRET } }))).toBe(
      "nameAlreadyExists",
    );

    // No usable identifier: null, never the text.
    for (const body of [
      "",
      "<html>Bad gateway</html>",
      "null",
      "[]",
      JSON.stringify({ error: { message: SECRET } }),
      JSON.stringify({ error: { code: SECRET } }),
      JSON.stringify({ error: { code: "x".repeat(65) } }),
      JSON.stringify({ error: "invalid_grant", error_description: SECRET }),
      JSON.stringify({ message: SECRET }),
    ]) {
      expect(jsonErrorCode(body), body).toBeNull();
    }
  });
});

describe("boundedJson", () => {
  it("parses a JSON body, and fails Fatal past the limit or on a body that is not JSON, without the body in the message", async () => {
    expect(await boundedJson<{ id: string }>(new Response(JSON.stringify({ id: "f1" })), "gdrive files.get")).toEqual({ id: "f1" });

    const big = await boundedJson(new Response(JSON.stringify({ name: SECRET.repeat(10) })), "gdrive files.get", 64).catch(
      (e: unknown) => e,
    );
    expect(big).toBeInstanceOf(Fatal);
    expect((big as Fatal).message).toBe("gdrive files.get response is too large");

    // A declared length past the default limit fails before anything is read.
    const declaredRes = { headers: new Headers({ "content-length": String(MAX_JSON_BYTES + 1) }), body: null } as unknown as Response;
    const declared = await boundedJson(declaredRes, "onedrive GET item").catch((e: unknown) => e);
    expect(declared).toBeInstanceOf(Fatal);
    expect((declared as Fatal).message).toBe("onedrive GET item response is too large");

    for (const body of ["", `<html>${SECRET}</html>`, `{"name": "${SECRET}"`]) {
      const e = await boundedJson(new Response(body), "onedrive GET item").catch((err: unknown) => err);
      expect(e, body).toBeInstanceOf(Fatal);
      expect((e as Fatal).message).toBe("onedrive GET item response is not JSON");
    }
  });
});

describe("providerUrl", () => {
  it("providerUrl refuses http, credentials and non-strings", () => {
    const op = "onedrive copy monitor";
    const unusable = `${op}: the provider returned an unusable URL`;

    const ok = providerUrl("https://upload.example.com/up/session?token=abc&x=1", op);
    expect(ok.href).toBe("https://upload.example.com/up/session?token=abc&x=1");
    expect(providerUrl("https://www.googleapis.com/upload/drive/v3/files?upload_id=1", op, {}).hostname).toBe("www.googleapis.com");

    // Plain http: only to a local host, and only under ALLOW_LOCAL_HTTP (set in the workerd tests).
    expect(providerUrl("http://up.graph.fake.test/s/1", op).hostname).toBe("up.graph.fake.test");
    const refused: { raw: unknown; vars?: { ALLOW_LOCAL_HTTP?: string } }[] = [
      { raw: "http://up.graph.fake.test/s/1", vars: {} },
      { raw: "http://localhost/s/1", vars: { ALLOW_LOCAL_HTTP: "false" } },
      { raw: "http://upload.example.com/s/1" },
      { raw: "ftp://upload.example.com/s/1" },
      { raw: "https://user:secret@upload.example.com/s/1" },
      { raw: "https://:secret@upload.example.com/s/1" },
      { raw: "/relative/s/1" },
      { raw: "not a url" },
      { raw: 42 },
      { raw: null },
      { raw: undefined },
      { raw: { href: "https://upload.example.com/" } },
      { raw: ["https://upload.example.com/"] },
    ];
    for (const { raw, vars } of refused) {
      let err: unknown;
      try {
        providerUrl(raw, op, vars);
      } catch (e) {
        err = e;
      }
      expect(err, String(raw)).toBeInstanceOf(Fatal);
      expect((err as Fatal).message).toBe(unusable);
    }
  });
});

describe("providerUrl: public hosts only (audit B L1; host-rules.ts)", () => {
  const op = "onedrive upload";
  const unusable = `${op}: the provider returned an unusable URL`;
  /** The workerd test run's vars (vitest.worker.config.ts). */
  const TEST_VARS = { ALLOW_LOCAL_HTTP: "true" };

  it("providerUrl refuses a provider-returned URL on a private, loopback or local host", () => {
    const refused: { raw: string; vars: { ALLOW_LOCAL_HTTP?: string } }[] = [
      { raw: "https://10.0.0.5/x", vars: TEST_VARS },
      { raw: "https://10.0.0.5/x", vars: {} },
      { raw: "https://[::1]/x", vars: TEST_VARS },
      { raw: "https://[::1]/x", vars: {} },
      { raw: "https://localhost/x", vars: {} },
      { raw: "https://127.0.0.1/x", vars: {} },
      { raw: "https://[::ffff:127.0.0.1]/x", vars: TEST_VARS },
      { raw: "https://2130706433/x", vars: {} },
      { raw: "https://169.254.169.254/latest/meta-data/", vars: TEST_VARS },
      { raw: "https://nas.local/x", vars: TEST_VARS },
      { raw: "https://nas.local/x", vars: {} },
    ];
    for (const { raw, vars } of refused) {
      let err: unknown;
      try {
        providerUrl(raw, op, vars);
      } catch (e) {
        err = e;
      }
      expect(err, `${raw} ${JSON.stringify(vars)}`).toBeInstanceOf(Fatal);
      expect((err as Fatal).message).toBe(unusable);
    }
  });

  it("providerUrl still accepts public hosts and the fake Graph hosts", () => {
    const graph = "https://graph.microsoft.com/v1.0/drives/abc/items/def/content";
    expect(providerUrl(graph, op, {}).href).toBe(graph);
    expect(providerUrl(graph, op, TEST_VARS).href).toBe(graph);
    const data = "https://data.graph.fake.test/__data/upload/tok?x=1";
    expect(providerUrl(data, op, TEST_VARS).href).toBe(data);
    expect(providerUrl("https://up.graph.fake.test/s/1", op, TEST_VARS).hostname).toBe("up.graph.fake.test");
    expect(providerUrl("http://up.graph.fake.test/s/1", op, TEST_VARS).hostname).toBe("up.graph.fake.test");
    // Under the test vars, exactly localhost and 127.0.0.1 pass as well.
    expect(providerUrl("https://localhost/x", op, TEST_VARS).hostname).toBe("localhost");
    expect(providerUrl("http://127.0.0.1:8080/x", op, TEST_VARS).hostname).toBe("127.0.0.1");
  });
});
