import { resolve } from "node:path";
import type { Plugin } from "vite";
import { defineConfig } from "wxt";
import { version } from "./package.json";

const OTHER_SERVERS = ["http://*/*", "https://*/*"];

type Patch = { find: RegExp; replace: string; count: number };

/**
 * Rewrites a dependency file at build time. Every pattern must match exactly `count` times, so a
 * dependency update that changes the code fails the build instead of silently undoing the patch.
 */
function patchDependency(name: string, file: string, patches: Patch[]): Plugin {
  return {
    name: `patch-${name}`,
    enforce: "pre",
    transform(code, id) {
      if (!id.replaceAll("\\", "/").endsWith(file)) return;
      for (const { find, replace, count } of patches) {
        const found = code.match(new RegExp(find.source, "g"))?.length ?? 0;
        if (found !== count) throw new Error(`patch-${name}: expected ${count} match(es) of ${find} in ${id}, found ${found}`);
        code = code.replace(new RegExp(find.source, "g"), replace);
      }
      return { code, map: null };
    },
  };
}

/**
 * addons.mozilla.org flags the Function constructor and innerHTML in the bundle. Neither is reachable
 * in this extension, so these patches take them out instead of leaving them for the reviewer.
 */
const amoPatches: Plugin[] = [
  // zod v4 probes whether eval works with `new Function("")` (`allowsEval`) to pick its JIT parser.
  // The extension CSP forbids eval, so the answer is always no. zod only reads `allowsEval.value`.
  patchDependency("zod", "/zod/v4/core/util.js", [
    {
      find: /export const allowsEval = \/\* @__PURE__\*\/ cached\(\(\) => \{[\s\S]*?\n\}\);/,
      replace: "export const allowsEval = { value: false };",
      count: 1,
    },
  ]),
  // React DOM uses innerHTML to create inert <script> elements and to apply dangerouslySetInnerHTML.
  // The popup renders neither, so both now throw rather than write HTML.
  patchDependency("react-dom", "/react-dom/cjs/react-dom-client.production.js", [
    {
      find: /nextResource = ownerDocument\.createElement\("div"\);\s*nextResource\.innerHTML = "<script>\\x3c\/script>";\s*nextResource = nextResource\.removeChild\(\s*nextResource\.firstChild\s*\);/,
      replace: 'throw Error("Vault: <script> elements are not rendered");',
      count: 1,
    },
    {
      find: /\(domElement\.innerHTML = key\)/,
      replace: '(() => { throw Error("Vault: dangerouslySetInnerHTML is not supported"); })()',
      count: 2,
    },
  ]),
];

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
    plugins: amoPatches,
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
