import { beforeEach, describe, expect, it } from "vitest";
import {
  CONNECT_MEMO_KEY,
  CONNECT_MEMO_TTL_MS,
  clearMemo,
  draftFromMemo,
  dropStaleMemo,
  landedOnRemotes,
  readMemo,
  reconnectedRemoteId,
  REOPENED_NOTE,
  reopenedNote,
  resetFirstLoadForTests,
  RESTORED_NOTE,
  restoredNote,
  RESTORED_NOTE_REUSE,
  saveConnectMemo,
  saveReconnectMemo,
  shouldRestore,
  takeFirstLoad,
  type ConnectMemo,
} from "../../web/src/connect-memo.js";
import { emptyOAuthDraft, type OAuthDraft } from "../../web/src/oauth-form.js";
import { IMPORT_CONNECT_KEY, type FlagStore } from "../../web/src/settings-file.js";

/** An in-memory Storage stand-in. */
const memory = (): FlagStore & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
};

/** Every access throws (storage disabled, sandboxed, or full). */
const throwing: FlagStore = {
  getItem: () => {
    throw new Error("SecurityError");
  },
  setItem: () => {
    throw new Error("QuotaExceededError");
  },
  removeItem: () => {
    throw new Error("SecurityError");
  },
};

const T0 = 1_800_000_000_000;
const SECRET = "S3CR3T-never";
const REMOTE_ID = "1b0c6f2e-1d2a-4c3b-9e8f-0a1b2c3d4e5f";
const CONNECT_KEYS = ["appFrom", "at", "clientId", "encodeNames", "kind", "name", "tenant", "type", "v"];

/** A typed OneDrive connect, with a secret in the draft. */
const typedDraft = (): OAuthDraft => ({
  type: "onedrive",
  name: "  Work drive ",
  clientId: " 00000000-0000-0000-0000-000000000001 ",
  clientSecret: SECRET,
  tenant: " contoso.onmicrosoft.com ",
  encodeNames: false,
  appFrom: "",
});

/** A well-formed connect memo, as saveConnectMemo writes it. */
const goodConnect = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  v: 1,
  at: T0,
  kind: "connect",
  type: "gdrive",
  name: "Photos",
  clientId: "123.apps.googleusercontent.com",
  tenant: "consumers",
  encodeNames: true,
  appFrom: "",
  ...over,
});

describe("saveConnectMemo / readMemo: the connect form's non-secret fields", () => {
  it("never stores the client secret; writes exactly the memo's keys, trimmed; reads back; draftFromMemo empties the secret", () => {
    const store = memory();
    saveConnectMemo(store, typedDraft(), T0);
    const raw = store.data.get(CONNECT_MEMO_KEY)!;
    expect(raw).toBeDefined();
    expect(raw).not.toContain(SECRET);
    expect(raw).not.toContain("clientSecret");
    expect(raw.toLowerCase()).not.toContain("secret");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(CONNECT_KEYS);
    expect(parsed).toEqual({
      v: 1,
      at: T0,
      kind: "connect",
      type: "onedrive",
      name: "Work drive",
      clientId: "00000000-0000-0000-0000-000000000001",
      tenant: "contoso.onmicrosoft.com",
      encodeNames: false,
      appFrom: "",
    });
    // Only the memo's key was written: nothing else in the store holds the secret either.
    expect([...store.data.keys()]).toEqual([CONNECT_MEMO_KEY]);

    const memo = readMemo(store, T0 + 1000);
    expect(memo).toEqual(parsed);
    const base = { ...emptyOAuthDraft("onedrive"), clientSecret: "x" };
    const restored = draftFromMemo(memo as ConnectMemo, base);
    expect(restored).toEqual({
      type: "onedrive",
      name: "Work drive",
      clientId: "00000000-0000-0000-0000-000000000001",
      clientSecret: "",
      tenant: "contoso.onmicrosoft.com",
      encodeNames: false,
      appFrom: "",
    });
    expect(draftFromMemo(memo as ConnectMemo, emptyOAuthDraft("onedrive")).clientSecret).toBe("");
  });

  it("never reads the draft's secret (a getter that throws is not touched)", () => {
    const store = memory();
    const d = typedDraft();
    Object.defineProperty(d, "clientSecret", {
      get: () => {
        throw new Error("the secret was read");
      },
    });
    expect(() => saveConnectMemo(store, d, T0)).not.toThrow();
    expect(store.data.has(CONNECT_MEMO_KEY)).toBe(true);
  });

  it("a reuse draft stores no client ID and the default tenant, and the app's remote id", () => {
    const store = memory();
    saveConnectMemo(store, { ...typedDraft(), type: "gdrive", appFrom: REMOTE_ID, clientId: "typed-but-hidden", clientSecret: "" }, T0);
    const parsed = JSON.parse(store.data.get(CONNECT_MEMO_KEY)!) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(CONNECT_KEYS);
    expect(parsed["clientId"]).toBe("");
    expect(parsed["tenant"]).toBe("consumers");
    expect(parsed["appFrom"]).toBe(REMOTE_ID);
    expect(parsed["type"]).toBe("gdrive");
    const memo = readMemo(store, T0) as ConnectMemo;
    expect(draftFromMemo(memo, emptyOAuthDraft("gdrive"))).toMatchObject({ appFrom: REMOTE_ID, clientId: "", clientSecret: "" });
  });

  it("an app not chosen yet (null) is stored as by hand", () => {
    const store = memory();
    saveConnectMemo(store, { ...typedDraft(), appFrom: null }, T0);
    expect((JSON.parse(store.data.get(CONNECT_MEMO_KEY)!) as Record<string, unknown>)["appFrom"]).toBe("");
  });
});

describe("saveReconnectMemo", () => {
  it("stores the remote id and the box, nothing else", () => {
    const store = memory();
    saveReconnectMemo(store, REMOTE_ID, false, T0);
    const raw = store.data.get(CONNECT_MEMO_KEY)!;
    expect(JSON.parse(raw)).toStrictEqual({ v: 1, at: T0, kind: "reconnect", remoteId: REMOTE_ID, shareSecret: false });
    expect(Object.keys(JSON.parse(raw) as object).sort()).toEqual(["at", "kind", "remoteId", "shareSecret", "v"]);
    expect(readMemo(store, T0 + 1)).toStrictEqual({ v: 1, at: T0, kind: "reconnect", remoteId: REMOTE_ID, shareSecret: false });
  });
});

describe("readMemo is strict: anything else is void and removed", () => {
  const cases: [string, string][] = [
    ["one hour and 1 ms old", JSON.stringify(goodConnect({ at: T0 - CONNECT_MEMO_TTL_MS - 1 }))],
    ["a time in the future", JSON.stringify(goodConnect({ at: T0 + 1 }))],
    ["`at` a string", JSON.stringify(goodConnect({ at: String(T0) }))],
    ["`at` not finite", '{"v":1,"at":1e999,"kind":"connect","type":"gdrive","name":"a","clientId":"","tenant":"consumers","encodeNames":true,"appFrom":""}'],
    ["not JSON", "not json"],
    ["JSON null", "null"],
    ["a number", "42"],
    ["an array", JSON.stringify([goodConnect()])],
    ["v: 2", JSON.stringify(goodConnect({ v: 2 }))],
    ['kind: "other"', JSON.stringify(goodConnect({ kind: "other" }))],
    ['type: "s3"', JSON.stringify(goodConnect({ type: "s3" }))],
    ['type: "Dropbox" (not the type\'s spelling)', JSON.stringify(goodConnect({ type: "Dropbox" }))],
    ['type: "ftpx" (not a connected type)', JSON.stringify(goodConnect({ type: "ftpx" }))],
    ['type: "pCloud" (not the type\'s spelling)', JSON.stringify(goodConnect({ type: "pCloud" }))],
    ["type: a number", JSON.stringify(goodConnect({ type: 3 }))],
    ["a 101-character name", JSON.stringify(goodConnect({ name: "a".repeat(101) }))],
    ["a name with a control character", JSON.stringify(goodConnect({ name: "Pho\u0007tos" }))],
    ["a name that is not a string", JSON.stringify(goodConnect({ name: 5 }))],
    ["a 513-character client ID", JSON.stringify(goodConnect({ clientId: "a".repeat(513) }))],
    ["a client ID with a control character", JSON.stringify(goodConnect({ clientId: "a\nb" }))],
    ["a 129-character tenant", JSON.stringify(goodConnect({ tenant: "a".repeat(129) }))],
    ["a tenant with a control character", JSON.stringify(goodConnect({ tenant: "a\tb" }))],
    ['appFrom: "../x"', JSON.stringify(goodConnect({ appFrom: "../x" }))],
    ["appFrom: null", JSON.stringify(goodConnect({ appFrom: null }))],
    ["encodeNames a string", JSON.stringify(goodConnect({ encodeNames: "true" }))],
    ['remoteId: ""', JSON.stringify({ v: 1, at: T0, kind: "reconnect", remoteId: "", shareSecret: true })],
    ['remoteId: "../x"', JSON.stringify({ v: 1, at: T0, kind: "reconnect", remoteId: "../x", shareSecret: true })],
    ["shareSecret a number", JSON.stringify({ v: 1, at: T0, kind: "reconnect", remoteId: REMOTE_ID, shareSecret: 1 })],
    ["an extra key clientSecret", JSON.stringify(goodConnect({ clientSecret: "" }))],
    ["an extra key clientSecret on a reconnect", JSON.stringify({ v: 1, at: T0, kind: "reconnect", remoteId: REMOTE_ID, shareSecret: true, clientSecret: "x" })],
    ["an extra key x", JSON.stringify(goodConnect({ x: 1 }))],
    ["a key of the other shape", JSON.stringify(goodConnect({ remoteId: REMOTE_ID }))],
    ["an own __proto__ key", JSON.stringify(goodConnect()).replace(/^\{/, '{"__proto__":{},')],
    ["a missing key", JSON.stringify(Object.fromEntries(Object.entries(goodConnect()).filter(([k]) => k !== "tenant")))],
  ];

  for (const [label, raw] of cases) {
    it(`void: ${label}`, () => {
      const store = memory();
      store.data.set(CONNECT_MEMO_KEY, raw);
      expect(readMemo(store, T0)).toBeNull();
      expect(store.data.has(CONNECT_MEMO_KEY)).toBe(false);
    });
  }

  it("(Dropbox plan Task 8) a Dropbox connect round-trips: saved, read back, restored as a Dropbox form without the secret", () => {
    const store = memory();
    const draft: OAuthDraft = { ...emptyOAuthDraft("dropbox"), name: " Dropbox backup ", clientId: " dbxappkey01 ", clientSecret: SECRET };
    saveConnectMemo(store, draft, T0);
    const raw = store.data.get(CONNECT_MEMO_KEY) ?? "";
    expect(raw).not.toContain(SECRET);
    const memo = readMemo(store, T0 + 1);
    expect(memo).toStrictEqual({
      v: 1,
      at: T0,
      kind: "connect",
      type: "dropbox",
      name: "Dropbox backup",
      clientId: "dbxappkey01",
      tenant: "consumers",
      encodeNames: false,
      appFrom: "",
    });
    const restored = draftFromMemo(memo as ConnectMemo, emptyOAuthDraft("gdrive"));
    expect(restored).toEqual({ ...emptyOAuthDraft("dropbox"), name: "Dropbox backup", clientId: "dbxappkey01", appFrom: "" });
  });

  it("(pCloud plan Task 8) a pCloud connect round-trips: saved, read back, restored as a pCloud form without the secret, no tenant and no name option", () => {
    const store = memory();
    const draft: OAuthDraft = { ...emptyOAuthDraft("pcloud"), name: " pCloud backup ", clientId: " PcLoUdClIeNt01 ", clientSecret: SECRET };
    saveConnectMemo(store, draft, T0);
    const raw = store.data.get(CONNECT_MEMO_KEY) ?? "";
    expect(raw).not.toContain(SECRET);
    const memo = readMemo(store, T0 + 1);
    expect(memo).toStrictEqual({
      v: 1,
      at: T0,
      kind: "connect",
      type: "pcloud",
      name: "pCloud backup",
      clientId: "PcLoUdClIeNt01",
      tenant: "consumers",
      encodeNames: false,
      appFrom: "",
    });
    const restored = draftFromMemo(memo as ConnectMemo, emptyOAuthDraft("gdrive"));
    expect(restored).toEqual({ ...emptyOAuthDraft("pcloud"), name: "pCloud backup", clientId: "PcLoUdClIeNt01", appFrom: "" });
  });

  it("exactly one hour old is still read; a 100-character name and the longest client ID and tenant are read", () => {
    const store = memory();
    store.data.set(CONNECT_MEMO_KEY, JSON.stringify(goodConnect({ at: T0 - CONNECT_MEMO_TTL_MS })));
    expect(readMemo(store, T0)).toEqual(goodConnect({ at: T0 - CONNECT_MEMO_TTL_MS }));
    expect(store.data.has(CONNECT_MEMO_KEY)).toBe(true);

    const long = goodConnect({ type: "onedrive", name: "é".repeat(100), clientId: "a".repeat(512), tenant: "b".repeat(128) });
    store.data.set(CONNECT_MEMO_KEY, JSON.stringify(long));
    expect(readMemo(store, T0)).toEqual(long);
  });

  it("nothing stored is null and removes nothing else", () => {
    const store = memory();
    store.data.set(IMPORT_CONNECT_KEY, "kept");
    expect(readMemo(store, T0)).toBeNull();
    expect(store.data.get(IMPORT_CONNECT_KEY)).toBe("kept");
  });
});

describe("reconnectedRemoteId (pCloud plan Task 8: the note after a reconnect)", () => {
  const OTHER_ID = "2b0c6f2e-1d2a-4c3b-9e8f-0a1b2c3d4e5f";

  it("a success return whose memo is the reconnect of that same remote: its id; anything else: null", () => {
    const store = memory();
    saveReconnectMemo(store, REMOTE_ID, true, T0);
    expect(reconnectedRemoteId(readMemo(store, T0 + 1), REMOTE_ID)).toBe(REMOTE_ID);
    // Another remote's reconnect, a connect, and no memo are not a reconnect of this remote.
    expect(reconnectedRemoteId(readMemo(store, T0 + 1), OTHER_ID)).toBeNull();
    saveConnectMemo(store, { ...emptyOAuthDraft("pcloud"), name: "pCloud", clientId: "id" }, T0);
    expect(reconnectedRemoteId(readMemo(store, T0 + 1), REMOTE_ID)).toBeNull();
    expect(reconnectedRemoteId(null, REMOTE_ID)).toBeNull();
  });

  it("shows once: the page clears the memo after the success, so a reload of the page finds no reconnect; a stale memo is none", () => {
    const store = memory();
    saveReconnectMemo(store, REMOTE_ID, false, T0);
    expect(reconnectedRemoteId(readMemo(store, T0 + 1), REMOTE_ID)).toBe(REMOTE_ID);
    // The success return clears it (Remotes.tsx), as for every success.
    clearMemo(store);
    expect(reconnectedRemoteId(readMemo(store, T0 + 2), REMOTE_ID)).toBeNull();
    saveReconnectMemo(store, REMOTE_ID, false, T0);
    expect(reconnectedRemoteId(readMemo(store, T0 + CONNECT_MEMO_TTL_MS + 1), REMOTE_ID)).toBeNull();
    // Without storage: no note rather than a wrong one.
    expect(reconnectedRemoteId(readMemo(throwing, T0), REMOTE_ID)).toBeNull();
  });
});

describe("shouldRestore and takeFirstLoad (Ruling R10)", () => {
  beforeEach(() => resetFirstLoadForTests());

  it("restores on an error return, or on the first Remotes mount of a Back/Forward load only", () => {
    expect(shouldRestore("error", "navigate", true)).toBe(true);
    expect(shouldRestore("error", "navigate", false)).toBe(true);
    expect(shouldRestore("error", "back_forward", false)).toBe(true);
    expect(shouldRestore("error", undefined, false)).toBe(true);
    expect(shouldRestore(null, "back_forward", true)).toBe(true);
    expect(shouldRestore(null, "back_forward", false)).toBe(false);
    expect(shouldRestore("ok", "back_forward", true)).toBe(false);
    expect(shouldRestore("ok", "navigate", true)).toBe(false);
    expect(shouldRestore(null, "navigate", true)).toBe(false);
    expect(shouldRestore(null, "reload", true)).toBe(false);
    expect(shouldRestore(null, "prerender", true)).toBe(false);
    expect(shouldRestore(null, undefined, true)).toBe(false);
  });

  it("takeFirstLoad answers true at most once per document, and only when the document loaded on Remotes", () => {
    expect(takeFirstLoad(true)).toBe(true);
    expect(takeFirstLoad(true)).toBe(false);
    expect(takeFirstLoad(false)).toBe(false);
  });

  it("a document that loaded on another page never restores, even on a later visit to Remotes", () => {
    expect(takeFirstLoad(false)).toBe(false);
    expect(takeFirstLoad(true)).toBe(false);
  });

  it("landedOnRemotes is false where there is no location (Node)", () => {
    expect(landedOnRemotes()).toBe(false);
  });
});

describe("without storage", () => {
  it("no function throws with a throwing store or none; readMemo is null", () => {
    for (const store of [throwing, null]) {
      expect(() => saveConnectMemo(store, typedDraft(), T0)).not.toThrow();
      expect(() => saveReconnectMemo(store, REMOTE_ID, true, T0)).not.toThrow();
      expect(readMemo(store, T0)).toBeNull();
      expect(() => clearMemo(store)).not.toThrow();
    }
    // Reading works, removing throws: a void memo is still null, no exception.
    const store = memory();
    store.data.set(CONNECT_MEMO_KEY, "not json");
    expect(readMemo({ ...store, removeItem: throwing.removeItem }, T0)).toBeNull();
  });
});

describe("clearMemo", () => {
  it("removes only the memo; the settings-import flag beside it stays", () => {
    const store = memory();
    saveReconnectMemo(store, REMOTE_ID, true, T0);
    store.data.set(IMPORT_CONNECT_KEY, '{"m":"settings-import-connect","at":1}');
    clearMemo(store);
    expect(store.data.has(CONNECT_MEMO_KEY)).toBe(false);
    expect(store.data.get(IMPORT_CONNECT_KEY)).toBe('{"m":"settings-import-connect","at":1}');
  });
});

describe("the restored notes", () => {
  it("ask for the secret again only when the app is entered by hand", () => {
    expect(RESTORED_NOTE).toContain("type it again");
    expect(RESTORED_NOTE).toContain("never kept in this browser");
    expect(RESTORED_NOTE_REUSE).not.toContain("secret");
  });

  it("a Reconnect panel reopened from the memo says so and asks for the secret again", () => {
    expect(REOPENED_NOTE).toBe(
      "Reopened from before the sign-in. A new client secret, if you typed one, must be typed again: it is never kept in this browser.",
    );
  });

  it("(Dropbox plan Task 8, review M3) both notes name the type's secret: unchanged for Google Drive and OneDrive, the app secret for Dropbox", () => {
    const restoredBefore = "Restored from before the sign-in. The client secret is never kept in this browser: type it again.";
    expect(RESTORED_NOTE).toBe(restoredBefore);
    for (const type of [undefined, "gdrive", "onedrive"] as const) {
      expect(restoredNote(type), String(type)).toBe(restoredBefore);
      expect(reopenedNote(type), String(type)).toBe(REOPENED_NOTE);
    }
    expect(restoredNote("dropbox")).toBe("Restored from before the sign-in. The app secret is never kept in this browser: type it again.");
    expect(reopenedNote("dropbox")).toBe(
      "Reopened from before the sign-in. A new app secret, if you typed one, must be typed again: it is never kept in this browser.",
    );
    // pCloud names its Client ID and secret as Google and Microsoft do; its Reconnect takes the saved secret again, never a new one (Q9).
    expect(restoredNote("pcloud")).toBe(restoredBefore);
    expect(reopenedNote("pcloud")).toBe(
      "Reopened from before the sign-in. A client secret, if you typed one, must be typed again: it is never kept in this browser.",
    );
  });
});

describe("a failed write never leaves an older memo behind", () => {
  it("setItem throwing over an existing memo removes it (another attempt's fields are never restored)", () => {
    const store = memory();
    saveConnectMemo(store, typedDraft(), T0);
    expect(store.data.has(CONNECT_MEMO_KEY)).toBe(true);
    const full: FlagStore = { ...store, setItem: throwing.setItem };
    expect(() => saveReconnectMemo(full, REMOTE_ID, true, T0 + 1000)).not.toThrow();
    expect(store.data.has(CONNECT_MEMO_KEY)).toBe(false);

    saveReconnectMemo(store, REMOTE_ID, true, T0);
    expect(() => saveConnectMemo(full, typedDraft(), T0 + 1000)).not.toThrow();
    expect(store.data.has(CONNECT_MEMO_KEY)).toBe(false);
  });

  it("setItem and removeItem both throwing: still no exception", () => {
    expect(() => saveConnectMemo(throwing, typedDraft(), T0)).not.toThrow();
  });
});

describe("dropStaleMemo (every Remotes mount)", () => {
  it("removes a memo older than an hour, or malformed; keeps a fresh one; reads nothing back", () => {
    const store = memory();
    saveReconnectMemo(store, REMOTE_ID, true, T0);
    dropStaleMemo(store, T0 + CONNECT_MEMO_TTL_MS);
    expect(store.data.has(CONNECT_MEMO_KEY)).toBe(true);
    dropStaleMemo(store, T0 + CONNECT_MEMO_TTL_MS + 1);
    expect(store.data.has(CONNECT_MEMO_KEY)).toBe(false);

    store.data.set(CONNECT_MEMO_KEY, "not json");
    dropStaleMemo(store, T0);
    expect(store.data.has(CONNECT_MEMO_KEY)).toBe(false);

    store.data.set(IMPORT_CONNECT_KEY, "kept");
    dropStaleMemo(store, T0);
    expect(store.data.get(IMPORT_CONNECT_KEY)).toBe("kept");
  });

  it("never throws without storage", () => {
    expect(() => dropStaleMemo(throwing, T0)).not.toThrow();
    expect(() => dropStaleMemo(null, T0)).not.toThrow();
  });
});
