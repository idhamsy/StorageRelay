import { describe, it, expect } from "vitest";
import { decodeBase32, encodeBase32 } from "../src/base32.js";
import { FormatError } from "../src/errors.js";

const enc = new TextEncoder();

// RFC 4648 section 10 test vectors, lowercased, padding stripped.
const vectors: Array<[string, string]> = [
  ["", ""],
  ["f", "my"],
  ["fo", "mzxq"],
  ["foo", "mzxw6"],
  ["foob", "mzxw6yq"],
  ["fooba", "mzxw6ytb"],
  ["foobar", "mzxw6ytboi"],
];

describe("base32", () => {
  it.each(vectors)("encodes %j as %j", (input, expected) => {
    expect(encodeBase32(enc.encode(input))).toBe(expected);
  });

  it.each(vectors)("decodes back to %j from %j", (input, encoded) => {
    expect(decodeBase32(encoded)).toEqual(enc.encode(input));
  });

  it("rejects characters outside the alphabet", () => {
    expect(() => decodeBase32("mzxw6ytbo1")).toThrow(FormatError);
    expect(() => decodeBase32("MZXW6YTBOI")).toThrow(FormatError);
  });

  it("rejects lengths that cannot result from encoding", () => {
    expect(() => decodeBase32("m")).toThrow(FormatError);
    expect(() => decodeBase32("mzx")).toThrow(FormatError);
    expect(() => decodeBase32("mzxw6y")).toThrow(FormatError);
  });

  it("round-trips 1,000 random byte arrays of length 0-64", () => {
    for (let i = 0; i < 1000; i++) {
      const b = crypto.getRandomValues(new Uint8Array(Math.floor(Math.random() * 65)));
      expect(decodeBase32(encodeBase32(b))).toEqual(b);
    }
  });
});
