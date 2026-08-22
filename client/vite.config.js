// client/vite.config.js
//
// This is a build-only workspace -- it has no dev server of its own and
// isn't served directly. It exists to turn npm packages (the Pera/Defly/Lute
// wallet SDKs + algosdk) into plain <script type="module"> files that
// public/*.html can load, since public/ has no bundler of its own (it's
// served as-is by Express's express.static in ../src/server.js).
//
// Run `npm run build` (or `npm run watch` while developing) from inside
// client/ -- output lands in ../public/js/, committed like any other static
// asset. There is no server-side build step; public/js/ is checked in.

import { defineConfig } from "vite";
import { resolve } from "node:path";
import { nodePolyfills } from "vite-plugin-node-polyfills";

export default defineConfig({
  plugins: [
    // @algorandfoundation/xhd-wallet-api (pulled in transitively by the
    // Pera/Defly/Lute wallet SDKs for ARC-52 HD key derivation) imports
    // Node's `crypto` module directly. Vite's dev server externalizes that
    // silently; Rollup's production build fails without a real polyfill.
    nodePolyfills({
      include: ["crypto", "buffer", "stream", "util"],
      globals: { Buffer: true, process: true, global: true },
    }),
  ],
  build: {
    outDir: resolve(__dirname, "../public/js"),
    emptyOutDir: false, // public/js may hold hand-written files too -- never wipe the whole dir
    target: "es2020",
    rollupOptions: {
      input: {
        // One entry per page that needs wallet SDKs. Add a new line here
        // (and a matching file in src/pages/) whenever another auditpay
        // page needs to connect a wallet or sign a transaction.
        login: resolve(__dirname, "src/pages/login.js"),
        register: resolve(__dirname, "src/pages/register.js"),
        reports: resolve(__dirname, "src/pages/reports.js"),
      },
      output: {
        format: "es",
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
});
