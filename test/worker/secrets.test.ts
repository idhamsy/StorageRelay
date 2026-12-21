import { env } from "cloudflare:workers";
import { deriveSubkeys, fromBase64, hex, toBase64 } from "@storagerelay/crypto";
import { describe, expect, it } from "vitest";
import { audit } from "../../src/db/audit.js";
import type { Env } from "../../src/env.js";
import { ApiError } from "../../src/http/errors.js";
import { getAppKeys, open, seal } from "../../src/secrets.js";

const enc = new TextEncoder();
const base64Of = (byte: number, length = 32) => toBase64(new Uint8Array(length).fill(byte));
const randomKey = () => crypto.getRandomValues(new Uint8Array(32));

/** The fixed refusal texts (R8): never the value, its length, encodings or fingerprint, or the rule. */
const NOT_RANDOM =
  "MASTER_KEY must be a randomly generated key (openssl rand -base64 32), not an example or placeholder value";
const SECRETS_EQUAL = "APP_SECRET must be a different value from MASTER_KEY";
/** docs/FORMAT.md §8: master key bytes 01 02 .. 20. */
const VECTOR_KEY_B64 = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=";

function envWith(overrides: Partial<Pick<Env, "MASTER_KEY" | "APP_SECRET">>): Env {
  return { ...env, ...overrides } as Env;
}

/** Rejects with an ApiError of this status/code/message and never mentions `secret`. */
async function expectApiError(
  p: Promise<unknown>,
  status: number,
  code: string,
  message: string,
  secret?: string,
): Promise<void> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ApiError);
  const apiErr = err as ApiError;
  expect({ status: apiErr.status, code: apiErr.code, message: apiErr.message }).toEqual({ status, code, message });
  if (secret !== undefined) {
    expect(apiErr.message).not.toContain(secret);
    expect(String(apiErr.stack)).not.toContain(secret);
    expect(apiErr.cause).toBeUndefined();
  }
}

/** Each app key derived independently from the brief's HKDF parameters. */
async function referenceKey(appSecret: Uint8Array, info: string): Promise<CryptoKey> {
  const ikm = await crypto.subtle.importKey("raw", appSecret, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("edgecrypt-sync/app/v1"), info: enc.encode(info) },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

describe("getAppKeys", () => {
  it("derives the ECS1 subkeys from MASTER_KEY (fingerprint of the test env's key)", async () => {
    const keys = await getAppKeys(env);
    const expected = await deriveSubkeys(Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff));
    expect(keys.subkeys.fingerprint).toBe(expected.fingerprint);
    expect(keys.subkeys.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });

  it("credentialKey and sessionKey follow the HKDF parameters, are AES-GCM-256 and non-extractable", async () => {
    const keys = await getAppKeys(env);
    const appSecret = new Uint8Array(32).fill(0x02);
    for (const [key, info] of [
      [keys.credentialKey, "ecs/app/v1/credentials"],
      [keys.sessionKey, "ecs/app/v1/run-item-sessions"],
    ] as const) {
      expect(key.extractable).toBe(false);
      expect(key.algorithm).toMatchObject({ name: "AES-GCM", length: 256 });
      expect([...key.usages].sort()).toEqual(["decrypt", "encrypt"]);
      const sealed = await seal(key, { probe: info }, "aad");
      await expect(open(await referenceKey(appSecret, info), sealed, "aad")).resolves.toEqual({ probe: info });
    }
  });

  it("credentialKey and sessionKey are different keys", async () => {
    const keys = await getAppKeys(env);
    const sealed = await seal(keys.credentialKey, { a: 1 }, "remote:r1");
    await expectApiError(
      open(keys.sessionKey, sealed, "remote:r1"),
      500,
      "sealed_data_invalid",
      "stored data could not be decrypted (was APP_SECRET changed?)",
    );
  });

  it("caches the keys per isolate for the same secrets", async () => {
    expect(await getAppKeys(env)).toBe(await getAppKeys(env));
    const other = envWith({ APP_SECRET: base64Of(0x03) });
    const otherKeys = await getAppKeys(other);
    expect(otherKeys).not.toBe(await getAppKeys(env));
    expect(await getAppKeys(other)).toBe(otherKeys);
  });

  it("a different APP_SECRET cannot open data sealed under the original", async () => {
    const sealed = await seal((await getAppKeys(env)).credentialKey, { secret: "s3cr3t" }, "remote:r1");
    const rotated = await getAppKeys(envWith({ APP_SECRET: base64Of(0x04) }));
    await expectApiError(
      open(rotated.credentialKey, sealed, "remote:r1"),
      500,
      "sealed_data_invalid",
      "stored data could not be decrypted (was APP_SECRET changed?)",
    );
  });

  it.each([
    ["31 bytes", base64Of(0x02, 31)],
    ["33 bytes", base64Of(0x02, 33)],
    ["not base64", "not base64!!"],
    ["empty", ""],
  ])("APP_SECRET of %s → 503 setup_required", async (_name, appSecret) => {
    await expectApiError(
      getAppKeys(envWith({ APP_SECRET: appSecret })),
      503,
      "setup_required",
      "APP_SECRET must be base64 of 32 bytes",
      appSecret || undefined,
    );
  });

  it.each([
    ["31 bytes", base64Of(0x01, 31)],
    ["not base64", "%%%master%%%"],
    ["empty", ""],
  ])("MASTER_KEY of %s → 503 setup_required", async (_name, masterKey) => {
    await expectApiError(
      getAppKeys(envWith({ MASTER_KEY: masterKey })),
      503,
      "setup_required",
      "MASTER_KEY must be base64 of 32 bytes",
      masterKey || undefined,
    );
  });

  it("an invalid MASTER_KEY still fails with the setup_required message after the APP_SECRET was decoded", async () => {
    // A valid APP_SECRET is decoded first; the MASTER_KEY failure must still be the fixed
    // message (the decoded copy is zeroed in a finally, which a reviewer checks in the source).
    const appSecret = base64Of(0x07);
    const masterKey = base64Of(0x01, 31);
    await expectApiError(
      getAppKeys(envWith({ APP_SECRET: appSecret, MASTER_KEY: masterKey })),
      503,
      "setup_required",
      "MASTER_KEY must be base64 of 32 bytes",
      masterKey,
    );
    // The same APP_SECRET with a valid MASTER_KEY then derives keys as usual.
    await expect(getAppKeys(envWith({ APP_SECRET: appSecret }))).resolves.toBeDefined();
  });

  it("a bad secret is not cached: fixing it works without a new isolate", async () => {
    const bad = envWith({ APP_SECRET: base64Of(0x05, 31) });
    await expect(getAppKeys(bad)).rejects.toBeInstanceOf(ApiError);
    await expect(getAppKeys(bad)).rejects.toBeInstanceOf(ApiError);
    await expect(getAppKeys(envWith({ APP_SECRET: base64Of(0x05) }))).resolves.toBeDefined();
  });
});

describe("getAppKeys refuses unsafe secret values (R8)", () => {
  it("the test env's MASTER_KEY is the non-uniform constant", () => {
    expect([...fromBase64(env.MASTER_KEY)]).toEqual(Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff));
  });

  it("MASTER_KEY = the FORMAT.md vector key (AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=) → 503 setup_required with the fixed text", async () => {
    expect([...fromBase64(VECTOR_KEY_B64)]).toEqual(Array.from({ length: 32 }, (_, i) => i + 1));
    await expectApiError(
      getAppKeys(envWith({ MASTER_KEY: VECTOR_KEY_B64 })),
      503,
      "setup_required",
      NOT_RANDOM,
      VECTOR_KEY_B64,
    );
  });

  it("MASTER_KEY with all bytes equal (0x00, 0x41, 0xff) → 503 with the same text", async () => {
    for (const byte of [0x00, 0x41, 0xff]) {
      const masterKey = base64Of(byte);
      await expectApiError(getAppKeys(envWith({ MASTER_KEY: masterKey })), 503, "setup_required", NOT_RANDOM, masterKey);
    }
  });

  it("APP_SECRET with the same bytes as MASTER_KEY → 503 'APP_SECRET must be a different value from MASTER_KEY'", async () => {
    const both = toBase64(randomKey());
    await expectApiError(
      getAppKeys(envWith({ MASTER_KEY: both, APP_SECRET: both })),
      503,
      "setup_required",
      SECRETS_EQUAL,
      both,
    );
    // The decoded bytes are compared, not the strings: the same key without its padding.
    expect(both.endsWith("=")).toBe(true);
    await expectApiError(
      getAppKeys(envWith({ MASTER_KEY: both, APP_SECRET: both.replace(/=+$/, "") })),
      503,
      "setup_required",
      SECRETS_EQUAL,
      both,
    );
  });

  it("the refusal texts carry nothing of the value", async () => {
    const both = randomKey();
    const cases: { bytes: Uint8Array; env: Env }[] = [
      { bytes: fromBase64(VECTOR_KEY_B64), env: envWith({ MASTER_KEY: VECTOR_KEY_B64 }) },
      { bytes: new Uint8Array(32).fill(0x41), env: envWith({ MASTER_KEY: base64Of(0x41) }) },
      { bytes: both, env: envWith({ MASTER_KEY: toBase64(both), APP_SECRET: toBase64(both) }) },
    ];
    for (const { bytes, env: refused } of cases) {
      const err = await getAppKeys(refused).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ApiError);
      const { message, stack, cause } = err as ApiError;
      expect([NOT_RANDOM, SECRETS_EQUAL]).toContain(message);
      expect(cause).toBeUndefined();
      const { fingerprint } = await deriveSubkeys(bytes);
      for (const leak of [toBase64(bytes), toBase64(bytes).replace(/=+$/, ""), hex(bytes), fingerprint]) {
        expect(message).not.toContain(leak);
        expect(String(stack)).not.toContain(leak);
      }
    }
  });

  it("a refused derivation is not cached: the next call with a good pair succeeds", async () => {
    const refused = envWith({ MASTER_KEY: VECTOR_KEY_B64 });
    await expectApiError(getAppKeys(refused), 503, "setup_required", NOT_RANDOM);
    await expectApiError(getAppKeys(refused), 503, "setup_required", NOT_RANDOM);
    const masterKey = randomKey();
    const keys = await getAppKeys(envWith({ MASTER_KEY: toBase64(masterKey) }));
    expect(keys.subkeys.fingerprint).toBe((await deriveSubkeys(masterKey)).fingerprint);
  });

  it("a random MASTER_KEY with a different APP_SECRET still derives", async () => {
    const masterKey = randomKey();
    const appSecret = randomKey();
    const keys = await getAppKeys(envWith({ MASTER_KEY: toBase64(masterKey), APP_SECRET: toBase64(appSecret) }));
    expect(keys.subkeys.fingerprint).toBe((await deriveSubkeys(masterKey)).fingerprint);
    const sealed = await seal(keys.credentialKey, { probe: 1 }, "remote:r1");
    await expect(
      open(await referenceKey(appSecret, "ecs/app/v1/credentials"), sealed, "remote:r1"),
    ).resolves.toEqual({ probe: 1 });
  });
});

describe("seal / open", () => {
  it("round-trips an object", async () => {
    const { credentialKey } = await getAppKeys(env);
    const value = { accessKeyId: "AKIA", secretAccessKey: "s3cr3t", nested: { n: 1, list: [true, null] } };
    const sealed = await seal(credentialKey, value, "remote:abc");
    expect(sealed).not.toContain("s3cr3t");
    await expect(open(credentialKey, sealed, "remote:abc")).resolves.toEqual(value);
  });

  it("is base64 of iv(12) || AES-GCM(JSON) with the tag", async () => {
    const { sessionKey } = await getAppKeys(env);
    const value = { k: "v" };
    const raw = fromBase64(await seal(sessionKey, value, "item:run1:/a.txt"));
    expect(raw.length).toBe(12 + JSON.stringify(value).length + 16);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: raw.subarray(0, 12), additionalData: enc.encode("item:run1:/a.txt") },
      sessionKey,
      raw.subarray(12),
    );
    expect(JSON.parse(new TextDecoder().decode(plain))).toEqual(value);
  });

  it("sealing the same value twice gives different strings", async () => {
    const { credentialKey } = await getAppKeys(env);
    const a = await seal(credentialKey, { same: true }, "remote:x");
    const b = await seal(credentialKey, { same: true }, "remote:x");
    expect(a).not.toBe(b);
  });

  it.each([
    ["a different aad", async (s: string) => ({ sealed: s, aad: "remote:other" })],
    ["a flipped byte", async (s: string) => {
      const raw = fromBase64(s);
      raw[raw.length - 1]! ^= 0x01;
      return { sealed: toBase64(raw), aad: "remote:abc" };
    }],
    ["a truncated value", async (s: string) => ({ sealed: toBase64(fromBase64(s).subarray(0, 20)), aad: "remote:abc" })],
    ["shorter than an iv", async () => ({ sealed: toBase64(new Uint8Array(5)), aad: "remote:abc" })],
    ["not base64", async () => ({ sealed: "***", aad: "remote:abc" })],
    ["empty", async () => ({ sealed: "", aad: "remote:abc" })],
  ])("open with %s → 500 sealed_data_invalid", async (_name, mutate) => {
    const { credentialKey } = await getAppKeys(env);
    const { sealed, aad } = await mutate(await seal(credentialKey, { secret: "s3cr3t" }, "remote:abc"));
    await expectApiError(
      open(credentialKey, sealed, aad),
      500,
      "sealed_data_invalid",
      "stored data could not be decrypted (was APP_SECRET changed?)",
    );
  });

  it("open of authentic ciphertext that is not JSON → sealed_data_invalid", async () => {
    const { credentialKey } = await getAppKeys(env);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: enc.encode("remote:abc") },
      credentialKey,
      enc.encode("{not json"),
    );
    const sealed = toBase64(new Uint8Array([...iv, ...new Uint8Array(ct)]));
    await expectApiError(
      open(credentialKey, sealed, "remote:abc"),
      500,
      "sealed_data_invalid",
      "stored data could not be decrypted (was APP_SECRET changed?)",
    );
  });
});

describe("audit", () => {
  it("records actor, action, target and time", async () => {
    const before = Date.now();
    await audit(env.DB, "alice@example.com", "remote.create", "r-123");
    await audit(env.DB, "scheduler", "schedule.tick");
    const { results } = await env.DB.prepare(
      "SELECT at, actor, action, target FROM audit WHERE actor IN ('alice@example.com', 'scheduler') ORDER BY id",
    ).all<{ at: number; actor: string; action: string; target: string | null }>();
    expect(results.map(({ actor, action, target }) => ({ actor, action, target }))).toEqual([
      { actor: "alice@example.com", action: "remote.create", target: "r-123" },
      { actor: "scheduler", action: "schedule.tick", target: null },
    ]);
    for (const row of results) {
      expect(row.at).toBeGreaterThanOrEqual(before);
      expect(row.at).toBeLessThanOrEqual(Date.now());
    }
  });
});
