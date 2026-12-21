// ssh2 inside workerd (the vitest pool runs the same compatibility date and nodejs_compat as the
// deployed Worker): it loads after the __dirname prelude with no native binding (the cpu-features
// stub, no install script), it offers every algorithm this plan pins, and node:crypto signs and
// verifies with the user-key types the way ssh2's key parser does (PEM strings).
import { describe, expect, it } from "vitest";

describe("ssh2 under workerd", () => {
  it("ssh2 loads under workerd after the prelude, with no native binding", async () => {
    // Must run before ssh2 is evaluated (ssh2/lib/agent.js reads __dirname at load).
    await import("../../../src/providers/sftp-prelude.js");
    const ssh2 = (await import("ssh2")).default;
    expect(typeof ssh2.Client).toBe("function");
    expect(typeof ssh2.utils.parseKey).toBe("function");
  });

  it("every algorithm name this plan pins is in ssh2's supported lists inside workerd", async () => {
    // @ts-expect-error untyped internal module: what ssh2 decided it can offer in this runtime
    const constants = (await import("ssh2/lib/protocol/constants.js")).default as Record<string, unknown>;
    // Task 5 repeats this against SFTP_ALGORITHMS itself, so the two lists cannot drift; a name
    // workerd lacks is removed from the pin there, with this test as the record.
    const pinned: Record<string, string[]> = {
      SUPPORTED_CIPHER: ["aes128-ctr", "aes256-ctr"],
      SUPPORTED_MAC: ["hmac-sha2-256-etm@openssh.com", "hmac-sha2-512-etm@openssh.com", "hmac-sha2-256"],
      SUPPORTED_KEX: [
        "ecdh-sha2-nistp521",
        "ecdh-sha2-nistp384",
        "diffie-hellman-group14-sha256",
        "diffie-hellman-group16-sha512",
        "ecdh-sha2-nistp256",
      ],
      SUPPORTED_SERVER_HOST_KEY: [
        "ecdsa-sha2-nistp521",
        "ecdsa-sha2-nistp384",
        "rsa-sha2-512",
        "rsa-sha2-256",
        "ssh-ed25519",
        "ecdsa-sha2-nistp256",
      ],
    };
    for (const [list, names] of Object.entries(pinned)) {
      const supported = constants[list];
      expect(Array.isArray(supported), list).toBe(true);
      for (const name of names) expect(supported, `${list} ⊇ ${name}`).toContain(name);
    }
  });

  it("node:crypto in workerd signs and verifies with ed25519, ECDSA P-256 and RSA (the user-key types)", async () => {
    const { generateKeyPairSync, sign, verify } = await import("node:crypto");
    const data = new TextEncoder().encode("StorageRelay: ssh2 user-key signature check");
    const tampered = new TextEncoder().encode("StorageRelay: ssh2 user-key signature check!");

    // ssh2's key parser keeps keys as PEM strings and calls sign(algo, data, pem) /
    // verify(algo, data, pem, signature). It builds PKCS#8 for ed25519 and PKCS#1 for RSA, the
    // forms used here. ECDSA is checked as PKCS#8; ssh2's own SEC1 form is the case below.
    const ed25519 = generateKeyPairSync("ed25519", {
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const p256 = generateKeyPairSync("ec", {
      namedCurve: "P-256",
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const rsa = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });

    const cases: [string, string | null, { privateKey: string; publicKey: string }][] = [
      ["ssh-ed25519", null, ed25519],
      ["ecdsa-sha2-nistp256", "sha256", p256],
      ["rsa-sha2-256", "sha256", rsa],
      ["rsa-sha2-512", "sha512", rsa],
    ];
    for (const [name, algo, keys] of cases) {
      const signature = sign(algo, data, keys.privateKey);
      expect(signature.length, name).toBeGreaterThan(0);
      expect(verify(algo, data, keys.publicKey, signature), name).toBe(true);
      expect(verify(algo, tampered, keys.publicKey, signature), `${name} (tampered)`).toBe(false);
    }
  });

  it("node:crypto in workerd refuses an EC private key as a SEC1 PEM (a workerd gap Task 5 accounts for)", async () => {
    // Records a workerd gap: an `EC PRIVATE KEY` (SEC1) PEM does not parse, while the same key as
    // PKCS#8 signs (above). ssh2's key parser hands node:crypto SEC1 for ECDSA user keys
    // (genOpenSSLECDSAPriv / makePEM("EC PRIVATE") in lib/protocol/keyParser.js), so Task 5 must
    // refuse ECDSA user keys with a clear message unless that changes. When this test starts to
    // fail, workerd parses SEC1 and the refusal can be reconsidered.
    const { generateKeyPairSync, sign } = await import("node:crypto");
    const sec1 = generateKeyPairSync("ec", {
      namedCurve: "P-256",
      privateKeyEncoding: { type: "sec1", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    expect(sec1.privateKey).toContain("-----BEGIN EC PRIVATE KEY-----");
    expect(() => sign("sha256", new Uint8Array([1, 2, 3]), sec1.privateKey)).toThrow(/Failed to parse private key/);
  });

  it("ssh2's crypto.init resolves in workerd (the poly1305 stub), and no native binding is present", async () => {
    // GUARD. ssh2's Client waits for crypto.js `init` before every connection
    // (lib/client.js: cryptoInit.then(() => proto.start()).catch(emit "error")). The real `init`
    // compiles the Emscripten poly1305 WASM from bytes, which workerd refuses here, so every
    // connect would fail. wrangler.jsonc "alias" and vitest.worker.config.ts replace the module
    // with vendor/ssh2-poly1305-stub.cjs; if this test fails, that wiring is broken.
    // @ts-expect-error untyped internal module
    const ssh2Crypto = (await import("ssh2/lib/protocol/crypto.js")).default as {
      init: Promise<void>;
      bindingAvailable: boolean;
    };
    expect(ssh2Crypto.bindingAvailable).toBe(false);
    await expect(ssh2Crypto.init).resolves.toBeUndefined();
  });

  it("workerd refuses to compile WebAssembly from bytes at request time (why the poly1305 stub exists)", () => {
    // The smallest valid module: magic number and version. Typed loosely: the Workers types
    // declare no WebAssembly.Module constructor.
    const wasm = WebAssembly as unknown as { Module: new (bytes: Uint8Array) => unknown };
    const bytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    expect(() => new wasm.Module(bytes)).toThrow(/Wasm code generation disallowed by embedder/);
  });
});
