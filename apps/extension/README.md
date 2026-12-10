# @vault/extension

Browser extension for the vault (Chrome and Firefox, Manifest V3), built with [WXT](https://wxt.dev). Edge, Brave, Opera and Opera GX are Chromium browsers and load the Chrome build.

## Build

```sh
pnpm --filter @vault/extension build           # .output/chrome-mv3
pnpm --filter @vault/extension build:firefox   # .output/firefox-mv3
pnpm --filter @vault/extension dev             # watch + reload (dev:firefox for Firefox)
pnpm --filter @vault/extension test
```

## Load unpacked

Step-by-step install for everyday use, including keeping it in Firefox: [docs/browser-extension-install.md](../../docs/browser-extension-install.md).

- **Chrome / Edge:** open `chrome://extensions` (or `edge://extensions`), enable Developer mode, "Load unpacked", pick `apps/extension/.output/chrome-mv3`. Minimum Chrome 116. On Chrome 116 to 119 the clipboard is cleared after about 60 seconds instead of 30, because those versions round `alarms` delays under a minute up to a minute.
- **Brave / Opera / Opera GX:** the same steps on `brave://extensions` or `opera://extensions`, with the same `chrome-mv3` folder. They need Chromium 116 or newer underneath, which every current release has.
- **Firefox:** open `about:debugging#/runtime/this-firefox`, "Load Temporary Add-on...", pick `apps/extension/.output/firefox-mv3/manifest.json`. Minimum Firefox 140 (142 on Android).

## Use a local server

The default server is `https://vault.gekophetweb.nl`. To use another one, open the sign-in screen, expand "Advanced" and enter the address. For the dev stack (`docker compose -f docker/compose.dev.yml up -d`) that is `http://localhost:3000`. The browser then asks for permission to reach that host; allow it. Plain `http` is accepted only for `localhost`, `127.0.0.1` and `[::1]`; every other server must use `https`.

## Regions

When the server lists more than one region (`GET /api/regions`, see `docs/deploy.md`), the sign-in screen shows a "Region" dropdown. Picking a region asks the browser for access to that region's address, then signs in there. Accounts are separate per region. The list is kept per server, so the dropdown still shows when the server cannot be reached. A server that is not in its own list (a self-hosted address under "Advanced") shows no dropdown.

## Zip for the stores

```sh
pnpm --filter @vault/extension zip           # .output/vaultextension-<version>-chrome.zip
pnpm --filter @vault/extension zip:firefox   # .output/vaultextension-<version>-firefox.zip + -sources.zip
```

The Chrome zip also goes to Edge Add-ons and Opera Add-ons (addons.opera.com). Brave has no store of its own and installs from the Chrome Web Store. Firefox review needs the sources zip. The `.output` folder is git-ignored. The sources zip starts at the repo root and holds the extension, the `packages/` it imports, and the lockfile. That list is in `zip.includeSources` in `wxt.config.ts`. Reviewers rebuild it with [EXTENSION-BUILD.md](../../EXTENSION-BUILD.md) at the root of the zip. If the extension starts importing another workspace package, add it to that list.

## Before publishing

The Firefox add-on id in `wxt.config.ts` is the placeholder `vault@gekophetweb.nl`. Replace it with the real id first. The icons in `public/icon` are placeholders too.

## Permissions

`storage`, `alarms`, `activeTab`, `scripting`, `clipboardWrite` (+ `offscreen` in the Chrome build only), host permission for `https://vault.gekophetweb.nl/*`, no content scripts. Other servers are requested at runtime through the patterns `http://*/*` and `https://*/*` under `optional_host_permissions`, in both builds.

`node scripts/make-icons.mjs` regenerates the placeholder icons.

## Step 2

Step 1 is the popup: sign in, unlock, suggestions, search, details with copy and TOTP, add and edit, generator, fill the current page. Step 2 adds the in-page parts: the icon in login fields, TOTP fill on the next 2FA page, the save/update-login prompt, QR scanning and iframe filling. That needs content scripts on all sites, so the store listings and permission prompts change then.
