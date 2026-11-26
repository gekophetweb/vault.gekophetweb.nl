import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/node_modules/**", "**/dist/**", "**/coverage/**", ".superpowers/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // @vault/core runs in browsers and workers: no Node built-ins, no Buffer.
    files: ["packages/core/src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [{ group: ["node:*"], message: "@vault/core must not import Node built-ins." }],
          paths: ["fs", "path", "crypto", "buffer"].map((name) => ({
            name,
            message: "@vault/core must not import Node built-ins.",
          })),
        },
      ],
      "no-restricted-globals": [
        "error",
        { name: "Buffer", message: "Use Uint8Array; Buffer is Node-only." },
        { name: "URL", message: "No WHATWG URL in core; parse by hand." },
        { name: "URLSearchParams", message: "No WHATWG URL in core; parse by hand." },
      ],
    },
  },
);
