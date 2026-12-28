import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The SPA in web/ builds into dist/client; scripts/embed-ui.mjs then puts those files into the
// Worker's own bundle, and refuses a kind of file it does not know.
// The Worker's CSP is `script-src 'self'; style-src 'self'`: the build emits only external
// script and stylesheet files (no inline code, no data: URLs for assets).
export default defineConfig({
  root: "web",
  plugins: [react()],
  build: {
    outDir: "../dist/client",
    emptyOutDir: true,
    assetsInlineLimit: 0,
  },
});
