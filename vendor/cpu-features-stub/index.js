// Stub for the `cpu-features` native addon (an optional dependency of ssh2). The root
// package.json declares it as a dependency (`file:./vendor/cpu-features-stub`); its version
// satisfies ssh2's `~0.0.10`, so npm links this stub and never downloads the real package (and
// its native build). workerd cannot load .node addons. ssh2 calls it inside try/catch
// (lib/protocol/constants.js), so throwing here takes ssh2's "CPU info unknown" path, whose only
// effect is cipher ordering (chacha20-poly1305 goes last).
module.exports = function cpuFeatures() {
  throw new Error("cpu-features is not available in this build");
};
