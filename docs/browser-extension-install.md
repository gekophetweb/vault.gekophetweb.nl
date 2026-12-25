# Installing the browser extension by hand

The extension is not in the Chrome Web Store or on addons.mozilla.org yet. Until it is, build it
from this repository and load it into the browser yourself. It works in Chrome 116+, Edge 116+,
Brave, Opera, Opera GX (any release built on Chromium 116 or newer) and Firefox 140+ (142+ on Android).

## 1. Build it

You need Docker with Compose v2, the same as for the rest of the project. From the repository root:

```sh
docker compose -f docker/compose.dev.yml run --rm tools pnpm install
docker compose -f docker/compose.dev.yml run --rm tools pnpm --filter @vault/extension build
docker compose -f docker/compose.dev.yml run --rm tools pnpm --filter @vault/extension build:firefox
```

With Node 22 and pnpm 9 on your machine you can run the same `pnpm` commands without Docker.

This writes two folders:

| Browser | Folder |
|---|---|
| Chrome, Edge, Brave, Opera, Opera GX | `apps/extension/.output/chrome-mv3` |
| Firefox | `apps/extension/.output/firefox-mv3` |

Leave the folder where it is after installing: the browser loads the extension from it. To update,
pull the new code and run the build again, then reload the extension as described below. If you forget,
the popup says "Vault was updated" with a **Restart Vault** button, which does the same.

## 2a. Chrome and Edge

1. Open `chrome://extensions` (Edge: `edge://extensions`).
2. Turn on **Developer mode** (top right in Chrome, left side in Edge).
3. Click **Load unpacked** and pick the `apps/extension/.output/chrome-mv3` folder.
4. Click the puzzle-piece icon in the toolbar and pin **Vault** so its icon stays visible.

The extension stays installed after a restart. Chrome may show a reminder about extensions in
developer mode; that is expected for an extension loaded this way.

**Update:** build again, then click the reload arrow on the Vault card in `chrome://extensions`.

## 2b. Brave

1. Open `brave://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the `apps/extension/.output/chrome-mv3` folder.
4. Click the puzzle-piece icon in the toolbar and pin **Vault**.

Brave Shields act on web pages, not on the extension's popup, so they need no change.

**Update:** build again, then click the reload arrow on the Vault card in `brave://extensions`.

## 2c. Opera and Opera GX

1. Open `opera://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the `apps/extension/.output/chrome-mv3` folder.
4. Click the cube icon (Extensions) in the toolbar and pin **Vault**.

Opera keeps extensions off search result pages unless you allow it. To fill a login on such a
page, open **Details** on the Vault card and turn on **Allow access to search page results**.
Other sites need nothing extra.

**Update:** build again, then click **Reload** on the Vault card in `opera://extensions`.

## 2d. Firefox

Release Firefox only keeps extensions that Mozilla has signed. Pick one of these.

### For a quick try (removed when Firefox closes)

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and pick `apps/extension/.output/firefox-mv3/manifest.json`.

**Update:** build again, then click **Reload** next to Vault on the same page.

### To keep it (Firefox Developer Edition, Nightly or ESR)

These editions can turn off the signing check. Release and Beta cannot.

1. Make the Firefox zip:
   `docker compose -f docker/compose.dev.yml run --rm tools pnpm --filter @vault/extension zip:firefox`
   This writes `apps/extension/.output/vaultextension-<version>-firefox.zip`.
2. Open `about:config`, search for `xpinstall.signatures.required` and set it to `false`.
3. Open `about:addons`, click the gear icon, choose **Install Add-on From File…** and pick the
   zip. If the file picker only offers `.xpi` files, rename the zip to `.xpi` first.

**Update:** make a new zip and install it the same way; it replaces the old version.

### Allow access to the server

Depending on the Firefox version, Firefox may not grant the extension access to the vault server
at install. If the popup shows an **Allow access** button, click it and accept. You can also do it
in `about:addons` > Vault > **Permissions**.

## 3. Sign in

Click the Vault icon and sign in with your vault account. The extension uses
`https://vault.gekophetweb.nl` unless you change it.

To use your own server or the local dev stack, open **Advanced** on the sign-in screen and enter
the address (for the dev stack: `http://localhost:3000`). The browser then asks for permission to
reach that host; allow it. Plain `http` only works for `localhost`, `127.0.0.1` and `[::1]`.
Every other server needs `https`.

## Removing it

- Chrome and Edge: **Remove** on the Vault card in `chrome://extensions`.
- Brave: **Remove** on the Vault card in `brave://extensions`.
- Opera and Opera GX: **Remove** on the Vault card in `opera://extensions`.
- Firefox: `about:addons` > the **…** menu next to Vault > **Remove**.

Removing it deletes the extension's local copy of your vault. Changes that have not synced yet are
lost, so open the popup once first and let it sync.
