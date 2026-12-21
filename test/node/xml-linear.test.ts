import { describe, expect, it } from "vitest";
import { xmlElements, xmlText } from "../../src/providers/xml.js";

// Audit B L3: a storage server's listing body (up to 32 MiB) full of openers that never close made
// the tokenizer scan to the end of the body once per opener. Timed here, in Node: workerd's clock
// does not move while code runs. A quadratic scan of these bodies takes seconds; a linear one,
// milliseconds.
describe("xmlElements and xmlText on a hostile body", () => {
  const SIZE = 400_000;
  it.each(["<![CDATA[>", "<!--", "<?", "<!", '<!"', "<a ", "<a '", "<a \"x>\""])(
    "read %j repeated in linear time",
    (opener) => {
      const body = `<Key>1</Key>${opener.repeat(Math.ceil(SIZE / opener.length))}`;
      const t0 = performance.now();
      expect(xmlElements(body, "Key")).toEqual(["1"]);
      expect(performance.now() - t0).toBeLessThan(500);
    },
  );

  it("unwraps CDATA in linear time when an element holds many openers that never close", () => {
    const inner = "<!-- <![CDATA[ -->".repeat(SIZE / 18);
    const t0 = performance.now();
    expect(xmlText(`<Key>${inner}</Key>`, "Key")).toBe(inner);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});
