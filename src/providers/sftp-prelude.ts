// Runs before `ssh2` is evaluated. ssh2/lib/agent.js evaluates
// resolve(__dirname, "..", "util/pagent.exe") at module load (the Windows Pageant helper);
// workerd has no __dirname, so evaluating ssh2 would throw "ReferenceError: __dirname is not
// defined". Any constant path works: it is never used. (ssh2/lib/protocol/crypto/poly1305.js
// line 11 reads __dirname too; that module is replaced by vendor/ssh2-poly1305-stub.cjs, see
// wrangler.jsonc "alias".)
//
// Import this module (side effect only) before ssh2 is loaded: sftp-conn.ts imports it at its
// top and loads ssh2 only through `await import("ssh2")`, so the assignment has run by then.
(globalThis as { __dirname?: string }).__dirname ??= "/ssh2-lib";

export {};
