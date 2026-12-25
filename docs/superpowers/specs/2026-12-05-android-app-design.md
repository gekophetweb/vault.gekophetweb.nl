# Android app (Expo) — design

Date: 2026-12-05. Builds on the main design ([2026-11-26-password-vault-design.md](2026-11-26-password-vault-design.md)
§7.3, §8.6, Phase 4), the teams design ([2026-11-27-teams-design.md](2026-11-27-teams-design.md) §9) and the
browser extension design ([2026-12-05-browser-extension-design.md](2026-12-05-browser-extension-design.md)),
whose session layer is the closest model for this app.

Status: Draft, awaiting approval.

## 1. Intent

Phase 4 of the vault: a phone app, so passwords and free TOTP codes are at hand on the phone without a
browser. The user's choice: **Android first, built with Expo (React Native), iOS later from the same code.**

The app must make the common moments quick: open the app, unlock with a fingerprint, find an item, copy the
password or the 2FA code. Setting up 2FA on a site from the phone must be easy too: scan the QR code with the
camera.

## 2. Delivery in two steps

The user agreed to two steps, as for the extension.

- **Step 1 (this design, in detail):** the vault app. Sign in, unlock with master password and biometrics,
  auto-lock, the vault switcher, list, search and folders, item details with copy and TOTP countdown, add and
  edit items, QR scanning for TOTP, the generator, offline use, settings.
- **Step 2 (outline in §13, designed in detail later):** the Android Autofill Service, so logins fill in
  other apps and in browsers.

Step 1 is usable every day on its own. Each step gets its own implementation plan.

## 3. Goals, non-goals, anti-goals

**Goals (step 1)**
- Sign in to an existing account (email, master password, login 2FA code when the account has it).
- Unlock with the master password; after that, optionally with biometrics.
- Auto-lock after a timeout the user sets, and when the app process ends.
- Vault switcher ("All vaults", "My vault", each team), list, search, folder filter, favourites.
- Item details: copy username, password, TOTP code (with countdown) and custom field values; open the site
  in the browser.
- Add and edit login items in any vault the user can write to; TOTP by pasting a secret or `otpauth://` URI,
  by scanning a QR code with the camera, or by reading a QR code from a picture (a screenshot).
- Password generator (characters and passphrase), with "use this password" on the item form.
- Works offline from the encrypted cache once signed in on this phone.
- A release build (AAB) ready for Google Play internal testing, and an APK that can be installed by hand.

**Non-goals (step 1)**
- iOS. Nothing in the JS layer may be Android-only without a platform interface (§6), so iOS is a later
  build, not a rewrite. iOS AutoFill is designed with iOS.
- OS autofill (step 2).
- Creating an account, email verification, account recovery, password change, login 2FA setup, import,
  export, account deletion, feedback: these stay in the web app. The app links to the web app for them,
  as the extension does.
- Team management, folder management (create, rename, delete, move folders), trash view and restore.
  Deleting an item moves it to the trash, as on the web.
- Passkeys, attachments, push notifications, background sync while the app is closed.
- Tablet- or landscape-specific layouts (they must work, not be designed for), Wear OS.
- Store publishing itself: the user uploads builds with their own Google Play developer account.

**Anti-goals** (failure even if it works)
- Any key, master password or decrypted item written to disk in plaintext, to logs, or to a crash report.
- A second crypto implementation: the app uses `@vault/core` and `@vault/vault-client` as they are. Native
  code only provides primitives (AES-GCM, HKDF, HMAC, SHA-256, random bytes, Argon2id) that `@vault/core`
  calls, and those must pass the shared test vectors.
- Biometrics that weaken the master password: a biometric unlock must not be possible without a fresh,
  strong, hardware-held key (§7.3), and must stop working when biometrics on the phone change.
- Secrets visible in screenshots, screen recordings or the recent-apps preview.
- Changes to the server or the web app that the app forces. Step 1 needs none (§5).

## 4. Approaches

| | Approach | Trade-off |
|---|---|---|
| **1 (chosen)** | **Expo development build.** Native modules (crypto, Argon2, Keystore behind biometrics, camera) come in through Expo modules and config plugins. All vault logic runs in JS on `@vault/core` and `@vault/vault-client`, with a session layer modelled on the extension's. In step 2 the Autofill Service is a small Kotlin module that never decrypts: it hands the fill request to the app, which unlocks and decrypts in JS. | One crypto implementation, as the main design requires. Needs a development build on the phone or emulator; Expo Go can't run it. iOS later reuses the same code. |
| 2 | Expo Go only, pure-JS crypto. | Fastest to start, but Argon2id at 64 MiB in pure JS takes many seconds per unlock, and autofill is impossible. Ruled out. |
| 3 | Bare React Native without Expo. | Full native control, but no config plugins or Expo build tooling, and more work for iOS later. No gain over 1. |

The user picked approach 1. The UI follows the web app's colours and fonts *(my call)*.

## 5. What exists and what it means

- **Auth is bearer tokens** (access JWT plus refresh token; `packages/api-client` refreshes and rotates).
  Native `fetch` has no CORS, so the server needs no change.
- **`DeviceType` already has `"android"`** (and `"ios"`) in `packages/api-client/src/schemas.ts`; feedback's
  `context.client` has `"mobile"`.
- **`@vault/core` crypto** calls `globalThis.crypto.subtle` (AES-GCM, HKDF `deriveBits`, HMAC `sign`,
  SHA-256 `digest`) and `globalThis.crypto.getRandomValues`. Hermes has neither, so the app installs
  `react-native-quick-crypto`'s WebCrypto (`install()`) before anything imports `@vault/core`.
- **Argon2:** `@vault/core` uses `hash-wasm` by default, which needs WebAssembly (Hermes has none). `kdf.ts`
  already offers `setArgon2id(fn)` for exactly this: the app sets a native Argon2id at startup.
- `@noble/curves` (X25519 for teams), `tldts`, `zod`, `uuid` (v7, needs `getRandomValues`) are pure JS.
- **`VaultStorage`** (`packages/vault-client/src/storage.ts`) is a small async interface over ciphertext-only
  caches; the app writes its own implementation (§7.5).
- **`apps/extension/src/session.ts`** (about 700 lines) is the model for the app's session: sign in, unlock,
  lock, sign out, restore, sync loop, auto-lock deadline. It depends on browser storage and alarms, so the app
  writes its own; small pure helpers may be copied. Pulling one shared session package out of web, extension
  and app is a possible later cleanup, not part of this work.
- **URL matching by rule** is in `packages/core/src/url-match.ts` (done for the extension); step 1 only uses
  it for "open site", step 2 for autofill.
- **Settings the app copies:** auto-lock choices `1, 5, 15, 60, never` and the 30-second clipboard clear
  (`apps/web/src/session.ts`).
- The workspace uses `node-linker=hoisted`, which Metro handles without extra symlink setup.

## 6. Architecture

```
apps/mobile/                 Expo (latest SDK), React Native, TypeScript, Expo Router
  app.config.ts              config plugins, Android package id, permissions
  app/                       screens (Expo Router)
  src/
    platform/                small interfaces with Android implementations (iOS later):
      crypto-setup.ts        installs quick-crypto WebCrypto + setArgon2id, before any @vault/core import
      secure-store.ts        refresh token, biometric-wrapped account key (§7)
      storage.ts             VaultStorage over the app's private files
      clipboard.ts           copy, mark sensitive, clear after 30 s
      screen-security.ts     FLAG_SECURE
    session.ts               sign in, unlock, biometric unlock, lock, sign out, restore, sync loop, auto-lock
    state/                   React state over the session (no keys outside the session object)
  modules/                   local Expo modules, only if no maintained library fits (step 2: autofill)
packages/core, vault-client, api-client   used as they are
```

- **One process, one session.** The session object owns the one `ApiClient` and the one `VaultAccount`, and
  is the only writer of the cache, so the `VaultStorage` single-writer contract holds without locks.
- **Continuous Native Generation:** the `android/` folder is generated by `expo prebuild` from
  `app.config.ts` and config plugins, and is not committed *(my call)*.
- **Server address:** `https://vault.gekophetweb.nl` by default; an "Advanced" fold on the sign-in screen
  takes another address. Remote addresses must be `https`; `http` is allowed only for `localhost`,
  `10.0.2.2` (the emulator's host) and private-network IPs, in debug builds only *(my call)*. Release builds
  allow cleartext to no host.
- **Minimum Android:** whatever the current Expo SDK requires, and no lower *(my call)*.
- **Versions (the user's decision): an exception to "latest everywhere" for `apps/mobile` only.** It uses
  the versions its Expo SDK fixes (`expo install`, `expo install --check`), and moves to each new Expo SDK
  as soon as it is released. The rest of the repo stays on latest. `apps/mobile` gets its own React and
  React Native install so they never clash with the web app's and the extension's React under
  `node-linker=hoisted` (builder's pick how: a separate install for the app, or pnpm settings that keep its
  React apart; root `pnpm typecheck`, `lint` and `test` must still cover the app, with its own Jest/TS
  config where the repo's tooling versions don't fit Expo).

## 7. Keys, tokens and storage

### 7.1 While unlocked
- The account key and the decrypted vault live only in JS memory inside the session. Locking drops them and
  locks the `VaultAccount`. When Android kills the process, the vault is locked by definition.
- The access token is kept in memory only.

### 7.2 Between launches
- **Refresh token:** `expo-secure-store` (encrypted with a Keystore key, no user authentication), so a
  restart needs an unlock but not a full sign-in. Same risk note as web and extension: a bearer credential
  that can't decrypt anything. A rotated token is written the moment the response arrives.
- **Account record** (email, user id, KDF params, salt, wrapped account key, keypair upload state, server
  address) and the encrypted space caches: files in the app's private storage (§7.5). Ciphertext and
  metadata only. Offline unlock works from these, as on the web.

### 7.3 Biometric unlock
- **Opt-in** in settings, and offered once after the first master-password unlock *(my call)*.
- Turning it on stores the account key in `expo-secure-store` with `requireAuthentication: true`: Android
  wraps it with a Keystore key that only a strong (class 3) biometric unlocks and that is invalidated when
  biometrics are added or removed. The builder must confirm the library sets these key properties; if it
  doesn't, a small local module does it with `setUserAuthenticationRequired` and
  `setInvalidatedByBiometricEnrollment` *(left to the builder which)*.
- Unlock: the biometric prompt opens the stored key, the session opens the account from the cache and syncs.
- **Falls back to the master password** when: the key was invalidated (biometrics changed), there were too
  many failed attempts, the user taps "Use master password", or after sign-out. After a fallback caused by
  invalidation, biometrics stay off until the user turns them on again.
- **Master password required every 14 days** even with biometrics on, so it isn't forgotten *(my call)*.
- Turning biometrics off, signing out, or the server ending the session deletes the stored key. A master
  password change elsewhere revokes this phone's session on the server, so the phone sees it as a refused
  refresh (§8.1, "Session ended by the server"), not as something on sync. Until the phone is online again,
  the old password and the biometric key still open the cache offline; that is accepted, as on the web
  (the account key itself doesn't change).
- Device PIN or pattern alone is not accepted as a vault unlock *(my call: too weak against someone who
  watched the user type it)*.

### 7.4 Argon2 and crypto start-up
- `crypto-setup.ts` runs first in the app's entry file: install quick-crypto's WebCrypto on `globalThis`,
  then `setArgon2id` with a native Argon2id (a maintained React Native Argon2 library, or quick-crypto's own
  if it has one; builder's pick, must pass the RFC 9106 vectors and `@vault/core`'s KDF vectors).
- Argon2 at the default cost (64 MiB, t=3) must not freeze the UI: it runs off the JS thread in the native
  module, with a spinner. Target: under 2 seconds on a mid-range phone *(goal, not a gate)*.
- `assertKdfParams` before Argon2, as everywhere else.

### 7.5 Cache storage
- `VaultStorage` over JSON files in the app's private files directory (`expo-file-system`), one file per
  (user, space) plus one for `CachedTeams` and one for the account record *(my call: the data is
  ciphertext, small, and read whole; SQLite adds nothing here)*. Writes go to a temp file and are renamed, so
  a killed process never leaves a half-written cache.
- Android Auto Backup is **off** for the app (`allowBackup=false`) *(my call: the cache is useless without
  the master password, but the secure-store entries don't survive a restore anyway and a restored half-state
  only confuses; the server is the backup)*.

## 8. Features (step 1)

### 8.1 Sign in, unlock, lock, sign out
- **Sign in:** email and master password; on `totp_required` a 2FA code field. `deviceType: "android"`,
  device name the phone's model from `expo-device` (e.g. "Pixel 8"), falling back to "Android phone"
  *(my call)*. Errors as in the web app.
- **Regions** (added 2026-12-06, after [2026-12-05-vault-regions-design.md](2026-12-05-vault-regions-design.md)
  landed): the sign-in screen has a region dropdown filled from `GET /api/regions` of the current server,
  exactly as the extension's ("Browser extension" there): the list is cached with the server it came from,
  hidden when there is no list or the current server isn't in its own list, and picking a region runs
  `setServer` with its origin (dropping a login waiting for its 2FA code). The unlock screen and settings
  show the region name. "Advanced → Server address" stays *(Claude's ruling during implementation: the
  regions spec left the app for later; doing it now keeps the three apps alike)*.
- **Links to the web app** ("Create an account", "Forgot password", "Change master password", "Import",
  "Export", "Feedback") open the web app on the configured server in the browser.
- **Unlock screen:** biometrics first when on (the prompt opens by itself when the app comes to the front),
  master password below.
- **Lock:** a button in the header and in settings. **Sign out:** revokes the session on the server (best
  effort), removes the refresh token and the biometric key, and wipes this user's cache. With unsynced
  changes it asks first, as the extension does.
- **Auto-lock** choices: `immediately, 1, 5, 15, 60 minutes, never`; default **5 minutes** *(my call: a
  phone is lost more easily than a desktop; "immediately" is added because phones switch apps all the time)*.
  The clock (time since boot, which setting the phone's clock doesn't change) starts when the app goes to the background and is checked when it returns; it also locks while in
  the foreground after the same time without a touch. "Never" still locks when the process ends.
- **Session ended by the server** (refresh refused): back to sign-in with a notice, as on the web
  (`signedOutByServer` in `apps/web/src/session.ts`). The vault locks, the refused refresh token and the
  biometric key are deleted. The offline cache, with any queued changes, stays and is pushed after the next
  sign-in as the same user; the account record is replaced by the fresh one from that sign-in *(my call:
  same as the web app)*.
- **Leaving the app on purpose:** while the app itself has opened the system photo picker or a permission
  dialog and waits for its result, the background timer doesn't run, so "immediately" doesn't lock the user
  out halfway through adding a QR code. Anything else that leaves the app ("Open" in the browser, web app
  links, switching apps) counts as background as usual *(my call)*. A result that arrives a moment before
  the app is back in front (Android's order) is still covered, and a dialog covers at most 10 minutes:
  background time beyond that counts *(Claude's ruling during implementation, from the final review)*.
- **Unsaved forms on lock:** a lock drops an open add/edit form; nothing is kept as a draft (a draft in
  memory would outlive the lock, one on disk would be plaintext). When an auto-lock is due while a form has
  changes, the lock still happens *(my call: security over convenience; the short exemption above covers
  the common case)*.

### 8.2 Vault switcher and teams
*(Changed 2026-12-26: the switcher is the list's title and opens a sheet, and search is one row that makes room for its
results. See `2026-12-26-mobile-compact-list-design.md`.)*
- At the top of the list: "All vaults" (default), "My vault", each team. List, search and folders follow the
  choice; in "All vaults" each row shows its vault. Remembered on the phone.
- **Teams on a new device:** as in the extension (§8.2 there): unverified teams show under "Teams to confirm"
  with "I know this team" (`acknowledgeTeam`), and the same for "a team you were in before".

### 8.3 List, search, folders
- Live items of the chosen vault, favourites first, then by name; search with `filterItems` over the whole
  chosen vault. A folder filter (a folder picker above the list, nested folders shown indented), as the
  extension's folder view. Deleted items never show.
- Each row: name, username, vault label, and a quick-copy menu (username, password, TOTP code).
- Pull to refresh runs a sync.

### 8.4 Item details
- Name, vault, folder, username, password (hidden, with show), TOTP code with countdown ring, URLs, notes,
  custom fields (hidden ones masked).
- Copy buttons for username, password, TOTP code and custom field values (§8.8).
- "Open" opens a URL in the browser (only `http`/`https`), as in the extension: with its host below the buttons, and not for an
  address that hides it *(changed 2026-12-25)*.
- "Edit", "Delete" (to the trash, with a confirm).

### 8.5 Add and edit
- Fields: name, username, password (with generator), URLs with match rule, TOTP, notes, folder, vault,
  favourite. Custom fields and password history are kept but not edited in step 1, as in the extension.
- **TOTP field** offers: paste a secret or `otpauth://` URI, **scan with the camera**, or **pick a picture**
  (a screenshot of a QR code). An `otpauth://` URI also fills empty name and username from its issuer and
  account *(my call)*.
- **Vault on add:** as in the extension: the one picked in the switcher, or "My vault" under "All vaults";
  the form picks any vault the user can write to. No moving items between vaults.
- Saving goes through `vault-client` (encrypt, queue, sync), so offline edits sync later. Edits carry the
  revision they started from, as in the extension.

### 8.6 QR scanning
- `expo-camera` with barcode scanning (QR only). The camera permission is asked the first time, with a short
  reason; if refused, paste and "pick a picture" still work.
- Picking a picture uses the system photo picker (no storage permission) and decodes the QR from the image
  (`expo-camera`'s image scanning, or `jsqr` as the web app does; builder's pick).
- Only `otpauth://totp/...` is accepted; anything else shows "This QR code is not a 2FA setup code".
  `otpauth-migration://` (Google Authenticator export) is out of scope *(my call; import covers it on the
  web)*.

### 8.7 Generator
- Same options as the web app and extension, from `@vault/core`. A tab of its own and a sheet from the item
  form with "Use this password". Last options remembered on the phone.

### 8.8 Clipboard
- Copied secrets (password, TOTP code, hidden fields) are marked sensitive (`ClipDescription.EXTRA_IS_SENSITIVE`
  on Android 13+), so the keyboard and the clipboard preview don't show them.
- Cleared after 30 seconds if the clipboard still holds what the app put there, as on the web. Clearing must
  also happen when the app went to the background in the meantime (builder's call how: a timer while alive
  plus a check on the next foreground at minimum).
- If `expo-clipboard` can't set the sensitive flag, a small local module does *(left to the builder)*.

### 8.9 Screen security
- `FLAG_SECURE` on the whole app *(my call)*: no screenshots or screen recordings of the app, and a blank
  preview in recent apps. One exception is not needed: the QR picker reads other apps' screenshots, not the
  app's own.

### 8.10 Sync
- On unlock, when the app comes to the front, every minute while unlocked and in front, after a write
  (debounced), and on pull to refresh. Not while in the background (non-goal). Sync errors and rejected
  writes show as a small status line, as in the web app and extension.
- **Status in the header** (added 2026-12-24): on the three tabs, left of the **Lock** button, a small pill with a coloured
  dot says how sync stands, over all the user's vaults together. The first of these that applies, as the web app's pill:

  | Text | When | Colour |
  |---|---|---|
  | `N change(s) rejected` | the server refused changes | red |
  | `Syncing` | a sync is running | green |
  | `Offline`, `Offline (N pending)` | the server couldn't be reached at the last sync | amber |
  | `Sync problem` | another sync error | red |
  | `Check your vaults` | a warning about a vault, a team or its key | red |
  | `N pending` | changes wait for the next sync | green |
  | `Synced` | none of these | green |

  It only shows the state: the explanation stays in the status line and warnings on the Vault tab, and pulling the list down
  syncs. The pill is one line and gives way to the title and Lock on a narrow screen. TalkBack reads it as "Sync status:
  Synced" when the user moves to it; changes aren't announced, as a sync runs every minute *(my call)*.

### 8.11 Settings
- Auto-lock, biometric unlock on/off, the signed-in email and server, lock, sign out, the web app links from
  §8.1, app version, and the user's own team fingerprint (read-only, as in the web app's settings).
- **Appearance** *(added 2026-12-26)*: same as phone (default), light or dark. Kept on this phone, through a lock and a
  sign-out; it applies to every screen, the unlock and sign-in screens too.

## 9. Permissions (step 1)

`INTERNET`, `CAMERA` (asked when scanning), `USE_BIOMETRIC`. No storage, location, contacts or
notifications permissions. Step 2 adds the autofill service declaration (`BIND_AUTOFILL_SERVICE`).
`androidx.biometric` also merges in `USE_FINGERPRINT`, which it needs on API 24-27 (before API 28 it uses
`FingerprintManager`); it stays *(Claude's ruling during implementation: minSdk is 24)*.

## 10. Build and release

- **Development:** `expo run:android` (or a development build from EAS) on an emulator or a USB phone, with
  Metro on the host. Pointing it at the Docker dev stack uses `http://10.0.2.2:<port>` from the emulator or
  the PC's LAN IP from a phone. Node and pnpm for the app may run on the host: the Android SDK and emulator
  don't fit in Docker on Windows *(my call: an exception to "everything in Docker" for phone builds only;
  the server side stays in Docker)*.
- **Release:** a signed AAB for Google Play internal testing and an APK for installing by hand. Built with
  **EAS Build** *(my call: no local Android signing setup to maintain; the free tier fits the release
  pace)*. The upload key is managed by EAS, and Play App Signing holds the app signing key.
- **Accounts are the user's:** the user creates the Expo account and EAS project and the Play Console app
  themselves; the plan has a hand-off step for this. The EAS project id is not a secret and is committed in
  `app.config.ts`. EAS builds are started by hand (`eas build`), not from CI *(my call)*.
- **Application id:** `nl.gekophetweb.vault` *(my call)*. Store name and listing: the user's, later (main
  spec §11).
- `docs/android-app.md`: how to run in development, build a release, install the APK, and upload to Play.

## 11. Testing

- **Crypto on the device:** the shared `@vault/core` vectors (Argon2, HKDF, AES-GCM, X25519 seal, TOTP RFC
  vectors) must pass on React Native, as the main spec requires. A debug-only "self test" screen runs them on
  Hermes with the real native modules; a Maestro flow opens it and checks the result. *(Left to the builder
  whether this runs in CI on an emulator, or as a release check run by hand, if CI emulators prove too slow.)*
- **Session:** Jest unit tests against a fake API (like the web app's `fake-server.ts`), with the native
  modules mocked: sign in with 2FA, unlock, wrong password, biometric unlock and invalidation fallback, the
  14-day master password rule, lock on background timeout, process restart restores a locked state, sign out
  with unsynced changes.
- **Storage:** the `VaultStorage` implementation passes the same contract tests as `MemoryStorage`, including
  a write interrupted between temp file and rename.
- **UI:** component tests for the switcher, the sync status in the header, list order, TOTP from a scanned/pasted URI, add-item defaults.
- **End-to-end:** Maestro *(the main spec left the tool to the builder; my call: Maestro, as it needs no
  test code inside the app)*: sign in, unlock, add an item with a TOTP URI, see the code, copy, lock and
  unlock.
- `pnpm typecheck`, `pnpm lint` and `pnpm test` cover the new app; CI runs the JS tests. Android builds run
  on EAS, not in CI *(my call)*.

## 12. Left to the builder

- Library versions outside what the Expo SDK fixes (latest, as everywhere in the repo).
- Navigation layout (tabs: Vault, Generator, Settings is a starting point), screen designs within the web
  app's look, icons (placeholder from the web app's logo until the user supplies artwork).
- Which Argon2 library, and whether `expo-secure-store` meets §7.3 or a local module is needed.
- The clipboard-clearing mechanism within §8.8.
- Whether `VaultStorage` file code and pure session helpers are copied from the extension or shared.

## 13. Step 2 outline: Android Autofill Service (designed later)

- A local Expo module in Kotlin declares an `AutofillService`. It parses the fill request (the app's package
  name, or the web domain when the request comes from a browser) and finds username and password fields.
- **It never decrypts and holds no keys.** It answers with one "Unlock Vault" dataset (and inline
  suggestions on Android 11+ keyboards) that requires authentication. Tapping it opens an app activity with
  the request; the JS session unlocks (biometrics), matches items (`url-match` for web domains; app package
  names need a convention for item URLs, e.g. `androidapp://<package>`, to be decided), the user picks one if
  there are several, and JS returns the values to the module, which builds the fill response.
- No plaintext index of item names outside the app: suggestions show only after unlock.
- **Save requests:** after a login form is submitted, offer to save or update, with the vault picker, as in
  the extension.
- TOTP: after a fill, copy the item's TOTP code to the clipboard (marked sensitive), with a notice.
- App ↔ website matching via Digital Asset Links, and protection against apps that pretend to be a browser
  (only trust web domains from known browsers' packages).
- The user turns the service on in Android settings; the app shows a button that opens that screen.

## 14. Calls made by Claude (to check)

- UI follows the web app's colours and fonts.
- `android/` generated by prebuild, not committed.
- `http` server addresses only in debug builds, for local and private-network hosts.
- Biometrics: opt-in, strong biometrics only (no device PIN), invalidated on biometric change, master
  password required every 14 days.
- Auto-lock default 5 minutes on the phone, with an "immediately" choice.
- Device name from the phone model.
- Cache as JSON files, Android Auto Backup off.
- `FLAG_SECURE` on the whole app.
- `otpauth://` fills empty name and username; migration QR codes out of scope.
- Node and pnpm for the phone app run on the host (Android SDK doesn't fit in Docker on Windows).
- Release builds on EAS Build; application id `nl.gekophetweb.vault`.
- Maestro for end-to-end tests; Android builds not in CI.
