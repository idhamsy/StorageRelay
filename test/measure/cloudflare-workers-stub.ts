// The one name src/providers/http.ts imports from `cloudflare:workers`, for the measuring test,
// which runs the pCloud adapter in Node (test/measure/vitest.config.ts aliases the module here).
// An empty env: the adapter's requests go through the test's own fetch seam, never the network.
// Not typechecked: outside every tsconfig project; lint only.
export const env: Record<string, unknown> = {};
