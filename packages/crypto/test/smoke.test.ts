import { describe, it, expect } from "vitest";
import { VERSION } from "../src/index.js";

describe("package", () => {
  it("exports the format version", () => {
    expect(VERSION).toBe(1);
  });
});
