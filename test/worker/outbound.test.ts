import { describe, expect, it } from "vitest";

// Outbound fetch from workerd goes to routeToFakes (vitest.worker.config.ts), never the network.
describe("outbound fetch routing", () => {
  it("routes s3.fake.test to the fake S3 server", async () => {
    // No SigV4 Authorization header: the fake answers like S3 does.
    const res = await fetch("https://s3.fake.test/bucket/key");
    expect(res.status).toBe(403);
    expect(await res.text()).toMatch(/<Code>AccessDenied<\/Code>/);
  });

  it("routes dav.fake.test to the fake WebDAV server", async () => {
    // No basic auth: the fake answers 401 with a Basic challenge.
    const res = await fetch("https://dav.fake.test/dav/");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/^Basic /);
  });

  it("(3C) routes the Google and Microsoft hosts to the fake token endpoint, Drive and Graph", async () => {
    // Token endpoints: a JSON body is not a token request (form-encoded only).
    for (const url of ["https://oauth2.googleapis.com/token", "https://login.microsoftonline.com/common/oauth2/v2.0/token"]) {
      const res = await fetch(url, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
      expect(res.status, url).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_request");
    }
    // Drive and Graph accept only tokens the fake token endpoint issued: an unknown one is 401.
    const drive = await fetch("https://www.googleapis.com/drive/v3/about?fields=user", { headers: { authorization: "Bearer not-issued" } });
    expect(drive.status).toBe(401);
    await drive.body?.cancel();
    const graph = await fetch("https://graph.microsoft.com/v1.0/me/drive", { headers: { authorization: "Bearer not-issued" } });
    expect(graph.status).toBe(401);
    expect(((await graph.json()) as { error: { code: string } }).error.code).toBe("InvalidAuthenticationToken");
    // Graph's data URLs reach the same fake: an unknown upload session is not a 502.
    const data = await fetch("https://data.graph.fake.test/__data/upload/none");
    expect(data.status).not.toBe(502);
    await data.body?.cancel();
  });

  it("(Dropbox) routes api.dropboxapi.com/oauth2/token to the fake token endpoint", async () => {
    // A JSON body is not a token request (form-encoded only); a form with an unknown code is
    // refused as Dropbox refuses it.
    const json = await fetch("https://api.dropboxapi.com/oauth2/token", {
      method: "POST",
      body: "{}",
      headers: { "content-type": "application/json" },
    });
    expect(json.status).toBe(400);
    expect(((await json.json()) as { error: string }).error).toBe("invalid_request");
    const unknown = await fetch("https://api.dropboxapi.com/oauth2/token", {
      method: "POST",
      body: new URLSearchParams({ grant_type: "authorization_code", code: "not-issued", client_id: "c", client_secret: "s" }).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    expect(unknown.status).toBe(400);
    expect(((await unknown.json()) as { error: string }).error).toBe("invalid_grant");
  });

  it("(Dropbox) routes the rest of api.dropboxapi.com, and content.dropboxapi.com, to the fake Dropbox", async () => {
    // Only tokens the fake token endpoint issued are live: an unknown one is 401 in Dropbox's shape.
    const auth = { authorization: "Bearer not-issued" };
    const account = await fetch("https://api.dropboxapi.com/2/users/get_current_account", {
      method: "POST",
      body: "null",
      headers: { ...auth, "content-type": "application/json" },
    });
    expect(account.status).toBe(401);
    expect(((await account.json()) as { error: { ".tag": string } }).error[".tag"]).toBe("invalid_access_token");
    const download = await fetch("https://content.dropboxapi.com/2/files/download", {
      method: "POST",
      headers: { ...auth, "dropbox-api-arg": JSON.stringify({ path: "/none/f" }) },
    });
    expect(download.status).toBe(401);
    await download.body?.cancel();
    // A content route on the API host is not found there, not a 502.
    const wrong = await fetch("https://api.dropboxapi.com/2/files/download", { method: "POST", headers: auth });
    expect(wrong.status).toBe(404);
    await wrong.body?.cancel();
  });

  it("(pCloud) routes /oauth2_token on api.pcloud.com and eapi.pcloud.com to the fake token endpoint", async () => {
    for (const host of ["api.pcloud.com", "eapi.pcloud.com"]) {
      const url = `https://${host}/oauth2_token`;
      // Stricter than pCloud: a body that is not a form, and a GET, are refused with 400.
      const json = await fetch(url, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
      expect(json.status, host).toBe(400);
      await json.body?.cancel();
      const get = await fetch(url);
      expect(get.status, host).toBe(400);
      await get.body?.cancel();
      // A client nobody registered: pCloud's answer to a wrong secret (HTTP 200, result 2093, X-Error).
      const unknown = await fetch(url, {
        method: "POST",
        body: new URLSearchParams({ client_id: `outbound-${host}`, client_secret: "s", code: "not-issued" }).toString(),
        headers: { "content-type": "application/x-www-form-urlencoded" },
      });
      expect(unknown.status, host).toBe(200);
      expect(unknown.headers.get("x-error"), host).toBe("2093");
      expect(((await unknown.json()) as { result: number }).result, host).toBe(2093);
    }
  });

  it("(pCloud) routes every other path of api.pcloud.com and eapi.pcloud.com to the fake pCloud, a token only in its own region, userinfo with the token's own userid; no other pcloud.com host", async () => {
    for (const host of ["api.pcloud.com", "eapi.pcloud.com"]) {
      // A token nobody issued: pCloud's refusal (HTTP 200, result 2094, X-Error), not a 502.
      const made = await fetch(`https://${host}/userinfo`, { headers: { authorization: "Bearer not-issued" } });
      expect(made.status, host).toBe(200);
      expect(made.headers.get("x-error"), host).toBe("2094");
      expect(((await made.json()) as { result: number }).result, host).toBe(2094);
      // No token: 1000.
      const none = await fetch(`https://${host}/userinfo`);
      expect(none.headers.get("x-error"), host).toBe("1000");
      await none.body?.cancel();
      // A method pCloud does not have: HTTP 404, an HTML page, no X-Error (support, 2026-12-08).
      const unknown = await fetch(`https://${host}/nosuchmethod`);
      expect(unknown.status, host).toBe(404);
      expect(unknown.headers.get("x-error"), host).toBeNull();
      await unknown.body?.cancel();
    }
    // A token the OAuth fake issued for the US region is live on api.pcloud.com and 2094 on eapi.pcloud.com,
    // and userinfo answers the userid its code was registered with (Task 3b: useridOf, wired to pcloudUseridOf).
    const clientId = `outbound-pcloud-${crypto.randomUUID()}`;
    const userid = "12345678901234567893";
    const json = { "content-type": "application/json" };
    const register = await fetch("https://oauth2.googleapis.com/__pcloud_code", {
      method: "POST",
      body: JSON.stringify({ code: `code-${clientId}`, clientId, clientSecret: "s", region: "us", userid }),
      headers: { "content-type": "application/json" },
    });
    expect(register.status).toBe(204);
    let token: string | undefined;
    try {
      const exchange = await fetch("https://api.pcloud.com/oauth2_token", {
        method: "POST",
        body: new URLSearchParams({ client_id: clientId, client_secret: "s", code: `code-${clientId}` }).toString(),
        headers: { "content-type": "application/x-www-form-urlencoded" },
      });
      const text = await exchange.text();
      token = /"access_token": "([^"]+)"/.exec(text)?.[1];
      expect(token).toBeDefined();
      const us = await fetch("https://api.pcloud.com/userinfo", { headers: { authorization: `Bearer ${token}` } });
      expect(us.headers.get("x-error")).toBeNull();
      const usText = await us.text();
      expect(usText).toMatch(/^\{\n\t"result": 0,/);
      expect(usText).toContain(`\n\t"userid": ${userid},\n`);
      const eu = await fetch("https://eapi.pcloud.com/userinfo", { headers: { authorization: `Bearer ${token}` } });
      expect(eu.headers.get("x-error")).toBe("2094");
      await eu.body?.cancel();
      // A userinfo fault scoped to this token is taken by the guarded instance, and touches this token only.
      const arm = await fetch("https://api.pcloud.com/__fault", {
        method: "POST",
        body: JSON.stringify({ method: "*", pathPrefix: "/userinfo:", accessToken: token, count: 1, result: 5000 }),
        headers: json,
      });
      expect(arm.status).toBe(204);
      const failing = await fetch("https://api.pcloud.com/userinfo", { headers: { authorization: `Bearer ${token}` } });
      expect(failing.headers.get("x-error")).toBe("5000");
      await failing.body?.cancel();
      const again = await fetch("https://api.pcloud.com/userinfo", { headers: { authorization: `Bearer ${token}` } });
      expect(again.headers.get("x-error")).toBeNull();
      await again.body?.cancel();
    } finally {
      for (const [url, body] of [
        ["https://oauth2.googleapis.com/__reset", { clientId }],
        ["https://api.pcloud.com/__reset", { accessToken: token ?? "none" }],
      ] as const) {
        const reset = await fetch(url, { method: "POST", body: JSON.stringify(body), headers: json });
        await reset.body?.cancel();
      }
    }
    // Nothing else under pcloud.com is routed: the authorize page is only ever a browser redirect,
    // and no content host is served.
    for (const url of ["https://my.pcloud.com/oauth2/authorize", "https://p-zzz9.pcloud.com/x", "https://pcloud.com/"]) {
      const res = await fetch(url);
      expect(res.status, url).toBe(502);
      await res.body?.cancel();
    }
  });

  it("answers any other host with 502", async () => {
    const res = await fetch("https://example.com/");
    expect(res.status).toBe(502);
  });
});
