# Building the Vault browser extension from source

These steps are for reviewers on addons.mozilla.org. They rebuild the Firefox add-on from the sources zip.

The extension is built with [WXT](https://wxt.dev), which uses Vite to bundle and minify the code. It lives in `apps/extension`. It imports three workspace packages from this zip: `packages/core`, `packages/api-client` and `packages/vault-client`. These ship as TypeScript source and get bundled into the extension. Everything else comes from npm, pinned in `pnpm-lock.yaml`.

## Requirements

- Node.js 22 or newer (CI builds with Node 22)
- pnpm 9.15.0, the version pinned in `package.json` under `packageManager`

To get the pinned pnpm, either run `corepack enable` or `npm install -g pnpm@9.15.0`.

Linux, macOS and Windows all work. No network access is needed beyond installing packages from the npm registry.

## Build

Run these from the root of the extracted zip:

```sh
pnpm install --frozen-lockfile
pnpm --filter @vault/extension build:firefox
```

The built add-on is in `apps/extension/.output/firefox-mv3/`. Its contents match the uploaded `vaultextension-<version>-firefox.zip`.

To produce that zip again, run:

```sh
pnpm --filter @vault/extension zip:firefox
```

The zip is written to `apps/extension/.output/`.

## Notes

- `apps/extension/wxt.config.ts` generates `manifest.json`. The Firefox-specific keys are there too: the gecko id, `data_collection_permissions` and `optional_permissions`.
- `wxt.config.ts` also holds a small Vite plugin, `zodWithoutEvalProbe`. It removes zod's `new Function("")` probe from the bundle, so the extension never calls the Function constructor. Its comment explains why.
- The source tree uses no code generation or remote code. The only build-time value is the version string, which `wxt.config.ts` reads from `apps/extension/package.json`.

## Linter warnings

The validator reports two "Unsafe assignment to innerHTML" warnings in `chunks/popup-*.js`. Both are inside React DOM 19, bundled unchanged from npm:

- `o.innerHTML = "<script></script>"` is a fixed string. React uses it to create a script element that won't run.
- `e.innerHTML = n` is React's handling of the `dangerouslySetInnerHTML` prop.

The extension's own code never uses `dangerouslySetInnerHTML` or `innerHTML`, so the second line never runs. You can check this with `grep -rn "innerHTML" apps/extension packages/*/src`: the only match is a test file (`fill.test.ts`), which is not part of the build.
