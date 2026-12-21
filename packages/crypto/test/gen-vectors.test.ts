import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as lib from "../src/index.js";
import { buildLongNameVectors, buildNegativeVectors, buildVectors } from "../scripts/gen-vectors.mjs";

/** A committed vector file, as text (UTF-8, so a string compare is a byte compare). */
function committed(file: string): string {
  return readFileSync(new URL(`../vectors/${file}`, import.meta.url), "utf8");
}

/** Exactly what the generator writes: two-space JSON and one trailing newline. */
function serialize(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

describe("gen-vectors.mjs", () => {
  it("the generator, run on the library source, reproduces the committed positive vectors byte for byte", async () => {
    expect(serialize(await buildVectors(lib))).toBe(committed("ecs1-vectors.json"));
  });

  it("the generator reproduces the committed negative vectors byte for byte", async () => {
    expect(serialize(await buildNegativeVectors(lib))).toBe(
      committed("ecs1-negative-vectors.json"),
    );
  });

  it("the generator, run on the library source, reproduces the committed long-name vectors byte for byte", async () => {
    expect(serialize(await buildLongNameVectors(lib))).toBe(
      committed("ecs1-long-name-vectors.json"),
    );
  });
});
