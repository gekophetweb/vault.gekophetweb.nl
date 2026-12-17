import { builtinModules } from "node:module";
import js from "@eslint/js";
import tseslint from "typescript-eslint";

// Every Node builtin, both bare ("fs", "fs/promises") and prefixed ("node:fs").
const NODE_BUILTIN_NAMES = [...new Set(builtinModules.flatMap((m) => [m, m.replace(/^node:/, "")]))];
// Newer Node versions list some modules only as "node:x" (node:sqlite, node:test ...): the Set keeps each path
// once, since ESLint rejects duplicate entries.
const nodeBuiltinPaths = [...new Set(NODE_BUILTIN_NAMES.flatMap((name) => [name, `node:${name}`.replace(/^node:node:/, "node:")]))].map((name) => ({
  name,
  message: "@vault/core must not import Node built-ins.",
}));

// Runtime-specific globals that must never appear in core (use globalThis.crypto, TextEncoder, Uint8Array).
const restrictedGlobals = {
  Buffer: "Use Uint8Array; Buffer is Node-only.",
  process: "Core must not depend on Node's process.",
  window: "Core must run in workers and React Native: no window.",
  document: "Core must run in workers and React Native: no document.",
  atob: "Use fromB64url/toB64url from core.",
  btoa: "Use fromB64url/toB64url from core.",
  localStorage: "Core must not touch browser storage.",
  navigator: "Core must not depend on navigator.",
  URL: "No WHATWG URL in core; parse by hand.",
  URLSearchParams: "No WHATWG URL in core; parse by hand.",
};

export default tseslint.config(
  { ignores: [".claude/**", "**/node_modules/**", "**/dist/**", "**/coverage/**", ".superpowers/**", "e2e/out/**", "**/playwright-report/**", "**/test-results/**", "**/.output/**", "**/.wxt/**", "apps/mobile/android/**", "apps/mobile/ios/**", "apps/mobile/.expo/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  // `const { secret: _s, ...rest } = obj` is how we drop a field: the dropped name is meant to go unused.
  {
    rules: { "@typescript-eslint/no-unused-vars": ["error", { ignoreRestSiblings: true }] },
  },
  // Node scripts at the repo root.
  {
    files: ["scripts/**/*.mjs"],
    languageOptions: { globals: { console: "readonly", process: "readonly" } },
  },
  // The mobile app's Node scripts (make-icons.mjs).
  {
    files: ["apps/mobile/scripts/**/*.mjs"],
    languageOptions: { globals: { console: "readonly", process: "readonly", Buffer: "readonly" } },
  },
  // Expo, Metro, Babel and Jest load these configs as CommonJS under Node.
  {
    files: ["apps/mobile/*.config.js", "apps/mobile/plugins/*.js"],
    languageOptions: {
      sourceType: "commonjs",
      globals: { require: "readonly", module: "writable", __dirname: "readonly" },
    },
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
  // @vault/core, @vault/vault-client and @vault/api-client run in browsers, workers, the extension and React Native:
  // no Node built-ins, no DOM/Node globals.
  ...[
    ["packages/core/src/**/*.ts", "@vault/core"],
    ["packages/vault-client/src/**/*.ts", "@vault/vault-client"],
    ["packages/api-client/src/**/*.ts", "@vault/api-client"],
  ].map(([files, pkg]) => ({
    files: [files],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [{ group: ["node:*"], message: `${pkg} must not import Node built-ins.` }],
          paths: nodeBuiltinPaths.map((p) => ({ ...p, message: `${pkg} must not import Node built-ins.` })),
        },
      ],
      "no-restricted-globals": [
        "error",
        ...Object.entries(restrictedGlobals).map(([name, message]) => ({ name, message })),
      ],
    },
  })),
);
