import { describe, expect, it } from "vitest";
import { hasInvisibleCharacter, normalizeEmail, parseAllowedEmails } from "../../src/auth/allowed-emails.js";

describe("parseAllowedEmails", () => {
  const ok = (raw: string) => {
    const r = parseAllowedEmails(raw);
    if (!r.ok) throw new Error(r.problem);
    return r.email;
  };
  const problem = (raw: string | undefined) => {
    const r = parseAllowedEmails(raw);
    return r.ok ? "ok" : r.problem;
  };

  it("one address, with ASCII spaces around it, is returned as normalizeEmail gives it", () => {
    expect(ok("alice@example.com")).toBe("alice@example.com");
    expect(ok("  alice@example.com  ")).toBe("alice@example.com");
    expect(ok(" Alice@Example.COM ")).toBe("alice@example.com");
    expect(parseAllowedEmails("Alice@Example.COM")).toEqual({ ok: true, email: "alice@example.com" });
  });

  // The app has one user: a value with two or more entries is refused with how many, never which.
  // Entries are counted as written, so the same address twice (any capitals) is two (R3).
  it.each([
    ["two addresses", "a@x.com, b@x.com", 2],
    ["three addresses with spaces", "  alice@example.com ,bob@example.com,  carol@example.com  ", 3],
    ["the same address twice in two spellings", "Alice@Example.COM, alice@example.com", 2],
    ["the same address twice, written alike", "alice@example.com,alice@example.com", 2],
    ["101 entries", Array.from({ length: 101 }, (_, i) => `u${i}@example.com`).join(","), 101],
  ])("%s → more_than_one with the count", (_name, raw, count) => {
    const result = parseAllowedEmails(raw);
    expect(result).toEqual({ ok: false, problem: "more_than_one", count });
    // The result holds no entry: only the kind and the number.
    expect(JSON.stringify(result)).not.toContain("@");
  });

  it.each([undefined, "", "   ", "\n"])("missing or empty (%j) → missing", (raw) =>
    expect(problem(raw)).toBe("missing"),
  );

  it.each(["alice@example.com,", ",alice@example.com", "a@x.com,,b@x.com", ",", "a@x.com, ,b@x.com", "a@x.com, b@x.com,"])(
    "an empty item (%j), a trailing comma included → empty_item",
    (raw) => expect(problem(raw)).toBe("empty_item"),
  );

  it.each(["*@example.com", "alice@*.example.com", "a@x.com, *"])("a wildcard (%j) → wildcard", (raw) =>
    expect(problem(raw)).toBe("wildcard"),
  );

  it.each(["a@x.com; b@x.com", "a@x.com b@x.com", "a@x.com\nb@x.com", "a lice@x.com", "a@x.com\tb@x.com", "a\u0000@x.com"])(
    "other separators and inner spaces (%j) → space",
    (raw) => expect(problem(raw)).toBe("space"),
  );

  it.each(["example.com", "@example.com", "alice@", "a@b@c.com", "a@x.com;b@x.com", "alice"])(
    "not a whole address (%j) → not_an_address",
    (raw) => expect(problem(raw)).toBe("not_an_address"),
  );

  it("an entry of 254 characters is accepted, 255 → too_long", () => {
    const at = (n: number) => `${"a".repeat(n - "@example.com".length)}@example.com`;
    expect(ok(at(254))).toBe(at(254));
    expect(problem(at(255))).toBe("too_long");
  });

  it("one bad entry refuses the whole value: no address of it is accepted", () => {
    expect(parseAllowedEmails("alice@example.com, example.com")).toEqual({ ok: false, problem: "not_an_address" });
  });

  it("normalizeEmail trims and lowercases", () =>
    expect(normalizeEmail("  Bob.Builder@Example.com ")).toBe("bob.builder@example.com"));

  // Final review: an entry that looks right but could never match refuses the value instead.
  it.each([
    ["a zero-width space inside", "ka\u200Bte@example.com"],
    ["a zero-width joiner inside", "ka\u200Dte@example.com"],
    ["a soft hyphen inside", "ka\u00ADte@example.com"],
    ["a right-to-left override inside", "\u202Ekate@example.com"],
    ["an NBSP at the end", "kate@example.com\u00A0"],
    ["an NBSP at the start", "\u00A0kate@example.com"],
    ["a U+FEFF (byte order mark) at the start", "\uFEFFkate@example.com"],
    ["an ideographic space inside", "kate@\u3000example.com"],
    ["a line separator inside", "kate@example.com\u2028"],
    ["a paragraph separator inside", "kate\u2029@example.com"],
  ])("an invisible or non-ASCII space character (%s) → space", (_name, raw) => expect(problem(raw)).toBe("space"));

  it.each(['"me@x.com"', 'me"@x.com', "me@x.com;", "<me@x.com>", "Me<me@x.com>", "mailto:me@x.com", "(me)@x.com", "[me]@x.com", "me\\@x.com"])(
    "double quotes, angle brackets, brackets, `;`, `:` or a backslash (%j) → not_an_address",
    (raw) => expect(problem(raw)).toBe("not_an_address"),
  );

  it("an apostrophe is accepted: it is legal in a real address", () => {
    expect(ok("o'brien@example.com")).toBe("o'brien@example.com");
    expect(ok("O'Brien@Example.com")).toBe("o'brien@example.com");
  });

  it("precedence: a wildcard is named before a space, and the first bad entry is the one named", () => {
    expect(problem("a *@x.com")).toBe("wildcard");
    expect(problem("example.com, *")).toBe("not_an_address");
  });

  // R2: every entry is checked first; only a value whose entries are all whole addresses is
  // refused for its count.
  it("precedence: an entry's problem is named before the count", () => {
    expect(problem("a@x.com, example.com")).toBe("not_an_address");
    expect(problem("a@x.com, *")).toBe("wildcard");
    expect(problem("a@x.com,")).toBe("empty_item");
    expect(problem("a@x.com, b@x.com")).toBe("more_than_one");
  });

  it("only ASCII space, tab and line breaks are trimmed from an entry; only ASCII A-Z is lowercased", () => {
    expect(ok("\t KATE@example.com \r\n")).toBe("kate@example.com");
    // The Kelvin sign (U+212A) is a letter, not an invisible character: the entry is kept as
    // written, never folded to the ASCII "kate@example.com" it resembles.
    expect(ok("\u212Aate@example.com")).toBe("\u212Aate@example.com");
    expect(ok("\u212Aate@Example.com")).toBe("\u212Aate@example.com");
  });

  it("normalizeEmail folds ASCII A-Z only and trims ASCII space, tab, CR and LF only", () => {
    expect(normalizeEmail("\t KATE@Example.com \r\n")).toBe("kate@example.com");
    expect(normalizeEmail("\u212Aate@example.com")).toBe("\u212Aate@example.com");
    expect(normalizeEmail("\u00C9VE@example.com")).toBe("\u00C9ve@example.com");
    expect(normalizeEmail("\u00A0kate@example.com")).toBe("\u00A0kate@example.com");
    expect(normalizeEmail("kate@example.com\uFEFF")).toBe("kate@example.com\uFEFF");
  });

  it("hasInvisibleCharacter: control, format and non-ASCII space characters, not ASCII space or letters", () => {
    for (const email of ["kate@example.com", " kate@example.com ", "\u212Aate@example.com", "\u00C9ve@example.com"]) {
      expect(hasInvisibleCharacter(email), JSON.stringify(email)).toBe(false);
    }
    for (const email of [
      "ka\u200Bte@example.com",
      "\u00A0kate@example.com",
      "kate@example.com\uFEFF",
      "kate@example.com\t",
      "kate@example.com\n",
      "ka\u0000te@example.com",
      "kate@example.com\u2028",
      "kate@\u3000example.com",
      "\u202Ekate@example.com",
    ]) {
      expect(hasInvisibleCharacter(email), JSON.stringify(email)).toBe(true);
    }
  });
});
