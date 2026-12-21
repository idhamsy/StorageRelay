// PKCE S256 and the state helpers (src/oauth/pkce.ts).
import { describe, expect, it } from "vitest";
import { challengeOf, randomToken, stateHash } from "../../../src/oauth/pkce.js";

describe("pkce", () => {
  it("challengeOf matches the RFC 7636 appendix B vector", async () => {
    expect(await challengeOf("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("randomToken is 32 random bytes in base64url without padding (a valid RFC 7636 verifier)", () => {
    const a = randomToken();
    const b = randomToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(b).not.toBe(a);
    expect(randomToken(64)).toMatch(/^[A-Za-z0-9_-]{86}$/);
    expect(() => randomToken(8)).toThrow(RangeError);
  });

  it("stateHash is the hex SHA-256 of the state", async () => {
    // SHA-256("abc"), FIPS 180-2 appendix B.1.
    expect(await stateHash("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    const s = randomToken();
    expect(await stateHash(s)).toMatch(/^[0-9a-f]{64}$/);
    expect(await stateHash(s)).not.toContain(s);
  });
});
