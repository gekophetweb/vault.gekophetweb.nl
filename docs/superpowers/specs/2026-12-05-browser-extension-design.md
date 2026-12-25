# Browser extension (Chrome and Firefox) — design

Date: 2026-12-05. Builds on the main design ([2026-11-26-password-vault-design.md](2026-11-26-password-vault-design.md)
§8.5, Phase 3) and the teams design ([2026-11-27-teams-design.md](2026-11-27-teams-design.md) §9).

## 1. Intent

Phase 3 of the vault: a browser extension so the vault is at hand on every site, without opening the
web app. Free TOTP next to the password is the reason people come, so the extension must make both
quick to use: open the popup on a login page, see the item for this site, fill or copy it, copy the
2FA code.

One codebase (WXT, Manifest V3) builds for Chrome (and Edge) and Firefox.

## 2. Delivery in two steps

The user chose two steps.

- **Step 1 (this design, in detail):** the popup. Sign in, unlock, auto-lock, the vault switcher,
  suggestions for the current site, search, item details with copy and TOTP, add and edit items
  (site filled in), the generator, and **fill the current page from the popup**.
- **Step 2 (outline in §12, designed in detail later):** the in-page parts: the inline icon in login
  fields, TOTP fill on the next 2FA page, the save/update-login prompt, and scanning a QR code shown on
  the page.

Step 1 is usable every day on its own. Each step gets its own implementation plan.

## 3. Goals, non-goals, anti-goals

**Goals (step 1)**
- Sign in to an existing account (email, master password, login 2FA code when the account has it).
- Unlock with the master password after a lock; auto-lock after a timeout the user sets.
- Popup lists: "Suggested for this site" above the full list, search, the vault switcher.
- Item details: copy username, password and TOTP code (with countdown); open the site.
- Add and edit login items in any vault the user can write to; the current tab's address is filled
  in when adding.
- Password generator (characters and passphrase), with "use this password" when adding or editing.
- Fill username and password into the current page from the popup.
- Works offline from the encrypted cache once signed in on this browser.
- Builds and loads in Chrome and Firefox; zip files ready for the stores.

**Non-goals (step 1)**
- Creating an account, email verification, account recovery, password change, login 2FA setup,
  import, export, account deletion, feedback screens: these stay in the web app. The extension links
  to the web app for them.
- Team management (teams spec §3). Folder management (create, rename, delete, move folders). The
  item form only picks an existing folder.
- Trash view and restore. Deleting an item from the extension moves it to the trash, as on the web.
- Store publishing itself: the user uploads the builds with their own developer accounts.
- Safari, and Chromium browsers other than Chrome and Edge (they may work, but aren't tested).

**Anti-goals** (would make it a failure even if it works)
- Any key, password or decrypted item reaching a web page's JavaScript or the page's storage.
- Filling credentials into a page whose site doesn't match the item, without the user seeing that.
- A different encryption or item format from the web app: the extension uses `@vault/core` and
  `@vault/vault-client` as they are.
- Changes to the server or the web app that the extension forces. Step 1 needs none (§5).

## 4. Approaches

| | Approach | Trade-off |
|---|---|---|
| **1 (chosen)** | **The background holds the vault.** The background script signs in, unlocks, syncs, auto-locks and keeps the keys. The popup (and in step 2 the page scripts) only send it requests. | Matches the main spec ("keys stay in the background service worker"). Step 2 adds requests, not a new structure. Auto-lock and sync work while the popup is closed. Costs a new session layer for the background, about the size of the web app's. |
| 2 | The popup holds the vault: it unlocks and syncs each time it opens; the background does little. | Quicker for step 1, but auto-lock and background sync get awkward, and step 2 forces a move to approach 1. Ruled out. |
| 3 | Approach 1, plus a shared session package pulled out of `apps/web/src/session.ts` for both clients. | One copy of the sign-in logic, but the working, tested web app must be refactored first. Can be a later cleanup if the two session layers end up nearly the same. |

The user picked approach 1. The popup UI is React, with the web app's colours and fonts *(my call)*.

## 5. What exists and what it means

- **Auth is bearer tokens**, not cookies (`apps/server/src/auth/middleware.ts`): an access JWT and a
  refresh token (`packages/api-client` refreshes and rotates). An extension can use this as is.
- **No CORS on the server.** Requests from the background script and extension pages to a host in
  the extension's `host_permissions` are not subject to CORS in Chrome or Firefox, so the server
  needs no change. The server's CSP (`connect-src 'self'`) applies to the web app's pages only.
- The API already knows the client: `deviceType: "extension"` exists in `DeviceType`, and feedback's
  `context.client` has `"extension"`.
- `@vault/vault-client` holds sync, the offline cache format (`VaultStorage`), spaces and teams
  (`VaultAccount`), and `filterItems` / `urlHost` for search. It has no URL matching by rule yet.
- `apps/web/src/session.ts` (about 850 lines) wraps login, unlock, refresh-token storage, the sync loop
  and auto-lock, but depends on `window`, `localStorage`, Web Locks and DOM events. The extension
  writes its own session for the background (approach 1); small pure helpers may be copied.
- `apps/web/src/idb-storage.ts` is the IndexedDB `VaultStorage` (via `idb`). IndexedDB is available
  in the background of both browsers, so it can be reused (copied or moved to a shared spot, builder's
  call).
- Item URLs carry a match rule `domain | host | exact | never`, default `domain`
  (`packages/core/src/item.ts`).

## 6. Architecture

```
apps/extension/            WXT, MV3, React popup
  entrypoints/
    background.ts          the session: api client, VaultAccount, sync, auto-lock, message handlers
    popup/                 React UI; talks to the background only through messages
  src/
    session.ts             background session (sign in, unlock, lock, sign out, restore)
    messages.ts            typed request/response protocol between popup and background
    storage.ts             IndexedDB VaultStorage + account record (from apps/web)
    fill.ts                the function injected into the page to fill a login form
packages/core              + URL matching by rule (shared with web and phone later)
```

- **Background:** Chrome runs it as a service worker, Firefox as an event page (WXT handles both). It
  owns the one `ApiClient` and the one `VaultAccount`. It is the only writer of the cache.
- **Popup:** asks the background for state and data, renders it, sends actions. It holds no keys. It
  receives decrypted items only to show them (it is an extension page, not a web page).
- **Messages:** one typed protocol (`runtime.sendMessage` request/response, plus a port or a "changed"
  broadcast so an open popup refreshes after a sync). The background rejects messages from anything
  other than the extension's own pages (check `sender.id` and that there is no `sender.tab` for popup
  requests).
- **Manifest V3 for both browsers** (WXT builds Firefox as MV2 unless told otherwise) *(my call)*.
  Minimum versions: Chrome 116, Firefox 115 (`storage.session`).
- **Firefox host permission:** in Firefox MV3 the user can withhold or revoke host permissions, the
  default server's included. The sign-in and unlock screens check for the server's permission and ask
  for it (`permissions.request`) when it's missing.
- **Libraries:** WXT's `browser` API wrapper for both browsers *(my call)*. The builder picks
  the exact WXT, React and test tooling versions (latest, as everywhere in the repo).

## 7. Keys, tokens and the background being stopped

Both browsers stop an idle background (Chrome after about 30 s). The unlocked vault must survive that
without asking for the password again.

- **Account key:** while unlocked it is kept in `storage.session` (memory only, cleared when the
  browser closes, not readable by content scripts). When the background starts and finds it, it
  reopens the account from the cache and syncs. On lock and sign-out it is removed. This is the "or
  in session storage" of main spec §8.5, and the one place the extension differs from the web app,
  whose account key lives in memory only.
- **Access token:** in `storage.session` too (it expires in minutes anyway).
- **Refresh token:** in `storage.local`, like the web app's `localStorage`, so a browser restart
  needs the master password (unlock) but not a full sign-in. Same risk note as the web app: it is a
  bearer credential that can't decrypt anything. A rotated refresh token is written to `storage.local`
  the moment the response arrives. If the browser stops the background in the gap between the server
  rotating it and the write, the old token is refused later and the user signs in again. That is rare
  and accepted *(my call: closing it fully needs a server change, which this design avoids)*.
  *(Since the 2026-12-22 security audit it is never on disk in the clear: `storage.local` holds it sealed
  (AES-GCM, key HKDF'd from the account key, the user id as associated data), so a copied profile can't use it
  without the master password. In the clear it is only in `storage.session` while unlocked, and the unlock opens
  the sealed copy after a browser restart. A lock drops the clear copy; a refresh still under way at the lock
  keeps its new token in `storage.session` until the next unlock seals it. Older versions' plaintext tokens are
  sealed at the next unlock.)*
- **Account record** (email, KDF params, salt, wrapped account key, keypair upload) and the encrypted
  space caches: IndexedDB, as in the web app, for offline unlock.
- **Argon2** runs in the background *(my call: Chrome's service worker can't start a dedicated
  worker; one Argon2 run blocks it for about a second, which is fine)*. The manifest CSP allows
  `'wasm-unsafe-eval'` for hash-wasm.
- KDF params are checked with `assertKdfParams` before Argon2, as in the web app.

## 8. Features (step 1)

### 8.1 Sign in, unlock, lock, sign out
- **Sign in:** email and master password; on `totp_required` a 2FA code field. `deviceType:
  "extension"`, device name "<Browser> extension" *(my call)*. Errors as in the web app (wrong
  password, unverified email: "confirm your email first", with a link to the web app).
- **Server address:** `https://vault.gekophetweb.nl` by default. An "Advanced" fold on the sign-in
  screen lets the user enter another address (e.g. `http://localhost:…` for development). The
  extension then asks for that host's permission (`permissions.request`); the default host is in the
  manifest's `host_permissions`.
- **Links to the web app:** "Create an account", "Forgot password" open the web app on the configured
  server in a new tab.
- **Unlock:** when a refresh token and an account record exist but no account key in session:
  master password, Argon2 over the cached params, unwrap the cached account key (offline unlock, as
  in the web app). Wrong password: same message as the web app.
- **Lock** (button in the popup, auto-lock, browser closed): the account key and access token leave
  `storage.session`, the `VaultAccount` is locked. **Sign out:** also revokes the session on the server
  (while locked with the session's sign-out token, as the refresh token is sealed then), removes both tokens, and wipes this
  user's cache. When the server didn't confirm it, the sign-in screen says so.
- **Auto-lock:** choices 1, 5, 15, 60 minutes and never, default 15, as in the web app. Measured from
  the last use of the extension (popup opened or used, a fill) *(my call: the extension can't see
  activity elsewhere)*, checked with `alarms` and also on every background start (the deadline is
  stored, so a stopped background still locks on time).
- **Session ended by the server** (refresh refused): back to the sign-in screen with a notice, as in
  the web app. Locked, the extension has no token to send, so a request still under way then is no such refusal *(changed
  2026-12-25)*.

### 8.2 Vault switcher
- At the top of the popup: "All vaults" (default), "My vault", and each team the user can see,
  exactly as main spec §8.5 says. The list, search and suggestions follow the choice; each row in
  "All vaults" shows its vault. The choice is remembered on this browser (`storage.local`).
- **Teams on a new device:** the teams spec makes a team usable on a device only when that device saw
  the invite or the user says "I know this team". The extension is a new device, so after the first
  sign-in every team is unverified. The switcher shows them under "Teams to confirm" with the team
  name and an "I know this team" button (`acknowledgeTeam`), and the same for "a team you were in
  before" *(my call: without it, team items never show in the extension)*.

### 8.3 Suggestions and the list
- **URL matching** goes in `packages/core` (pure, tested): given a tab URL and an item URL with its
  rule, does it match, and how strongly.
  - `exact`: same scheme, host, port and path (query and fragment ignored) *(my call)*.
  - `host`: same host; the port is ignored (`example.com` matches `example.com:8443`).
  - `domain`: same registrable domain (`login.example.co.uk` matches `example.co.uk`), using the
    Public Suffix List via a maintained library (e.g. `tldts`) *(my call)*. IP addresses and
    `localhost` match by host, port ignored.
  - `never`: no match.
  - Only `http:` and `https:` tabs get suggestions; an item URL without a scheme is read as `https://`.
- **"Suggested for this site"** above the full list: matching items, strongest first (exact, host,
  domain), favourites first among equal matches, then by name. Hidden when there are none or the tab
  isn't a web page. The full list below is the normal list (all live items in the chosen vault,
  favourites first, then by name), and search filters both with `filterItems`.
- Deleted items never show.

### 8.4 Item details
- Name, vault, folder, username, password (hidden, with show), TOTP code with countdown, URLs, notes,
  custom fields (hidden ones masked).
- Copy buttons for username, password, TOTP code and custom field values. Copied secrets are cleared
  from the clipboard after 30 s, as in the web app *(see §11 on how)*.
- "Open" opens the item's first URL in a new tab, with the host it opens below the buttons. There is none for an address that
  reads like another one than it opens (`hidesHost`) *(changed 2026-12-25)*.
- "Fill" (§8.6), "Edit", "Delete" (to the trash, with a confirm).

### 8.5 Add and edit
- Fields: name, username, password (with generator), URLs with match rule, TOTP (paste the secret or
  an `otpauth://` URI), notes, folder, vault, favourite. Custom fields and password history are kept
  but not edited in step 1 *(my call)*; the web app edits them.
- **Adding:** the current tab's address (origin only, e.g. `https://login.example.com`) is filled in
  as the first URL with the `domain` rule, and the name defaults to the host without `www.` *(my
  call)*. The user can edit or remove both.
- **Vault on add:** the one picked in the switcher, or "My vault" when "All vaults" is picked; the form
  lets the user pick another vault they can write to. Moving an existing item to another vault is not
  in the extension (the web app has "Move to team").
- Saving goes through `vault-client` (encrypt, queue, sync), so offline edits sync later like on the web.

### 8.6 Fill from the popup
- On an item (and on each suggestion row), "Fill" fills username and password into the current tab
  and closes the popup.
- It uses `scripting.executeScript` with `activeTab` (no permission for all sites in step 1): a small
  function finds the login form (a visible password field and the username field before it) in the
  top frame and sets the values with input events, so frameworks see the change.
- **Site check:** "Fill" is offered without a question only when the item matches the tab (§8.3). For
  an item that doesn't match, it asks "This item is for example.com. Fill it into other.org?" first.
  Fill never runs on a non-`https` page other than `localhost`/IP without the same question *(my call)*.
- Step 1 fills the top frame only; iframes come in step 2.

### 8.7 Generator
- The same options as the web app (characters: length, sets, skip look-alikes, minimums;
  passphrases: words, separator, capitals, number), using `@vault/core`. Copy, and "use this
  password" when opened from the item form. Last options remembered (`storage.local`).

### 8.8 Sync
- On unlock, then every minute while unlocked (`alarms`; the alarm wakes the background), and after a
  write (debounced, as in the web app). Sync errors and rejected writes show as a small status line,
  as in the web app.

## 9. Permissions (step 1)

`storage`, `alarms`, `activeTab`, `scripting`, `clipboardWrite`, host permission for the default
server, optional host permissions for other servers. No `<all_urls>`, no content scripts: these come
in step 2 and will need the store listings and permission prompts updated then.

## 10. Testing and build

- `packages/core` URL matching: unit tests with many cases (subdomains, public suffixes like
  `co.uk` and `github.io`, ports, IPs, localhost, `never`, missing scheme).
- Extension session and message handlers: unit tests with Vitest against a fake API (as the web
  app's `fake-server.ts`) and WXT's fake browser APIs, covering sign in with 2FA, unlock, lock,
  background restart with the key in `storage.session`, auto-lock deadline after a restart, sign out.
- Popup: component tests for suggestions order, switcher, add with prefilled site, fill confirm.
- Build: `pnpm --filter @vault/extension build` and `build:firefox`, plus `zip` for both. CI builds
  both and runs the tests; `pnpm typecheck` and `pnpm lint` cover the new app.
- End-to-end: Playwright can load an unpacked Chrome extension; one e2e test (sign in from the popup,
  see a suggestion, fill a test page) is added to the existing e2e setup *(left to the builder whether
  it fits the Docker e2e runner in step 1; if not, it is a follow-up)*.

## 11. Left to the builder
- Copy and clipboard clearing: copy from the popup with `navigator.clipboard`; clearing 30 s later
  after the popup closed needs the background (Firefox can write the clipboard there with
  `clipboardWrite`; Chrome needs an offscreen document). Pick the simplest that works in both.
- Exact message names and shapes, file layout inside `apps/extension`, React structure.
- Whether `idb-storage.ts` is copied or moved into a shared package.
- Popup size and layout details, within the web app's look.
- Icons (a simple placeholder until the user supplies artwork).

## 12. Step 2 outline (designed later)
- Content scripts on all sites (`<all_urls>`), inside the page's isolated world, never exposing data
  to the page: the inline icon in login fields, which asks the background for matches and fills on
  click.
- TOTP fill on the next 2FA page after a fill.
- Save or update a login after a form submit (main spec §8.5), with the vault picker.
- Scan a QR code shown on the page (capture the visible tab, decode with `jsqr`).
- Iframe filling, with the same site check against the frame's own origin.
