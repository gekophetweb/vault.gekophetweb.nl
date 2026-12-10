import { resolve } from "node:path";
import type { Plugin } from "vite";
import { defineConfig } from "wxt";
import { version } from "./package.json";

const OTHER_SERVERS = ["http://*/*", "https://*/*"];

/**
 * zod v4 probes whether eval works by calling `new Function("")` once (`allowsEval`), to decide on its
 * JIT parser. The extension CSP forbids eval, so the probe always fails, but addons.mozilla.org still
 * flags the Function constructor in the bundle. This swaps the probe for its known answer: no eval.
 * It fails the build if a zod update changes that code, so the warning can't silently come back.
 */
function zodWithoutEvalProbe(): Plugin {
  const probe = /export const allowsEval = \/\* @__PURE__\*\/ cached\(\(\) => \{[\s\S]*?\n\}\);/;
  return {
    name: "zod-without-eval-probe",
    transform(code, id) {
      if (!id.replaceAll("\\", "/").endsWith("/zod/v4/core/util.js")) return;
      if (!probe.test(code)) throw new Error("zod-without-eval-probe: allowsEval not found in " + id);
      // zod only reads `allowsEval.value`.
      return { code: code.replace(probe, "export const allowsEval = { value: false };"), map: null };
    },
  };
}

export default defineConfig({
  modules: ["@wxt-dev/module-react"],
  // The Firefox sources zip must let an AMO reviewer rebuild the extension. It imports the workspace
  // packages under packages/, so the zip starts at the repo root and takes only what the build needs.
  // WXT still drops node_modules, test files and .output on top of this list.
  zip: {
    sourcesRoot: resolve(import.meta.dirname, "../.."),
    includeSources: [
      "EXTENSION-BUILD.md",
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      ".npmrc",
      "tsconfig.base.json",
      "apps/extension/**",
      "packages/*/package.json",
      "packages/*/tsconfig*.json",
      "packages/*/src/**",
    ],
  },
  // WXT builds Firefox as MV2 unless told otherwise: both browsers are MV3.
  manifestVersion: 3,
  vite: () => ({
    plugins: [zodWithoutEvalProbe()],
    define: { __APP_VERSION__: JSON.stringify(version) },
    build: { target: "es2022", sourcemap: false },
  }),
  manifest: ({ browser }) => ({
    name: "Vault",
    description: "Zero-knowledge password manager with built-in TOTP",
    version,
    // `offscreen` (Chrome only) hosts the clipboard clear; Firefox's event page has a DOM of its own.
    permissions: ["storage", "alarms", "activeTab", "scripting", "clipboardWrite", ...(browser !== "firefox" ? ["offscreen" as const] : [])],
    host_permissions: ["https://vault.gekophetweb.nl/*"],
    // Other servers are granted at runtime through permissions.request().
    optional_host_permissions: OTHER_SERVERS,
    content_security_policy: { extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'" },
    icons: { 16: "icon/16.png", 32: "icon/32.png", 48: "icon/48.png", 128: "icon/128.png" },
    ...(browser === "firefox"
      ? {
          browser_specific_settings: {
            gecko: {
              id: "vault@gekophetweb.nl",
              // 140 is the first Firefox with data_collection_permissions (below). It is also an ESR.
              strict_min_version: "140.0",
              // Required by addons.mozilla.org for new extensions since 2025-11-03. The extension sends the
              // account email and the vault (passwords, 2FA secrets) to the vault server, end-to-end
              // encrypted. Mozilla does not say whether encrypted data counts, so both are declared.
              data_collection_permissions: { required: ["authenticationInfo", "personallyIdentifyingInfo"] },
            },
            // Firefox for Android has data_collection_permissions from 142.
            gecko_android: { strict_min_version: "142.0" },
          },
        }
      : { minimum_chrome_version: "116" }),
  }),
});
