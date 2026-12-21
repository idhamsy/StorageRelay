// Stub for ssh2's Emscripten poly1305 module (ssh2/lib/protocol/crypto/poly1305.js), which
// ssh2/lib/protocol/crypto.js loads at module evaluation: its `init` promise compiles WebAssembly
// from embedded bytes. workerd refuses that when a module is evaluated lazily, as our
// `await import("ssh2")` and the vitest pool do ("Wasm code generation disallowed by embedder"),
// and ssh2's Client waits for `init` before every connection, so a rejection fails every connect.
//
// poly1305 serves only chacha20-poly1305, which this product never offers (and workerd's
// node:crypto lacks the chacha20 cipher anyway). With this stub `init` resolves without WASM; the
// only functions ssh2 takes from the module are `_malloc` and `cwrap`, and the poly1305 function
// it wraps throws if anything ever calls it.
//
// Wired in by wrangler.jsonc "alias" (the deployed bundle) and by vitest.worker.config.ts (the
// test pool's pre-bundled ssh2). A .cjs file: the repository root package is "type": "module".
module.exports = function createPoly1305() {
  return Promise.resolve({
    _malloc() {
      return 0;
    },
    cwrap() {
      return function poly1305Unavailable() {
        throw new Error("chacha20-poly1305 is not available in this build");
      };
    },
  });
};
