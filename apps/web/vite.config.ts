import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

// Inside the dev compose stack the API runs at http://server:3000; on a host shell at localhost.
const apiProxy = process.env.VITE_API_PROXY ?? "http://localhost:3000";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify(version) },
  plugins: [react()],
  server: {
    host: true,
    port: 5173,
    strictPort: true,
    proxy: { "/api": { target: apiProxy, changeOrigin: false } },
  },
  worker: { format: "es" },
  build: {
    // The server's CSP allows no inline scripts or styles and no data: fonts/scripts:
    // never inline assets, and keep the module preload polyfill out of index.html.
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    target: "es2022",
    sourcemap: false,
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["test/setup.js"],
    restoreMocks: true,
  },
});
