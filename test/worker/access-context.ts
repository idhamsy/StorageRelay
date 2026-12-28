// A stand-in for the ExecutionContext Cloudflare hands the Worker, with the `access` property it
// fills when Access checked the request (src/auth/access.ts, platform mode).
import { type Mock, vi } from "vitest";

/** A context with exactly the `access` given: any shape, or no such property at all with `{}`. */
export function contextWith(extra: { access?: unknown } = {}): ExecutionContext {
  return {
    waitUntil: () => undefined,
    passThroughOnException: () => undefined,
    props: {},
    ...extra,
  } as unknown as ExecutionContext;
}

/** The other fields a real answer of `getIdentity()` has; none may reach a page, an answer or a log. */
export const IDENTITY_FIELDS = {
  account_id: "acct-0f1e2d3c",
  user_uuid: "uuid-4b5a6978",
  common_name: "",
  service_token_status: false,
  idp: { id: "idp-8796a5b4", type: "cloudflare" },
  groups: [{ id: "group-c3d2e1f0", name: "group-name-1a2b" }],
  geo: { country: "XX" },
  ip: "203.0.113.77",
  is_warp: false,
  is_gateway: false,
} as const;

export const IDENTITY_AUD = "aud-of-the-access-application";

/** A context as Access fills it for a signed-in person, and the mock that counts the calls. */
export function signedInContext(
  email: unknown,
  fields: Record<string, unknown> = {},
): { ctx: ExecutionContext; getIdentity: Mock<() => Promise<unknown>> } {
  const getIdentity = vi.fn(async (): Promise<unknown> => ({ ...IDENTITY_FIELDS, email, ...fields }));
  return { ctx: contextWith({ access: { aud: IDENTITY_AUD, getIdentity } }), getIdentity };
}
