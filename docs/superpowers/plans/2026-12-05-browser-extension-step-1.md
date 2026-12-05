# Browser extension, step 1 (popup) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Chrome and Firefox extension (one WXT codebase) whose popup signs in, unlocks, lists and suggests items across vaults, shows TOTP codes, adds and edits items, generates passwords and fills the current page.

**Architecture:** The background script owns the session: one `ApiClient`, one `VaultAccount` from `@vault/vault-client`, the IndexedDB cache, auto-lock and sync alarms. The account key and access token are kept in `storage.session` so a stopped background can reopen the account. The React popup holds no keys and talks to the background only through one typed message protocol. URL matching by rule is new, pure code in `@vault/core`.

**Tech Stack:** WXT (Manifest V3 for both browsers), React 19, TypeScript, Vitest (+ WXT `fakeBrowser`, `fake-indexeddb`, jsdom, Testing Library), `idb`, `tldts`, `hash-wasm`, existing `@vault/core`, `@vault/api-client`, `@vault/vault-client`.

**Spec:** [docs/superpowers/specs/2026-12-05-browser-extension-design.md](../specs/2026-12-05-browser-extension-design.md) (read it before any task; section numbers below refer to it).

## Global Constraints

- Manifest V3 for both builds; minimum Chrome 116, Firefox 115 (`browser_specific_settings.gecko.strict_min_version: "115.0"`).
- Permissions: `storage`, `alarms`, `activeTab`, `scripting`, `clipboardWrite`, plus `offscreen` in the Chrome build only. `host_permissions`: `https://vault.gekophetweb.nl/*`. `optional_host_permissions`: `http://*/*`, `https://*/*` (other servers; if the Firefox 115 floor doesn't support that key, put the patterns in `optional_permissions` for the Firefox build and say so in the README). No `<all_urls>`, no content scripts.
- Extension page CSP: `script-src 'self' 'wasm-unsafe-eval'; object-src 'self'`.
- Default server `https://vault.gekophetweb.nl`. `deviceType: "extension"`. Device name `"<Browser> extension"` (`Chrome extension`, `Firefox extension`, `Edge extension`).
- Auto-lock choices `[1, 5, 15, 60, 0]` minutes (0 = never), default 15. Clipboard clear after 30 000 ms. Sync every 60 s while unlocked, and 1 000 ms after a write.
- The account key, access token and decrypted items never go to a content script or a web page; `storage.session` access level stays `TRUSTED_CONTEXTS`.
- KDF params are checked with `assertKdfParams(kdf, KDF_MIN)` before any Argon2 run.
- `@vault/core` rules apply to new core code: no `URL`, no `window`, no Node built-ins (eslint enforces).
- Dependencies are never version-pinned: add with `pnpm add <pkg>` (caret ranges, latest majors).
- No changes to `apps/server` or `apps/web` behaviour.
- Commits on `feature/browser-extension`, conventional style (`feat(extension): …`, `feat(core): …`), no AI attribution trailer.

## Review Focus

1. **The background is stopped between two popup messages** (Chrome kills it after ~30 s idle): the next message must find the account unlocked again from `storage.session`, not show the unlock screen. Test in Task 4.
2. **The auto-lock deadline passes while the background is stopped**: on the next start the session must lock before answering anything. Test in Task 5.
3. **A tab that isn't a web page** (`chrome://extensions`, `about:addons`, the new-tab page, a `file:` URL): no suggestions, the add form gets no URL, and Fill is not offered, with no error. Tests in Tasks 1, 6 and 9.
4. **An item URL typed without a scheme or with junk** (`example.com`, `  EXAMPLE.com/login `, `not a url`): it matches like `https://example.com`, and junk never throws. Test in Task 1.
5. **Fill into a page with no password field, or an item with no username/password**: report "No login form found on this page" or fill only what exists. It must never throw inside the page or type into a random field. Test in Task 7.

---

### Task 1: URL matching in `@vault/core`

**Files:**
- Create: `packages/core/src/url-match.ts`
- Modify: `packages/core/src/index.ts` (export), `packages/core/package.json` (`tldts` dependency)
- Test: `packages/core/test/url-match.test.ts` (follow the folder the other core tests use)

**Interfaces:**
- Produces:
  - `type UrlMatch = "exact" | "host" | "domain"`
  - `matchUrl(tabUrl: string, itemUrl: string, rule: "domain" | "host" | "exact" | "never"): UrlMatch | null`
  - `matchItem(tabUrl: string, urls: readonly { url: string; match: "domain" | "host" | "exact" | "never" }[]): UrlMatch | null` (strongest match over all URLs)
  - `MATCH_RANK: Record<UrlMatch, number>` = `{ exact: 3, host: 2, domain: 1 }`
  - `isWebUrl(url: string): boolean` (`http:` or `https:` only)
  - `siteOrigin(url: string): string | null` (`https://login.example.com` for a web URL, else null)

- [ ] **Step 1: Write the failing tests** — a table test covering at least:

```ts
expect(matchUrl("https://login.example.co.uk/a", "https://example.co.uk", "domain")).toBe("domain");
expect(matchUrl("https://a.github.io", "https://b.github.io", "domain")).toBeNull(); // public suffix
expect(matchUrl("https://login.example.com/x", "https://login.example.com", "host")).toBe("host");
expect(matchUrl("https://www.example.com", "https://login.example.com", "host")).toBeNull();
expect(matchUrl("https://example.com:8443/", "https://example.com", "host")).toBeNull(); // port given on one side
expect(matchUrl("https://example.com/login?next=1#f", "https://example.com/login", "exact")).toBe("exact");
expect(matchUrl("http://example.com/login", "https://example.com/login", "exact")).toBeNull(); // scheme
expect(matchUrl("https://example.com", "https://example.com", "never")).toBeNull();
expect(matchUrl("https://example.com/x", "  EXAMPLE.com/login ", "domain")).toBe("domain"); // no scheme, case, spaces
expect(matchUrl("http://localhost:5173/", "http://localhost:3000", "domain")).toBeNull(); // localhost: by host+port
expect(matchUrl("http://192.168.1.10/", "192.168.1.10", "domain")).toBe("domain"); // IP: by host
expect(matchUrl("https://example.com", "not a url", "domain")).toBeNull();
expect(matchUrl("chrome://extensions", "chrome://extensions", "exact")).toBeNull();
expect(matchItem("https://login.example.com/x", [
  { url: "https://example.com", match: "domain" },
  { url: "https://login.example.com", match: "host" },
])).toBe("host");
expect(isWebUrl("about:addons")).toBe(false);
expect(siteOrigin("https://login.example.com/path?q")).toBe("https://login.example.com");
expect(siteOrigin("file:///C:/x.html")).toBeNull();
```

- [ ] **Step 2: Run, expect FAIL** — `pnpm --filter @vault/core test -- url-match` → fails, module not found.
- [ ] **Step 3: Add `tldts`** — `pnpm --filter @vault/core add tldts`.
- [ ] **Step 4: Implement `url-match.ts`.** Parse by hand (no `URL` global): lower-case and trim, add `https://` when there is no scheme, split scheme / host / port / path (drop query and fragment, drop userinfo, keep IPv6 brackets as `urlHost` in vault-client does). Only `http`/`https` count. `domain` compares `tldts.getDomain(host)` (with `allowPrivateDomains: true`, so `github.io` subdomains differ); when that is null (IP, `localhost`, single label) fall back to `host` comparison. `host` compares host and port (default ports 80/443 count as no port). `exact` compares scheme, host, port and path, with a trailing `/` ignored.
- [ ] **Step 5: Run, expect PASS** — `pnpm --filter @vault/core test` and `pnpm lint` (the core no-`URL` rule).
- [ ] **Step 6: Commit** — `feat(core): match item URLs against a tab by rule`.

### Task 2: Extension app scaffold (WXT, both browsers)

**Files:**
- Create: `apps/extension/package.json` (`@vault/extension`), `wxt.config.ts`, `tsconfig.json`, `vitest.config.ts`, `entrypoints/background.ts` (stub), `entrypoints/popup/index.html`, `entrypoints/popup/main.tsx`, `entrypoints/popup/App.tsx` (renders "Vault"), `public/icon/{16,32,48,128}.png` (placeholder), `src/styles.css` (colours, fonts and base styles copied from `apps/web/src/styles.css`), `README.md` (build, load unpacked in Chrome and Firefox, zip)
- Modify: `eslint.config.js` (ignore `**/.output/**`, `**/.wxt/**`), `.gitignore` (same), `.github/workflows/ci.yml` (add `pnpm --filter @vault/extension build` and `build:firefox` after tests)
- Test: `apps/extension/src/manifest.test.ts`

**Interfaces:**
- Produces: scripts `dev`, `dev:firefox`, `build`, `build:firefox`, `zip`, `zip:firefox`, `test`, `typecheck` (`wxt prepare && tsc --noEmit`); `__APP_VERSION__` defined as in the web app; the manifest per Global Constraints.

- [ ] **Step 1: Create the app** — add deps with `pnpm --filter @vault/extension add react react-dom idb hash-wasm @vault/core@workspace:* @vault/api-client@workspace:^ @vault/vault-client@workspace:*` and dev deps `wxt @wxt-dev/module-react @types/react @types/react-dom vitest jsdom fake-indexeddb @testing-library/react @testing-library/user-event`. In `wxt.config.ts` set `manifestVersion: 3` for every browser, and a `manifest` function that adds `offscreen` only when `browser !== "firefox"` and `browser_specific_settings` only for Firefox.
- [ ] **Step 2: Write the failing manifest test** — build the manifest the way WXT does for each target (or read `.output/chrome-mv3/manifest.json` and `.output/firefox-mv3/manifest.json` after a build in a `beforeAll`), and assert: `manifest_version === 3`; permissions exactly as Global Constraints (with `offscreen` only for Chrome); `host_permissions` equal `["https://vault.gekophetweb.nl/*"]`; no `content_scripts`; CSP contains `'wasm-unsafe-eval'`; Firefox `strict_min_version === "115.0"`; Chrome `minimum_chrome_version === "116"`.
- [ ] **Step 3: Run, expect FAIL**, then fill in `wxt.config.ts` until it passes — `pnpm --filter @vault/extension test`.
- [ ] **Step 4: Verify both builds** — `pnpm --filter @vault/extension build` and `build:firefox` produce `.output/chrome-mv3` and `.output/firefox-mv3`; `pnpm typecheck` and `pnpm lint` pass at the root.
- [ ] **Step 5: Commit** — `feat(extension): WXT app for Chrome and Firefox`.

### Task 3: Storage — encrypted cache and extension stores

**Files:**
- Create: `apps/extension/src/storage/idb.ts` (copy of `apps/web/src/idb-storage.ts` with its tests' behaviour, database name `vault-extension`; drop the multi-tab `blocked`/`reload` notices: only the background opens it), `apps/extension/src/storage/stores.ts`
- Copy: `apps/web/src/idb-storage.test.ts` → `apps/extension/src/storage/idb.test.ts` (adjusted)
- Test: `apps/extension/src/storage/stores.test.ts`

**Interfaces:**
- Produces:
  - `class IdbStorage implements VaultStorage, AccountCache` with `wipeUser(userId: string): Promise<void>` (as the web one), `type AccountRecord` (same shape as web).
  - `stores.ts`, all over `browser.storage` (WXT `storage` helper or raw API):
    - `local`: `getServer(): Promise<string>` (default `https://vault.gekophetweb.nl`), `setServer(origin)`, `getLastUser(): Promise<{userId; email} | null>`, `setLastUser`, `getRefreshToken(userId)`, `setRefreshToken(userId, token)`, `clearRefreshTokens()`, `getAutoLockMinutes(): Promise<number>` (validated against the choices, default 15), `setAutoLockMinutes`, `getVaultChoice(): Promise<VaultChoice>` (default `"all"`), `setVaultChoice`, `getGeneratorOptions()`, `setGeneratorOptions`.
    - `session`: `getUnlocked(): Promise<{ userId: string; accountKey: Uint8Array; accessToken: string | null } | null>`, `setUnlocked(v)`, `setAccessToken(token | null)`, `clearUnlocked()`, `getLockDeadline(): Promise<number | null>`, `setLockDeadline(ms | null)`. The key is stored base64url (`toB64url`) and decoded on read.
  - `type VaultChoice = "all" | "personal" | string /* team id */`.

- [ ] **Step 1: Write failing tests** with `fakeBrowser` (reset in `beforeEach`): server default and override; refresh token per user and `clearRefreshTokens()` removes all; `getAutoLockMinutes()` returns 15 for a stored `7`; `setUnlocked` → `getUnlocked` returns an equal `Uint8Array`; `clearUnlocked` → null; the unlocked record is in `storage.session`, not `storage.local` (assert `browser.storage.local.get()` has no `accountKey` anywhere).
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement both files**; copy the IDB tests over with `fake-indexeddb/auto`.
- [ ] **Step 4: Run, expect PASS** — `pnpm --filter @vault/extension test`.
- [ ] **Step 5: Commit** — `feat(extension): cache and settings storage`.

### Task 4: Background session — sign in, unlock, lock, sign out, restart

**Files:**
- Create: `apps/extension/src/session.ts`, `apps/extension/src/test/fake-server.ts` (copy of `apps/web/src/test/fake-server.ts`, with `installFastArgon2`)
- Test: `apps/extension/src/session.test.ts`

**Interfaces:**
- Consumes: Task 3 stores and `IdbStorage`; `createApiClient`, `ApiError` from `@vault/api-client`; `VaultAccount`, `USER_KEYS_CHANGED` from `@vault/vault-client`; `deriveLoginKeys`, `openAccountKey`, `assertKdfParams`, `KDF_MIN`, `DecryptError` from `@vault/core`.
- Produces `class ExtensionSession`:
  - `constructor(deps: { storage: IdbStorage; fetch?: typeof fetch; now?: () => number; deviceName?: string })`
  - `ready: Promise<void>` — restore: reads last user, refresh token, account record, and `session.getUnlocked()`; when the key is there, reopens the account from the cache (`VaultAccount.open` with the cached `keys`) without a network call, then syncs in the background.
  - `state(): SessionState` where `SessionState = { phase: "loading" | "anon" | "locked" | "unlocked"; userId: string | null; email: string | null; server: string; totpRequired: boolean; notice: string | null }`
  - `subscribe(fn: () => void): () => void`
  - `signIn(email: string, password: string): Promise<void>` — prelogin, `assertKdfParams`, one Argon2 run, login. On `totp_required` keeps the derived attempt in memory, sets `totpRequired`, and resolves.
  - `submitTotp(code: string): Promise<void>` — resends the kept attempt with `totpCode`.
  - `unlock(password: string): Promise<void>` — offline unlock from the account record; wrong password throws `WrongPasswordError` (`code: "wrong_password"`).
  - `lock(): Promise<void>`, `signOut(): Promise<void>` (best-effort `api.logout`, `clearRefreshTokens`, `wipeUser`, `clearUnlocked`)
  - `setServer(origin: string): Promise<void>` (only while `anon`)
  - `account(): VaultAccount | null` (non-null only while unlocked)
  - `syncNow(): void`
  - `deviceName(userAgent: string): string` (exported helper) — `"Firefox extension"` when the UA has `Firefox/`, `"Edge extension"` for `Edg/`, else `"Chrome extension"`; used when `deps.deviceName` is absent.
- Behaviour pinned by the spec: after opening, `session.setUnlocked({ userId, accountKey, accessToken })`; every new token pair writes the refresh token to `storage.local` before anything else and the access token to `storage.session`; `onLoggedOut` → wipe keys, phase `anon`, `notice = "Your session ended. Sign in again."`; a failure after login calls `api.logout` and leaves `anon` (as the web `abortLogin`); the copy of the account key passed to `VaultAccount` is wiped after open, the one in `storage.session` stays until lock.

- [ ] **Step 1: Write failing tests** (fakeBrowser, fake-indexeddb, `fakeServer()` fetch):
  - `signs in and opens the account` → phase `unlocked`, login body has `deviceType: "extension"`, `storage.session` holds the key.
  - `asks for the 2FA code` (server with `totp`) → after `signIn` phase still `anon` with `totpRequired: true`; Argon2 ran once; `submitTotp(code)` → `unlocked`, Argon2 still ran once.
  - `refuses weak KDF params` → `signIn` rejects with `KdfParamsError`, no login request sent.
  - `reopens after the background restarts` — sign in, then build a **new** `ExtensionSession` over the same stores: after `ready`, phase `unlocked` and `account().personal.items()` has the item, and **no** `/api/auth/login` request was made.
  - `unlock after lock` — lock → `locked`, session key gone; `unlock(wrong)` rejects `wrong_password`; `unlock(right)` → `unlocked` offline (server set `offline: true`).
  - `sign out wipes this browser` — refresh token, cache rows and session key are gone; phase `anon`.
  - `server ends the session` — refresh refused → phase `anon` with the notice.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement `session.ts`**, using `apps/web/src/session.ts` as the template for login/abort/open/cacheKeys, minus Web Locks, `window` events and `localStorage`.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** — `feat(extension): background session with restart-safe unlock`.

### Task 5: Auto-lock, sync and clipboard alarms

**Files:**
- Create: `apps/extension/src/alarms.ts`, `apps/extension/src/clipboard.ts`, `entrypoints/offscreen/index.html` + `main.ts` (Chrome only: on message `clear-clipboard` writes `""`; built only for Chrome via WXT `include: ["chrome", "edge"]`)
- Modify: `apps/extension/src/session.ts` (call `touch()` from handlers; lock on expired deadline in `ready`)
- Test: `apps/extension/src/alarms.test.ts`

**Interfaces:**
- Produces:
  - `session.touch(): Promise<void>` — sets the lock deadline to now + auto-lock minutes (none when 0) in `storage.session` and (re)creates alarm `"auto-lock"` with `when: deadline`.
  - `session.setAutoLockMinutes(m: number): Promise<void>`
  - `handleAlarm(session, alarm: { name: string }): Promise<void>` — `"auto-lock"`: lock if `now >= deadline`; `"sync"`: `syncNow()`; `"clipboard"`: `clearClipboard()`.
  - On unlock: alarm `"sync"` with `periodInMinutes: 1`; cleared on lock/sign-out. After a write: `syncNow()` debounced 1 000 ms.
  - `scheduleClipboardClear(): Promise<void>` (alarm `"clipboard"` at now + 30 000 ms) and `clearClipboard(): Promise<void>` (Firefox: `navigator.clipboard.writeText("")` in the background page; Chrome: create the offscreen document with reason `CLIPBOARD` if missing and message it).
- [ ] **Step 1: Write failing tests** with an injected clock: `locks when the deadline passed while stopped` (set deadline in the past, new session → after `ready` phase `locked`, key gone); `auto-lock alarm locks at the deadline`; `never (0) sets no alarm`; `touch moves the deadline`; `sync alarm exists only while unlocked`; `clipboard alarm calls clearClipboard`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** In `entrypoints/background.ts`, register `browser.alarms.onAlarm.addListener` at top level (synchronously, so a woken background sees it).
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** — `feat(extension): auto-lock, sync and clipboard alarms`.

### Task 6: Message protocol and background handlers

**Files:**
- Create: `apps/extension/src/messages.ts` (types + `send()` helper for the popup), `apps/extension/src/handlers.ts`, `apps/extension/src/views.ts` (pure list building)
- Modify: `entrypoints/background.ts` (wire `runtime.onMessage` to `handle()`, broadcast `{ type: "changed" }` on session/account changes)
- Test: `apps/extension/src/views.test.ts`, `apps/extension/src/handlers.test.ts`

**Interfaces:**
- Consumes: Task 1 `matchItem`, `MATCH_RANK`, `isWebUrl`; Task 4/5 session; `filterItems` from vault-client.
- Produces (`messages.ts`):
  - `type Request =`
    `{ type: "state" }` |
    `{ type: "signIn"; email: string; password: string }` | `{ type: "submitTotp"; code: string }` |
    `{ type: "unlock"; password: string }` | `{ type: "lock" }` | `{ type: "signOut" }` |
    `{ type: "setServer"; origin: string }` | `{ type: "setAutoLock"; minutes: number }` |
    `{ type: "setVaultChoice"; choice: VaultChoice }` | `{ type: "acknowledgeTeam"; teamId: string }` |
    `{ type: "items"; query: string; tabUrl: string | null }` |
    `{ type: "folders"; vault: string }` |
    `{ type: "saveItem"; id: string | null; vault: string; folderId: string | null; payload: ItemPayload }` |
    `{ type: "deleteItem"; id: string; vault: string }` |
    `{ type: "fill"; id: string; vault: string; tabId: number; confirmed: boolean }` |
    `{ type: "copied" }`
  - `type Response<T> = { ok: true; value: T } | { ok: false; code: string; message: string }`
  - `type PopupState = SessionState & { autoLockMinutes: number; vaultChoice: VaultChoice; vaults: VaultOption[]; teamsToConfirm: { id: string; name: string | null }[]; status: { pending: number; lastError: string | null } }`
  - `type VaultOption = { id: string /* "personal" or team id */; name: string /* "My vault" or team name */ }`
  - `type ItemRow = { id: string; vault: string; vaultName: string; folderId: string | null; payload: ItemPayload; match: UrlMatch | null }`
  - `type ItemsView = { suggested: ItemRow[]; items: ItemRow[] }`
  - `type FillResult = { filled: true } | { filled: false; reason: "needs_confirm"; itemSite: string; tabSite: string } | { filled: false; reason: "no_form" | "not_web" }`
  - `send<T>(req: Request): Promise<T>` (throws `PopupError { code, message }` on `ok: false`)
- `views.ts`: `buildItemsView(rows: ItemRow[] /* live items of the chosen vaults */, query: string, tabUrl: string | null): ItemsView` — suggestions: rows with a match, sorted by `MATCH_RANK` desc, then favourite, then name (`localeCompare`, sensitivity base); none when `tabUrl` is null or not a web URL; `items`: all rows, favourites first, then name; `query` filters both (`filterItems` semantics).
- `handlers.ts`: `handle(session, req, sender): Promise<Response<unknown>>` — rejects (`code: "forbidden"`) when `sender.id !== browser.runtime.id` or `sender.tab` is set; calls `session.touch()` on every request except `state`; the vault list = personal + `account.teams()` that are not `unverified`; `teamsToConfirm` = unverified teams (with name) + `rejoinedTeams()` (name null); `items` uses the stored vault choice; `saveItem`/`deleteItem` route to `account.personal` or `account.team(id).vault`, then debounce sync.

- [ ] **Step 1: Write failing `views.test.ts`:** suggestion order exact > host > domain; a favourite domain match comes before a non-favourite domain match; `tabUrl: "chrome://newtab/"` → `suggested: []`; a `never` URL item is not suggested; query `"git"` filters suggested and items; deleted items absent.
- [ ] **Step 2: Write failing `handlers.test.ts`:** a request with `sender.tab` set → `forbidden`; `state` while anon → `phase: "anon"`; after sign-in an unverified team appears in `teamsToConfirm`, not in `vaults`, and its items are not in `items`; `acknowledgeTeam` moves it to `vaults`; `saveItem` into a team id saves into that team's vault; `setVaultChoice("personal")` → `items` only personal rows; with `"all"` each row carries its `vaultName`.
- [ ] **Step 3: Run, expect FAIL**; implement; run, expect PASS.
- [ ] **Step 4: Commit** — `feat(extension): popup–background messages, suggestions and vault switcher`.

### Task 7: Fill the current page

**Files:**
- Create: `apps/extension/src/fill.ts` (the injected function, self-contained: no imports, no closures), `apps/extension/src/fill-handler.ts`
- Modify: `apps/extension/src/handlers.ts` (`fill` request)
- Test: `apps/extension/src/fill.test.ts` (jsdom), `apps/extension/src/fill-handler.test.ts`

**Interfaces:**
- Produces:
  - `fillLogin(username: string | null, password: string | null): "filled" | "no_form"` — runs in the page. Finds the first visible `input[type=password]` (not disabled/readonly) in the top document; the username field is the nearest preceding visible text-like input (`text`, `email`, `tel`, no type) in the same form, else in the document. Sets each value via the native `HTMLInputElement.prototype` value setter, then dispatches `input` and `change` (bubbling). Fills only the fields it has values for.
  - `fillTab(session, req): Promise<FillResult>` — gets the tab (`browser.tabs.get(tabId)`); `not_web` when `!isWebUrl(tab.url)`; when `!req.confirmed` and (no `matchItem` match, or the tab is `http:` and the host isn't `localhost` or an IP) → `needs_confirm` with `itemSite` (first item URL host) and `tabSite` (tab host); otherwise `browser.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: fillLogin, args: [username, password] })` and map the result.
- [ ] **Step 1: Write failing `fill.test.ts`:** a form with email + password is filled and a React-style `input` listener sees the new values; a page with no password field → `"no_form"` and no input changed; a hidden password field plus a visible one → the visible one is filled; `fillLogin(null, "pw")` leaves the username untouched.
- [ ] **Step 2: Write failing `fill-handler.test.ts`** (mock `tabs.get` and `scripting.executeScript`): matching https tab → `executeScript` called with `frameIds: [0]`; non-matching tab → `needs_confirm`, no script run; same with `confirmed: true` → runs; `http://example.com` matching tab → `needs_confirm`; `http://localhost:3000` matching → runs; `about:blank` → `not_web`.
- [ ] **Step 3: Run, expect FAIL**; implement; run, expect PASS.
- [ ] **Step 4: Commit** — `feat(extension): fill the current page from the popup`.

### Task 8: Popup — sign in, 2FA, unlock, settings

**Files:**
- Create: `entrypoints/popup/screens/SignIn.tsx`, `Unlock.tsx`, `Settings.tsx`, `entrypoints/popup/usePopupState.ts`
- Modify: `entrypoints/popup/App.tsx` (route by `phase`)
- Test: `entrypoints/popup/screens/SignIn.test.tsx`, `Unlock.test.tsx`

**Interfaces:**
- Consumes: `send`, `PopupState` (Task 6).
- Produces: `usePopupState(): PopupState | null` — `send({type:"state"})` on mount and on every `{ type: "changed" }` runtime message.
- Screens (copy texts from the web app's login/unlock screens where they exist):
  - **SignIn:** email, master password, "Sign in"; after `totpRequired` a "2FA code" field and "Verify". "Advanced" fold with the server address: on save, `permissions.request({ origins: [origin + "/*"] })` (in the click handler), then `setServer`. Before signing in, `permissions.contains` for the server; when missing (Firefox withheld it) a "Allow access to <host>" button that requests it. Links "Create an account" and "Forgot password" open `<server>/register` and `<server>/recover` in a new tab (these are the web app's routes). An `email_unverified` error shows "Confirm your email address first" with a link to `<server>/login`. Shows `notice`.
  - **Unlock:** email shown, master password, "Unlock", "Sign out". Same permission check.
  - **Settings** (from a menu on the main screen): auto-lock select (1, 5, 15, 60 minutes, Never), "Lock now", "Sign out", "Open web vault", version.
- [ ] **Step 1: Write failing tests** (mock `send`): SignIn submits `signIn` with email and password; after a state with `totpRequired: true` the 2FA field shows and submits `submitTotp`; an error `wrong_password` shows the web app's wrong-password message; `email_unverified` shows the confirm-email message; Unlock submits `unlock`; the permission button appears when `permissions.contains` resolves false.
- [ ] **Step 2: Run, expect FAIL**; implement; run, expect PASS.
- [ ] **Step 3: Commit** — `feat(extension): popup sign-in, 2FA, unlock and settings`.

### Task 9: Popup — vault switcher, suggestions, list, item details

**Files:**
- Create: `entrypoints/popup/screens/Main.tsx`, `ItemDetail.tsx`, `entrypoints/popup/components/VaultSwitcher.tsx`, `ItemRow.tsx`, `TotpCode.tsx` (adapted from `apps/web/src/components/TotpCode.tsx`), `CopyButton.tsx`
- Test: `entrypoints/popup/screens/Main.test.tsx`, `ItemDetail.test.tsx`

**Interfaces:**
- Consumes: `ItemsView`, `ItemRow`, `FillResult`, `VaultOption`; `generateTotp`, `secondsRemaining` from core.
- Behaviour:
  - Current tab: `browser.tabs.query({ active: true, currentWindow: true })` → `tabUrl` (null when not a web URL) and `tabId`.
  - **Main:** the switcher ("All vaults", each `vaults` entry, then "Teams to confirm" entries with "I know this team" → `acknowledgeTeam`); search box (autofocus); "Suggested for this site" section only when `suggested` is non-empty; the full list; vault name on each row when the choice is `"all"`; "+" (add) and a settings menu; a status line when `status.pending > 0` or `lastError`.
  - Rows: name, username; buttons "Fill" (suggested rows and detail only; hidden when `tabUrl` is null), copy password, copy TOTP when the item has one.
  - **ItemDetail:** fields per spec §8.4; copy buttons send `{ type: "copied" }` after `navigator.clipboard.writeText`; "Open" opens the first URL in a new tab; "Fill": on `needs_confirm` shows "This item is for {itemSite}. Fill it into {tabSite}?" with Fill / Cancel (re-sends with `confirmed: true`); on `no_form` shows "No login form found on this page"; on `filled` closes the popup (`window.close()`); "Edit"; "Delete" with a confirm → `deleteItem`.
- [ ] **Step 1: Write failing tests** (mock `send`, `tabs.query`, clipboard): suggested section renders above the list in the order given; hidden when empty; switching vault sends `setVaultChoice`; an unverified team shows "I know this team" and clicking sends `acknowledgeTeam`; on a `chrome://` tab no Fill button exists; Fill → `needs_confirm` shows the question with both sites, confirming re-sends `confirmed: true`; `no_form` shows its message; copy password writes the password and sends `copied`; TOTP code shows with seconds remaining (fixed clock).
- [ ] **Step 2: Run, expect FAIL**; implement; run, expect PASS.
- [ ] **Step 3: Commit** — `feat(extension): popup list, suggestions, vault switcher and item details`.

### Task 10: Popup — add and edit, generator

**Files:**
- Create: `entrypoints/popup/screens/ItemForm.tsx`, `entrypoints/popup/components/Generator.tsx` (adapted from `apps/web/src/components/Generator.tsx`)
- Test: `entrypoints/popup/screens/ItemForm.test.tsx`, `entrypoints/popup/components/Generator.test.tsx`

**Interfaces:**
- Consumes: `siteOrigin` (Task 1); `newItemPayload`, `parseTotpInput`, `generatePassword`, `generatePassphrase`, `DEFAULT_PASSWORD_OPTIONS` from core; `folders`, `saveItem` requests.
- Behaviour:
  - **Add:** URL row prefilled with `siteOrigin(tabUrl)` and rule `domain` (none when null); name prefilled with the host minus a leading `www.`; vault select defaults to the switcher's choice, or `"personal"` when the choice is `"all"`, listing all `vaults`; folder select from `folders` of the chosen vault (reloaded when the vault changes, reset to "No folder"); TOTP field accepts a secret or `otpauth://` URI (`parseTotpInput`, error shown inline); favourite toggle; notes.
  - **Edit:** loads the row's payload; the vault select is shown read-only; custom `fields` and `passwordHistory` pass through unchanged; a changed password is saved with `withPasswordChange` from core (as the web app does).
  - **Generator:** both modes with the core options; "Use this password" fills the form's password; "Copy" copies and sends `copied`; options saved through a new `setGeneratorOptions` request or directly in `storage.local` from the popup (non-secret).
- [ ] **Step 1: Write failing tests:** add on `https://www.example.com/login?x` → URL `https://www.example.com`, rule `domain`, name `example.com`; add on a `chrome://` tab → no URL row, empty name; vault defaults to `personal` with choice `all` and to the team with choice `<teamId>`; saving sends `saveItem` with `id: null`, chosen vault and folder; editing keeps `fields` and `passwordHistory`, and a changed password adds a history entry; an invalid TOTP input shows the error and blocks saving; "Use this password" puts the generated value into the password field.
- [ ] **Step 2: Run, expect FAIL**; implement; run, expect PASS.
- [ ] **Step 3: Commit** — `feat(extension): add and edit items, password generator`.

### Task 11: Builds, zips and a manual check in both browsers

**Files:**
- Modify: `apps/extension/README.md` (how to load unpacked, how to point at a local server, how to make store zips, what step 2 adds), root `README.md` (one line on the extension)

- [ ] **Step 1: Full checks** — at the root: `pnpm lint`, `pnpm typecheck`, `pnpm test`; all pass.
- [ ] **Step 2: Builds and zips** — `pnpm --filter @vault/extension zip` and `zip:firefox` produce `.output/*-chrome.zip` and `.output/*-firefox.zip` (+ sources zip for Firefox).
- [ ] **Step 3: Manual check** against the dev stack (`compose.yaml`, server on localhost): load unpacked in Chrome (`chrome://extensions`) and Firefox (`about:debugging`), set the server under Advanced, sign in with a dev account that has 2FA, see a suggestion on a page whose URL matches an item, fill it, copy a TOTP code, add an item (site prefilled), switch vaults, wait out a 1-minute auto-lock, and in Chrome stop the service worker from `chrome://extensions` and reopen the popup (still unlocked). Record what was checked in the commit message body.
- [ ] **Step 4: Commit** — `docs(extension): build, load and release notes for step 1`.
