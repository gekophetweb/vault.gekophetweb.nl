# @vault/extension

Browser extension for the vault (Chrome and Firefox, Manifest V3), built with [WXT](https://wxt.dev). Edge loads the Chrome build.

## Build

```sh
pnpm --filter @vault/extension build           # .output/chrome-mv3
pnpm --filter @vault/extension build:firefox   # .output/firefox-mv3
pnpm --filter @vault/extension dev             # watch + reload (dev:firefox for Firefox)
pnpm --filter @vault/extension test
```

## Load unpacked

- **Chrome / Edge:** open `chrome://extensions` (or `edge://extensions`), enable Developer mode, "Load unpacked", pick `apps/extension/.output/chrome-mv3`. Minimum Chrome 116.
- **Firefox:** open `about:debugging#/runtime/this-firefox`, "Load Temporary Add-on...", pick `apps/extension/.output/firefox-mv3/manifest.json`. Minimum Firefox 115.

## Zip for the stores

```sh
pnpm --filter @vault/extension zip           # .output/vault-<version>-chrome.zip
pnpm --filter @vault/extension zip:firefox   # .output/vault-<version>-firefox.zip (+ sources zip)
```

## Permissions

`storage`, `alarms`, `activeTab`, `scripting`, `clipboardWrite` (+ `offscreen` in the Chrome build only), host permission for `https://vault.gekophetweb.nl/*`, no content scripts. Other servers are requested at runtime: Chrome lists the patterns `http://*/*` and `https://*/*` under `optional_host_permissions`; the Firefox build puts the same patterns in `optional_permissions`, because Firefox 115 has no `optional_host_permissions` key.

The Firefox add-on id in `wxt.config.ts` is a placeholder; set the real one before publishing.

The icons in `public/icon` are placeholders (`node scripts/make-icons.mjs` regenerates them).
