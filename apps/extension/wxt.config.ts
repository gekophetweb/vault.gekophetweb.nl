import { defineConfig } from "wxt";
import { version } from "./package.json";

const OTHER_SERVERS = ["http://*/*", "https://*/*"];

export default defineConfig({
  modules: ["@wxt-dev/module-react"],
  // WXT builds Firefox as MV2 unless told otherwise: both browsers are MV3.
  manifestVersion: 3,
  vite: () => ({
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
    // Other servers are granted at runtime through permissions.request(). Firefox MV3 below 128 has no
    // optional_host_permissions key: there the match patterns go in optional_permissions (see README).
    ...(browser === "firefox" ? { optional_permissions: OTHER_SERVERS } : { optional_host_permissions: OTHER_SERVERS }),
    content_security_policy: { extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'" },
    icons: { 16: "icon/16.png", 32: "icon/32.png", 48: "icon/48.png", 128: "icon/128.png" },
    ...(browser === "firefox"
      ? {
          browser_specific_settings: {
            gecko: {
              id: "vault@gekophetweb.nl",
              strict_min_version: "115.0",
              // Required by addons.mozilla.org for new extensions since 2025-11-03. The extension sends the
              // account email and the vault (passwords, 2FA secrets) to the vault server, end-to-end
              // encrypted. Mozilla does not say whether encrypted data counts, so both are declared.
              data_collection_permissions: { required: ["authenticationInfo", "personallyIdentifyingInfo"] },
            },
          },
        }
      : { minimum_chrome_version: "116" }),
  }),
});
