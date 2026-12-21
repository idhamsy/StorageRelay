/** An error meant for the API client: its status, code and message are sent as-is. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    if (!Number.isInteger(status) || status < 400 || status > 599) {
      throw new RangeError(`ApiError status must be 4xx or 5xx, got ${status}`);
    }
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/** The error's class name, for logs that must not carry its message. */
export const errorClass = (err: unknown): string =>
  err instanceof ApiError ? `ApiError(${err.code})` : err instanceof Error ? err.name : typeof err;

function errorResponse(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/**
 * Turns any thrown value into the API's JSON error shape. Only an ApiError's own message
 * reaches the client; anything else becomes a generic 500 and its details go to the log only.
 */
export function jsonError(err: unknown): Response {
  if (err instanceof ApiError) return errorResponse(err.status, err.code, err.message);
  // Error messages are written to never contain credentials or keys (see the secret-hygiene
  // rule); the stack is logged for debugging, never returned.
  console.error("unhandled error:", err instanceof Error ? (err.stack ?? `${err.name}: ${err.message}`) : typeof err);
  return errorResponse(500, "internal", "Internal error");
}
