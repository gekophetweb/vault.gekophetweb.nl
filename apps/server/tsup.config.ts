import { defineConfig } from "tsup";

// Production bundle: one ESM file with the workspace packages and every npm dependency inlined.
// Only the native argon2 binding stays external; the Docker image copies it next to the bundle.
export default defineConfig({
  entry: { main: "src/main.ts", prepare: "src/db/prepare-cli.ts", operator: "src/db/operator-cli.ts" },
  outExtension: () => ({ js: ".mjs" }), // .mjs: Node treats it as ESM without a package.json in the image
  format: ["esm"],
  platform: "node",
  target: "node22",
  outDir: "dist",
  clean: true,
  sourcemap: false,
  splitting: false,
  noExternal: [/^(?!@node-rs\/argon2$)/],
  external: ["@node-rs/argon2"],
  // CommonJS dependencies (nodemailer) call require() for Node built-ins.
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
