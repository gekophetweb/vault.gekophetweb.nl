import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

// Inside the dev compose stack the API runs at http://server:3000; on a host shell at localhost.
const apiProxy = process.env.VITE_API_PROXY ?? "http://localhost:3000";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

const git = (args: string): string | null => {
  try {
    return execSync(`git ${args}`, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
};

/**
 * The release tag on HEAD, else the newest release tag (develop does not contain the tagged merge
 * commits on main, so "reachable from HEAD" would lag behind); null outside a git checkout.
 */
function gitTag(): string | null {
  return git("describe --tags --exact-match") ?? git("tag --sort=-v:refname")?.split("\n")[0] ?? null;
}

// Shown in the header and sent with bug reports. Docker builds have no .git: docker/update.sh
// passes the checked-out tag in as APP_VERSION (compose build arg).
const version = process.env.APP_VERSION?.trim() || gitTag() || pkg.version;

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
    // Screen tests run Argon2 and jsdom side by side; under a full parallel run 5 s is too tight on a busy machine.
    testTimeout: 20_000,
  },
});
