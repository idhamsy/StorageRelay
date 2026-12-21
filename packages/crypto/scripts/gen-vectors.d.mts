// Types of gen-vectors.mjs, so a test that imports it type-checks under `strict` without
// `allowJs`.

/** A JSON value, as the vector files hold. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** The positive vectors, as the object the committed file holds. `lib` is the library's public API. */
export declare function buildVectors(
  lib: typeof import("../src/index.js"),
): Promise<{ [key: string]: Json }>;

/** The negative vectors (docs/FORMAT.md section 8). */
export declare function buildNegativeVectors(
  lib: typeof import("../src/index.js"),
): Promise<{ [key: string]: Json }>;

/** The long-name vectors: the split form of docs/FORMAT.md section 6.6 (section 8). */
export declare function buildLongNameVectors(
  lib: typeof import("../src/index.js"),
): Promise<{ [key: string]: Json }>;
