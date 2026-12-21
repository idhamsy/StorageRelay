// Which remote of a run an error came from (src/providers/side.ts, Plan 3B final review M-1):
// `sided` marks every provider error a call of the wrapped provider throws or rejects with,
// `sideOf` reads the mark; the first mark wins, other errors are never marked, and everything
// else the provider has passes through untouched (its own `this`, its values).
import { describe, expect, it } from "vitest";
import { sideOf, sided } from "../../../src/providers/side.js";
import { AuthExpired, Transient, connectFatal, type Provider } from "../../../src/providers/types.js";

class Stub {
  readonly capabilities = { atomicMove: true };
  private readonly secret = "own field";
  calls = 0;
  constructor(private readonly fail: unknown) {}
  async stat(): Promise<null> {
    this.calls++;
    throw this.fail;
  }
  list(): never {
    throw this.fail; // a synchronous throw
  }
  async ownField(): Promise<string> {
    return this.secret;
  }
}

const asProvider = (s: Stub) => s as unknown as Provider;
const rejection = async (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: unknown) => e,
  );

describe("sided / sideOf", () => {
  it("marks a rejected call's provider error with the side, and a synchronous throw too", async () => {
    const err = connectFatal("AuthFailed", "sftp login failed");
    const stub = new Stub(err);
    const src = sided(asProvider(stub), "source");
    expect(await rejection(src.stat("a"))).toBe(err);
    expect(sideOf(err)).toBe("source");
    expect(stub.calls).toBe(1);

    const other = new Transient("sftp read failed");
    expect(() => sided(asProvider(new Stub(other)), "destination").list("")).toThrow(other);
    expect(sideOf(other)).toBe("destination");
  });

  it("keeps the first mark: an error passed on through the other side's call stays the side it came from", async () => {
    const err = new AuthExpired("s3 GetObject failed (403)");
    await rejection(sided(asProvider(new Stub(err)), "source").stat("a"));
    await rejection(sided(asProvider(new Stub(err)), "destination").stat("a"));
    expect(sideOf(err)).toBe("source");
  });

  it("never marks an error that is not a provider error, and reads null for anything unmarked", async () => {
    const bug = new TypeError("a bug");
    await rejection(sided(asProvider(new Stub(bug)), "source").stat("a"));
    expect(sideOf(bug)).toBeNull();
    expect(sideOf(new Transient("never thrown through a sided provider"))).toBeNull();
    expect(sideOf("a string")).toBeNull();
    expect(sideOf(null)).toBeNull();
  });

  it("passes values and the provider's own `this` through", async () => {
    const stub = new Stub(null);
    const p = sided(asProvider(stub), "destination") as unknown as Stub;
    expect(p.capabilities).toBe(stub.capabilities);
    expect(await p.ownField()).toBe("own field");
  });
});
