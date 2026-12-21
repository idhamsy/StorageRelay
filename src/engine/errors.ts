/**
 * Errors the transfer modules and versions.ts share. They live here, not in the transfer files,
 * so versions.ts imports no value from either of them (no import cycle). transfer-whole.ts and
 * transfer-parts.ts re-export `ItemFailure` and `DbError` under their old names.
 */

/** A failure decided here, with its item error. */
export class ItemFailure extends Error {
  constructor(readonly itemError: string) {
    super(itemError);
    this.name = "ItemFailure";
  }
}

/** A D1 call failed: never an item failure; the step retries. `cause` holds the D1 error. */
export class DbError extends Error {
  constructor(cause: unknown) {
    super("database call failed", { cause });
    this.name = "DbError";
  }
}

/** `p`, with any failure rethrown as DbError. */
export async function d1<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    throw new DbError(e);
  }
}
