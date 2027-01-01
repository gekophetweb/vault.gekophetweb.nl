# Vault — Password Manager with Free TOTP — Design

Date: 2026-11-26
Status: Draft, awaiting approval

## 1. Intent

A public, free password manager at **vault.gekophetweb.nl**, open to anyone who signs up.

**Why it exists:** mainstream vaults such as Bitwarden put built-in TOTP (2FA codes) behind a paid
plan. This vault gives **password storage and TOTP for free**, in the same item, on web, browser
extension and phone.

## 2. Goals

- Anyone can create an account and use every feature for free, including TOTP.
- An **item** holds: name, username, password, one or more URLs, a TOTP secret (optional), notes,
  and custom fields (optional).
- Items are organised into **folders**, which can be nested.
- A built-in **password generator** (random characters and passphrases).
- **Import / export** from and to other password managers and authenticator apps.
- Three clients that share one vault: **web app**, **browser extension**, and **phone app**.
- **Zero-knowledge:** the server stores only encrypted data and never sees a master password,
  a vault password or a TOTP secret.

## 3. Non-goals (v1)

These are left out of v1. The data model leaves room for them later.

- Sharing items between users, family or organisation accounts *(my call: per-item keys, §7,
  keep this possible later)*. **Update 2026-11-27:** company teams are now designed in
  `2026-11-27-teams-design.md`, as their own phase after Phase 2.
- Passkey (WebAuthn credential) storage
- Paid tiers, payments or subscriptions — everything is free
- Self-hosting by third parties (it is one hosted service)
- Desktop apps (the web app and extension cover desktop)
- Attachments and file storage

## 4. Anti-goals (failure even if it "works")

- The server or its operator can read any user's secrets.
- A user is locked out of their own TOTP secrets or can't get their data out.
- The web app, extension and phone app encrypt or decrypt differently (three crypto
  implementations drifting apart).
- Silent data loss during sync (for example, one device overwriting another device's edits without trace).

## 5. Constraints

- **Everything runs in Docker**, on the developer's PC and laptop and on the production server.
- The website/API and the database run in **separate containers**.
- Public access goes **only through a Cloudflare Tunnel**. No host ports are open to the internet.
- The service is run from the Netherlands, so it falls under GDPR: a privacy policy, account deletion and data export.
- The repository uses git flow (`main` / `develop`, `feature/*`).

## 6. Approaches considered

| | Approach | Trade-offs |
|---|---|---|
| **A (chosen)** | TypeScript everywhere, one shared core package. Hono + PostgreSQL server, self-hosted in Docker. React web app, WXT browser extension, React Native/Expo phone app. | One crypto implementation for every client. Full control of where data lives (EU). You run and back up the server yourself. |
| B | Same TypeScript clients, server on Cloudflare Workers + D1 | No server to maintain. D1 is young and limited, you depend on Cloudflare, and it doesn't fit "everything in Docker". |
| C | Flutter phone app with a Go server | The phone app feels more native, but the crypto has to be written in Dart, Go and TS — three copies that must match exactly. |
| — | Speak the Bitwarden protocol so the official Bitwarden apps work | No clients to build, but nothing is your own brand and the UX is limited by theirs. Doesn't fit a public product. |

**Chosen: A.** Decided by the user, then refined with the Docker and Cloudflare Tunnel setup.

## 7. Architecture

### 7.1 Repository layout (monorepo, pnpm workspaces)

```
apps/
  server/      Hono API (Node 22) — also serves the built web app
  web/         React + Vite web vault
  extension/   WXT browser extension (Chrome, Edge, Firefox; MV3)
  mobile/      React Native + Expo (iOS, Android)
packages/
  core/        crypto, data model, TOTP, generator, import/export (pure TS, no platform APIs)
  api-client/  typed client for the server API, used by every app
  ui/          shared React components/tokens for web + extension (optional)
docker/
  compose.yml          production
  compose.dev.yml      development (hot reload)
docs/
```

`packages/core` holds everything that must give the same result on every client. Platform-specific
work (secure storage, autofill, camera) stays in each app, behind small interfaces.

### 7.2 Containers

| Container | Image | Role |
|---|---|---|
| `app` | built from `apps/server/Dockerfile` | Hono API at `/api/*`, and serves the static web app at `/` |
| `db` | `postgres:latest` (no version lock; major upgrades via `docker/pg-upgrade.sh`) | Database. Data in a named volume. Not reachable from outside the Docker network. |
| `cloudflared` | `cloudflare/cloudflared` | Cloudflare Tunnel. Sends `vault.gekophetweb.nl` → `http://app:3000`. Tunnel token comes from `.env`. |
| `backup` | `postgres:latest` + cron | *(my call)* Nightly `pg_dump` to a volume, with rotation. Backups hold only ciphertext, except feedback (plaintext by design, see `2026-12-01-feedback-design.md` §5). |

*My call:* the web app is served by the `app` container instead of a separate web container.
That keeps it to one origin and no CORS for the web app. Splitting it out later is easy if needed.

Development uses `compose.dev.yml`: the same `db`, plus `app` and `web` with source mounted
and hot reload. In development there's no tunnel — the app is on `localhost`. The phone app runs
through Expo (in a container or on the host) and points at the dev API.

### 7.3 Cryptography (in `packages/core`)

- **Master password → master key:** Argon2id on the client (*my call:* m=64 MiB, t=3, p=1,
  with the settings stored per user so they can be raised later). The salt is random per user and stored on the server.
- **From the master key, HKDF-SHA256 derives:**
  - `authKey` — sent to the server at login. The server stores `Argon2id(authKey)` and never the
    key itself, so a database leak can't be used to log in or decrypt.
  - `wrapKey` — encrypts the user's **account key**.
- **Account key:** a random 256-bit key, made at sign-up and stored on the server encrypted with `wrapKey`.
  Changing the master password only re-wraps this key. Items don't need re-encrypting.
- **Item key:** a random 256-bit key per item, wrapped with the account key. The item's contents
  are encrypted with AES-256-GCM using the item key. *(Per-item keys keep sharing possible later.)*
- **Encrypted per item:** the whole item payload (name, username, password, URLs, TOTP, notes,
  fields). The server sees only id, folder id, revision, timestamps and the ciphertext.
- **Folder names** are encrypted with the account key.
- **Recovery key** *(my call):* at sign-up, users get a one-time printable recovery key, which also
  wraps the account key. Without the master password or the recovery key, the data can't be
  recovered, by anyone. The UI says this plainly.
- **Libraries:** WebCrypto (web and extension), `react-native-quick-crypto` (mobile), and an
  Argon2 build that runs on all three (WASM on web/extension, native on mobile). Shared test
  vectors in `packages/core` must pass on every platform in CI.

### 7.4 Data model (server)

```
users        id, email, email_verified_at, kdf_params, kdf_salt, auth_hash,
             wrapped_account_key, wrapped_account_key_recovery, totp_login_secret_enc,
             created_at, deleted_at
sessions     id, user_id, device_name, device_type, refresh_token_hash,
             created_at, last_seen_at, revoked_at
folders      id, user_id, parent_id NULL, name_enc, revision, updated_at, deleted_at
items        id, user_id, folder_id NULL, wrapped_item_key, payload_enc,
             revision, updated_at, deleted_at
audit_log    id, user_id, event, ip_hash, user_agent, created_at
```

Decrypted item payload (stored only on the client, versioned):

```ts
{
  v: 1,
  type: "login",          // v1 only has "login"; "note" and "card" can come later
  name: string,
  username?: string,
  password?: string,
  urls: { url: string, match: "domain" | "host" | "exact" | "never" }[],
  totp?: { secret: string, algorithm: "SHA1"|"SHA256"|"SHA512", digits: 6|7|8,
           period: number, issuer?: string, label?: string },
  notes?: string,
  fields: { name: string, value: string, hidden: boolean }[],
  passwordHistory: { password: string, changedAt: string }[],
  favorite: boolean
}
```

Field names starting with `vault:` are reserved for the app. `vault:conflictOf` (value: the original
item id) marks a conflict copy made by sync (`CONFLICT_FIELD` in `@vault/vault-client`). A user field
named `conflictOf` is an ordinary field.

### 7.5 Sync

- Every write raises that row's `revision` (server-side counter per user).
- Clients pull with `GET /api/sync?since=<revision>` and get changed or deleted folders and items.
- Writes send the `revision` the client last saw. If the server's copy is newer, it replies `409`
  with the current version. The client then keeps both: it saves its own edit as a **conflict copy**
  next to the server's version, so no edit is silently lost.
- Deletes are soft (`deleted_at`). The trash empties after 30 days.
- Each client keeps an **encrypted offline cache** so the vault can be read without a connection.

### 7.6 Accounts and authentication

- Sign up with email and master password, then verify the email. Email goes through an SMTP provider set in `.env`.
- Login: pre-login fetches the KDF settings and salt → the client derives `authKey` → the server returns
  short-lived access tokens and a rotating refresh token, plus the wrapped account key. A refresh token's secret is a
  nonce and a server tag bound to its session: one the server issued that is older than the current one (the previous
  one after its 10 s grace, or any earlier one) revokes the session; a secret without a valid tag is only refused, so a
  guess can't sign a device out (security review 2026-12-21, finding 8).
- Optional **TOTP 2FA for logging in to the vault itself**.
- Rate limiting and lockout with backoff on login, pre-login and sign-up. The audit log records logins,
  password changes, 2FA changes and exports.
- Users can list and revoke device sessions.
- Account deletion is a hard delete of all rows, after re-entering the master password. *(Since the ninth security
  review: the activity log of teams the account was in keeps its email next to its events there for up to 90 days
  (`DELETED_EMAIL_DAYS`), so their admins can still see who did what; the delete screen says so.)*

### 7.7 API (outline)

```
POST /api/auth/prelogin        POST /api/auth/register      POST /api/auth/verify-email
POST /api/auth/login           POST /api/auth/refresh       POST /api/auth/logout
POST /api/auth/end-session (the session's sign-out token, no sign-in)
POST /api/account/password     POST /api/account/2fa        DELETE /api/account
GET  /api/account/sessions     DELETE /api/account/sessions/:id (this session or an older one)
POST /api/account/sessions/:id/revoke (any, with the password)      POST /api/account/empty-trash (with the password)
GET  /api/account/space-lists (earlier ones)                        POST /api/account/signs-team-changes (signed)
GET  /api/sync
PUT  /api/folders/:id          DELETE /api/folders/:id
PUT  /api/items/:id            DELETE /api/items/:id        POST /api/items/:id/restore
GET  /api/health
```

The request and response shapes are Zod schemas in `packages/api-client`, shared by the server and clients.

## 8. Features

### 8.1 Items and folders
- Create, edit, delete and restore items. Favourites. Search by name, username and URL (on the client, over decrypted data).
- Nested folders (`parent_id`). Moving an item between folders. "No folder" is the default.

### 8.2 TOTP (free)
- Add a TOTP secret to any item in four ways: paste the secret, paste an `otpauth://` URI, scan a QR code
  with the camera (phone), or scan a QR code shown on the page (extension).
- Show the current code with a countdown, and copy it in one tap.
- RFC 6238 and RFC 4226 in `packages/core`, with SHA1, SHA256 and SHA512 and 6, 7 or 8 digits, tested against the RFC test vectors.
- A "TOTP only" item (no password) is allowed, so the vault can replace an authenticator app.

### 8.3 Password generator
- Random characters: length 8–128, upper, lower, digits and symbols, an option to skip look-alike characters, and a minimum count per set.
- Passphrases: 3–10 words from the EFF large wordlist, a choice of separator, optional capitals and a number.
- Uses `crypto.getRandomValues` with rejection sampling (no modulo bias). Shows an estimated strength.

### 8.4 Import / export
- **Import (v1):** Bitwarden (JSON and CSV), 1Password (CSV and 1PUX), LastPass CSV, Chrome/Edge/Firefox CSV,
  KeePass XML, and generic CSV with column mapping. For TOTP: `otpauth://` lists, the Google
  Authenticator export QR (`otpauth-migration://`), Aegis JSON (unencrypted) and 2FAS. *(my call: the
  authenticator imports matter, because free TOTP is what draws people in)*
- Parsing happens **on the client**. Imported data is encrypted before upload. Shows a preview with counts, and folders come along where the source has them.
- **Export:** an encrypted JSON (password-protected and portable, our own format) and plain JSON/CSV, which
  shows a clear warning and asks for the master password again. Every export is written to the audit log.

### 8.5 Browser extension (WXT, MV3)
- Unlock with the master password. Locks itself after a timeout the user sets.
- The popup shows items that match the current tab's URL, the TOTP code, search and the generator.
- **Suggested items:** a "Suggested for this site" section sits above the full list. It holds the items
  with a URL whose match rule fits the current tab, ordered by match strength (`exact`, then `host`, then
  `domain`), with favourites first among equal matches. Items whose only URLs are `never` are left out. Search
  still covers the whole vault. The matching lives in `packages/core`, so web and phone can reuse it.
- **Vault switcher:** the popup has the same switcher as the web app: "All vaults" (the default), "My vault"
  and each team the user can see (teams spec §9). The list, search and suggestions follow the choice. The
  inline autofill icon always looks in every vault, and each suggestion shows which vault it's in. The
  choice is remembered per device.
- **Adding an item from the popup** fills in the current tab's address as the first URL, with the `domain`
  rule, and the user can edit or remove it. The new item goes into the vault picked in the switcher, or
  "My vault" when "All vaults" is picked. A field on the form lets the user pick another vault they can
  write to.
- Autofill: fill on click from an inline icon in login fields, then fill TOTP on the next 2FA page.
- Offers to save or update a login after the form is submitted. A new login is saved with the page's address
  (`domain` rule), the username and the password, into the vault picked in the prompt (defaults as for adding
  an item). An update changes the matching item in the vault it is already in.
- Keys stay in the background service worker's memory or in session storage and never touch the page.

### 8.6 Phone app (Expo)
- Unlock with the master password, then biometrics (the key is held in Keychain or Keystore behind biometrics).
- The vault list, item details, TOTP codes with countdown, and the generator.
- QR scanning for TOTP setup.
- **OS autofill:** the iOS AutoFill credential provider and the Android Autofill Service. These need
  native modules through an Expo development build and config plugins, so this is the riskiest part of the phone app.

## 9. Delivery phases

1. **Foundation:** monorepo, Docker dev and prod setups, the `packages/core` crypto, TOTP, generator and
   test vectors, and CI.
2. **Server and web vault:** accounts, sync, items and folders, TOTP, generator, import/export, and the Cloudflare Tunnel
   deployment. *The first version anyone can use.*
3. **Browser extension:** popup, autofill, saving logins, TOTP fill. Chrome Web Store, then Firefox Add-ons.
4. **Phone app:** the vault, TOTP, QR scanning, biometrics, then OS autofill. TestFlight and Play internal testing, then the stores.
5. **Hardening before public launch:** an outside security review, a privacy policy and terms, and abuse protection.
   Login 2FA backup codes (one-time codes shown at enrolment, usable instead of an authenticator code for sign-in and
   recovery) must exist before public launch: until then, losing the authenticator alone locks a user out.

Each phase gets its own implementation plan in `docs/superpowers/plans/`.

## 10. Testing

- `packages/core`: unit tests plus fixed test vectors (Argon2, HKDF, AES-GCM, TOTP RFC vectors, and
  import fixtures for each format). The same vectors run on Node, in the browser (extension and web) and on React Native.
- Server: integration tests against a real Postgres in Docker.
- Web and extension: Playwright end-to-end tests (sign up, add an item with TOTP, sync to a second session, export and import round-trip).
- Mobile: Jest for logic, and Maestro or Detox for the main flows *(left to the builder)*.

## 11. Left to the builder

- Exact UI design and component library.
- Email provider and templates.
- Logging and monitoring setup.
- The mobile end-to-end tool.
- The product name and store listings (the user decides these later; they don't change the build).

## 12. Calls made by Claude (to check)

- The web app is served by the `app` container (not its own container).
- A nightly `pg_dump` backup container.
- Argon2id settings: m=64 MiB, t=3, p=1.
- Per-item keys, to keep sharing possible later. Sharing itself is out of v1.
- A one-time recovery key at sign-up. Otherwise there's no way to recover an account.
- Nested folders.
- The list of import formats, including authenticator apps.
- Optional TOTP 2FA for logging in to the vault.

## Security review changes (2026-12-13)

- **Sign-up can't be squatted.** Registering an email that already has an unverified account no longer overwrites
  its credentials. The new credentials and keys wait in the verify token (at most 10 open sign-ups per account) and
  take effect only when that link is opened with the matching password; the other links then stop working.
- **Known networks.** A successful sign-in remembers its email-and-network pair for 90 days (longer than
  a session's 30, so it still counts when the owner has to sign in again). Failed attempts from
  a known network don't count toward the email-wide lockout, so someone failing from elsewhere can't lock the owner
  out. Recovery doesn't touch the email-wide counter at all.
- **Recovery replaces the recovery key.** A recovery sends a new recovery key with the new password, so the key
  just used stops working; the app shows the new one to save. Settings > Security can make a new recovery key at
  any time (master password, and the 2FA code when on). Both are audited and mailed to the owner.
- **Stale devices.** An online unlock checks the cached salt against the server; after a password change on another
  device the old password no longer opens this one, and it signs in again.
- **Limits.** Refresh is rate-limited; auth and account bodies are size-capped; clients refuse Argon2id params
  above 1 GiB, 20 passes or 16 lanes; the server hashes with Argon2id at the OWASP baseline.
- **Autofill** fills plain http without asking only on this computer (localhost, 127/8, ::1), and asks when the
  saved URL matches on another port.

## Account-key rotation (2026-12-13)

Settings > Security > **Re-encrypt vault** (web app) moves everything under a new account key, for when someone may
have had the vault open or held the recovery key. The master password stays.

- **What moves.** Every personal item, the trash included, gets a fresh item key wrapped under the new account key;
  folder names and the space list are sealed again; the Ed25519 private key is wrapped under the new key. The
  X25519 keypair is replaced (2026-12-15, `2026-12-15-account-key-new-keypair-design.md`): the new public key goes
  up with a `keySig` from the unchanged signing key, every confirmed membership's team key is sealed again to it,
  and those teams are marked `rotation_pending`, so personal vaults and teams this user administers get a new team
  key on the next sync and other teams when one of their admins next syncs. The signing key stays, so safety
  numbers keep working. The client re-encrypts the exact plaintext bytes, so fields and space-list entries a newer
  client wrote survive.
- **How.** `POST /api/account/key-rotation` starts one (an unfinished one of the account is dropped). The client
  takes a full sync, re-encrypts and uploads the rows in batches (`PUT .../rows`, under the 512 KiB account body cap;
  a vault may hold 64 MiB), then commits (`POST .../commit`) with the password proof, the 2FA code when on, new
  password material (same password, new salt), a new recovery key, both re-wrapped private keys and the space list.
  The commit swaps everything in one transaction, and only when the personal revision and the space-list revision
  are the ones the rows were made from and every personal row has a re-encrypted copy; otherwise 409 and the client
  starts again (three tries). Rotations left over a day are dropped by the maintenance job.
- **After.** Every other session is revoked (and an unlock elsewhere sees the new salt). This device drops its cache
  and opens the account again under the new key. The new recovery key is shown once; the old one stops working.
  Audited (`account_key_rotated`, `recovery_key_changed`) and mailed to the owner.
- **Before.** Changes waiting on this device must reach the server first; while any can't, the rotation is refused.
- **Key version.** The account has a key version, one higher after every rotation. Login returns it and every personal
  write names the version it was encrypted under; the server compares it in the same transaction. A write under an older
  key is refused (409 `account_key_changed`), as is one that names no version once the account has rotated (426
  `upgrade_required`: an old client). So no device can leave rows behind that the new key doesn't open.
- **Other devices.** They sign in again. Changes still waiting there are re-encrypted under the new key and sent; one
  on an item that the rotation also re-encrypted becomes a conflict copy, so nothing is lost. The app says that the
  key was changed elsewhere, and fingerprint unlock on the phone must be turned on again.
- **Old data from the server.** The rotation compares each row it is given with what this device held, and refuses
  when the server serves an older or other copy, so it doesn't make old data current again.
- **Lost replies and locks.** When the reply to the commit is lost, the client asks the server which salt the
  account has now: the new one means it went through. When it can't find out it says so instead of guessing. When
  the vault locks during the commit the new recovery key was never shown, and the user is told to make a new one.
- **Limit.** A hostile server can still serve a device that missed the rotation, or a fresh sign-in on a new
  device, the account as it was before it. It can read nothing, but the user sees old data.

## Security review changes, third round (2026-12-14)

- **Confirming a sign-up.** Every sign-up of an unconfirmed address waits on its own link with its own salt. The
  confirm page gets the KDF settings and salt from the link (`POST /api/auth/verify-email/params`), not from
  pre-login, which knows only one per address.
- **Sign-up mails.** An address gets at most 25 sign-up mails a day, 5 of them asked for from one network. Over that the
  answer is the same and nothing is stored. No pending sign-up is ever pushed out by another.
- **Unconfirmed accounts don't show.** Pre-login and login answer for them as for an unknown address. The sign-in
  error tells everyone to confirm their email first if they just signed up.
- **Which account key is this?** A device keeps fingerprints of the account keys it has had and compares the key a
  sign-in gives it, not only the version the server names. A key it already replaced, or another one under the same
  version, stops the sign-in before anything is changed or sent. The user goes on only by saying the server was restored
  from a backup. A newer key is followed, and the app says so. A device that never saw the old key can't tell.
- **Changes waiting under an old key and an old password.** When both changed elsewhere, the sign-in asks for the
  password last used on the device, or an explicit "delete those changes". Nothing is dropped quietly.
- **Lost replies.** After a commit without an answer the client first ends the rotation (so the commit can't land later)
  and then asks for the salt. A password change or recovery is asked about for a few seconds before it counts as failed.
- **A refused write ends the session.** On `account_key_changed` the app signs out at once, keeping what is waiting.
- **The new recovery key.** Whenever the vault closes before the user said they saved it (lock, sign-out by the server,
  a closed tab), the web app says to make another.
- **Activity log.** A user's own rows are kept a year; team rows stay. One account can log 60 exports an hour.

## Security review changes, fourth round (2026-12-14)

- **No way back to an older account key under another user id.** At sign-in the key the server offers is also checked
  against what this device knows for the same email under any other user id. A key that device already replaced is asked
  about as `KEY_WENT_BACK`, as for the same id. Records from before key fingerprints learn theirs at the next unlock.
- **Every matching record moves.** A key change re-wraps the key for each cached record of this email, not only the first.
- **An answer belongs to its email.** Changing the email on the sign-in form drops the question and any yes to it, on the
  web, in the extension and in the app.
- **Auto-lock counts the user, not the screen.** The extension popup's own reads (state, items, folders, pending count,
  regions) don't move the lock deadline. The popup sends `activity` on a key press or click, at most every 10 seconds.
  The web app's idle lock runs on every page while the vault is open, not only on the vault pages.
- **Signing out on the phone** locks and drops the key first, then waits at most 5 seconds for the server.
- **The new recovery key, again.** The web app stores its warning before the rotation's commit goes out, and drops it
  only when nothing was changed. It stays stored over a sign-out, so the user sees it at their next sign-in. It isn't
  shown to another user signing in on the same tab, and a key change found at sign-in is added to it, not put in its
  place.
- **Sign-up mails.** IPv6 addresses count per /48. A network at its own limit is refused. Past the daily total, mail
  goes only to a network with none so far, up to a hard cap of 50. Accepted limit (tenth review): about
  ten IPv4 addresses can use up an address's sign-up mails for a day, and do it again each day; the cap is what
  keeps that address from being flooded with mail. A refused mail is `429 mail_limit` with
  Retry-After, not a silent success.
- **Failed logins don't wait for the activity log.** Their audit row is written without holding up the answer, so a
  slow log doesn't tell a timing story.
- **Sessions are purged.** Daily maintenance deletes sessions past their lifetime, and revoked ones a day after the
  revoke. `sessions.user_id` has an index.
- **Locks.** The account-key change, an invite's accept and a team's creation lock the user row `FOR NO KEY UPDATE`,
  so they don't deadlock with writes that reference it.
- **Links in items.** The extension refuses a URL with a user name or password in it, as the app does.

## Security review changes, fifth round (2026-12-14)

- **2FA codes are counted per account.** Wrong sign-in codes are counted for the account, not only per network: after
  5, sign-in with a code is locked for the account (`423`), whichever network asks, and the owner gets one mail that
  their master password was used with wrong codes. Only a right code clears the count. Recovery codes already worked
  this way and now share the same code path.
- **Recovery is told to the owner.** A recovery challenge that opens the recovery material is audited
  (`recovery_started`) and mailed to the owner ("Your recovery key was used").
- **Limits per IPv6 /48.** Sign-up, sign-in and recovery also have a limit per /48, four times the per-address
  limit, so one site can't use many /64s to run Argon2 as fast as it likes. For IPv4 it is the address limit again.
- **More audit events.** `email_confirmed`, `user_keys_set`, `sign_key_set`, `2fa_setup_started` and
  `account_key_rotation_started`.
- **A session signed out meanwhile changes nothing.** The password change, the recovery-key change and the account
  deletion check, under the user row lock, that the calling session is still live.
- **A 2FA step expires.** A sign-in waiting for the code takes it for 5 minutes at most; after that its keys are wiped
  and the password is asked again (`login_expired`). The web app ends it on a timer, the extension also at a lock, and
  the phone when it comes back to the front after the 5 minutes. Going to the background doesn't end it on the phone:
  that is where the authenticator app is.
- **The login reply must match pre-login.** Its salt and KDF settings must be the ones the password was just derived
  with; otherwise the sign-in is refused (`login_mismatch`) and its new session ended.
- **Sign-out reaches other tabs.** A sign-out in one tab of the web app closes the vault in the others at once
  (the `storage` event for the last-user key).
- **The extension empties the clipboard** at a lock and a sign-out when a password copied less than 30 seconds ago
  may still be on it.
- **Server text in the extension.** The popup shows the server's own error message on one line, at most 200
  characters, with links and addresses taken out.
- **Rollbacks by a fake reset.** A full pull (`reset`) that serves an item at an older revision than this device holds
  is a rollback: the newer copy is sent again, not dropped. Rows missing from the reset are taken as purged.
- **A server that keeps refusing new ids.** One push gives up after 20 moves to a new id; the write is listed as
  refused ("kept refusing").
- **Account-key change against the held vault.** A row the server serves at the same revision as this device holds
  must have the same ciphertext, or the change is refused (`rotation_refused`): an older copy can't be relabelled and
  then re-encrypted as the only one.
- **Ed25519 signatures** are verified under RFC 8032 rules (`zip215: false`): a small-order public key, which "signs"
  every message under ZIP-215, never verifies.
- **Accepted limit: pre-login settings.** Pre-login answers an unknown email with the default KDF settings and a
  made-up salt that stays the same for that email. An account whose settings differ from the default (made with older
  or stronger ones) can be told apart from an unknown email that way. The salt gives nothing away to who asks once. Who asks
  now and then sees a real one change with the password, or appear at the sign-up *(eighth round, 2026-12-25)*: the app needs
  it before it can prove anything, so this is accepted.
- **Accepted limit: Argon2 cost.** The client refuses settings below its floor, but within it the cost is the
  server's choice: a hostile server can keep it at the floor.

## Security review changes, sixth round (2026-12-14)

- **2FA codes on account changes are counted per account.** The password change, the recovery-key change, account
  deletion, the account-key change and turning 2FA off share one per-account count of wrong codes (`account`), like
  sign-in and recovery: after 5 they are locked for the account (`423`), from whatever network, and the owner gets one
  mail ("Someone is trying to change your vault account").
- **A limit per account on account changes.** Those routes, 2FA setup and starting an account-key change allow 30
  requests an hour per account (`429`), so a stolen session can't keep the server hashing, mailing or auditing.
- **Email confirmation links.** `/auth/verify-email` and its `/params` also have the per-/48 limit, and wrong passwords
  for one link are counted from every network together: after 5 the link is locked for a while (`423`).
- **A session signed out meanwhile** also stops turning 2FA on or off and the account-key commit (as the other account
  changes already did).
- **Recovery always makes a new recovery key.** `newRecovery` is required on `/auth/recover`: the key just used stops
  working in the same step.
- **Sign-out closes first.** The web app and the extension lock the vault (the extension also drops the key it keeps in
  session storage and its timers) before they tell the server, and wait at most 5 seconds for the answer.
- **Item rollbacks in a normal sync.** Each save of an item counts up `editSeq` inside its encrypted payload. A sync
  that gets a copy with a lower count than the one this device holds (under a higher revision: the revision isn't
  encrypted) keeps its own copy and sends it again, built on the served revision. Items no save counted yet (from
  before this change) aren't checked; an older app keeps the count it got without raising it.
- **Server text everywhere.** Server error text in the sync and team status lines, and on the phone, is shown as one
  plain line of at most 200 characters without links or addresses (`plainServerMessage`, shared by the apps).
- **Accepted limit: one salt for many accounts.** A hostile server can hand every new device the same salt at
  pre-login; one password-guessing run then covers all the accounts that signed in with it. Fixing it needs a new key derivation
  (salt bound to the address) and a migration of every account; noted for later.

## Security review changes, seventh round (2026-12-15)

- **Turning 2FA on or off is mailed.** Setup, turning it on and turning it off each send the owner a mail. With 2FA
  on, recovery needs the code too, so an owner whose stolen session turned it on with someone else's app hears of it.
- **Recovery is always mailed and logged.** `/auth/recover` writes `recovery_completed` and sends "Your vault was
  recovered", also when the challenge step was skipped.
- **A lock reached by guessing stays.** On the per-account 2FA counts, the owner's correct code starts the count over
  only while no lock was reached; after one, only that attempt is given back and the doubling goes on.
- **An account-key change can't be cancelled by another session.** One started by a session less than 15 minutes ago
  can't be dropped by another session's start (`409`); an abandoned one can.
- **Two confirmation links clicked at once** no longer deadlock: the user row is locked first.
- **Sign-up mails per address:** at most 50 a day (was 100).
- **Item rollbacks, everywhere.** The save count (`editSeq`) is checked on full re-downloads (resets) too, on trashed
  copies (a trashed copy with older content keeps the newer content here and sends it again on restore), on the
  server's answers to saves, restores and trashing (another id or other content is not taken; the next pull fetches
  everything and finds it), and on a conflict answer (an older save there is built on, not made a conflict copy). A
  copy without a count is now older than any counted one: every app writing now counts. A queued edit of a rolled-back
  item is rebuilt on the served revision. What was found is shown in the sync status until the vault locks.
- **Folder names have a save count too.** A renamed folder's name is encrypted with a count (a marked JSON of name and
  count); names from older apps have none. A served name with a lower or no count than the one held is sent again.
- **Items the server calls moved** into a team stay in the personal vault unless a team of this user really holds
  them after a sync; otherwise the status says so.
- **A purge that drops a live item** this device held is told in the status (it may have been deleted elsewhere).
- **Web:** the master password leaves the sign-in form when the 2FA step expires; an unlock still running Argon2 stops
  when the user is signed out (here or in another tab); a refresh answered after a sign-out in another tab doesn't
  store its token again; a failed sign-in locks before it tells the server and waits at most 5 seconds.
- **Extension:** a failed sign-in locks and drops the session-storage key before it tells the server, and waits at
  most 5 seconds; during sign-out it is "locked", not "unlocked", while the server answers.
- **Accepted limits.** Which folder an item is in, a folder's parent and whether a row is trashed are not encrypted:
  a server can move items between folders, or trash them, unnoticed (trashing doesn't lose content). Protecting this
  needs a new encrypted format; noted for later. About 30 networks can still keep one address from signing up for a
  day; the owner can sign up the next day.

## Security review changes, 2026-12-23, audit of personal and team vaults

Vault data:

- **Two different saves with the same count are both kept.** Two devices saving offline, or a server mixing histories,
  can give one item two contents at one save count; the served one replaced the held one unseen. The device takes the
  served copy, keeps its own as a conflict copy, and says so (`forked_save`). For a folder's name it only says so.
  *Residual:* a row that was dropped and comes back with the same count but other content isn't seen.
- **Edits to items that moved to a team aren't lost past the 20th.** The limit on moves per run applied to the queued
  edits too: the rest were refused and then deleted. An edit lost that way also keeps its save count now.
- **The counts of discarded saves go along** when a hidden vault leaves the device (`CachedTeams.droppedCounts`).
- **One warning no longer replaces another.** `VaultStatus.warning` holds every message, newest first.

Server:

- **Feedback has limits per account.** A conversation takes 200 messages of its user (`limit`), as every read sends all of
  it, and the hourly limits count per account as well as per address.
- **A key-change upload without a stated length keeps pace too.** Hono's body limit read such a body to its end before the
  pace was checked. Size and pace are now checked by the same reader.
- **Team notes have a sync share of their own.** One account's share covered the notes of all its teams, so an admin of
  one team could stop another member's personal sync. Notes over a team's share now stay out of the answer, marked
  `notesLeftOut`; the app keeps the ones it holds. Without any it neither shows them as empty, nor saves over them, nor
  changes the team key until they come.
- **Deleting a team** checks under the row lock that the account and the session are unchanged since the password was
  checked (409 otherwise), as the other account changes do.
- **A refused large team write pauses that account's writes to that team for a minute.** Its cost is only known after the
  work, so repeating it made the database do and undo it every time.

Web app, import and the apps:

- **An item opens in the space its link names.** A member of one team could give an item the id of one in another team; the
  first space holding the id was opened, and saves went there. Under "All items" the link also carries `?in=<space>`,
  and rows, selection and actions go by space and id.
- **Warnings about a team show where something goes into it:** when moving an item to it, and when importing into it.
- **No app hides a security warning behind a sync error.** `isTeamWarning` (vault-client) names a team's codes; those, and
  every problem with the list of teams except "network", are shown next to the sync error.
- **"Open website"** in the list only opens the address the row shows, not the first usable one.
- **The server's words are shown without links or addresses** on the web too, and for refused saves
  (`plainServerMessage`). What the user typed, such as a host name, stays readable.
- **The clipboard is cleared on time when the clock is set back.**
- **A crafted import file can't hang the app:** duplicates are found with a set, column names are looked up once per file,
  and a CSV has at most 1000 columns.
- **Android locks at once,** also while a fingerprint prompt is open, and a prompt that can't show because the app just
  left the screen now answers "unavailable" instead of never.

## Security review changes, 2026-12-23, gaps left by the audit above

Vault data:

- **Two saves with the same count are kept apart in the trash too.** With both shown as trashed no conflict copy was made
  and nothing said, and the server decides what is trashed. A conflict copy of an item you trashed yourself is live.
- **An account-key change refuses another save with the same count,** of an item or a folder name, not only an older one:
  re-encrypted it would be the only copy. Both rows are read for it, so an item with a refused edit is compared as well.
- **Every row a warning is about stays in it:** items and folders replaced in one sync are both told, and a later one is
  counted with the earlier ones.

Server:

- **Writes to vaults take turns:** two at once per account, all its spaces together, 64 waiting without a database
  connection (`enterWrite`). A refused write costs as much as one that goes in, and one account could hold every connection.
- **A small key-change upload gets less time:** 5 s plus its size at 64 KiB/s, 60 s at most. One byte short of a tiny body
  kept pace for a minute, and two of those held every key change from that network. *Residual:* accounts that really
  upload megabytes at that speed still can.
- **Reading a feedback conversation** is limited to 60 a minute per account, and one takes 200 000 characters of its user.
- **A team's member lists** come in pages of 512 KiB (and 50 lists), take a sync turn and count towards an hourly share of
  their own (`<team id>:rosters`).
- **The session is checked before any account upload is read.** Hono reads a body without a stated length to its end first.

Apps:

- **The web editor never changes vault.** An item is only the one in the space its link names; one that goes while it is
  open says "Item not found". It fell back to any space with that id, so a planted one in a team got what was typed.
- **Android:** the clipboard's 30 s go by the time since the phone started, and "Open" only opens the first address.
  **Extension:** the minute alarm clears the clipboard when the clock was set back.

## Security review changes, 2026-12-23, apps

- **Auto-lock no longer trusts the computer's or phone's clock alone.** Setting the clock back (or a wrong clock being put
  right) put the lock off, for hours if it moved that far. Android now measures with the time since boot, sleep included,
  which can't be set (`elapsedRealtime` in the local `vault-keystore` module). The web app adds up, at every check, the
  most either the clock or the browser's own timer moved. The extension, whose background stops and starts, keeps a
  deadline in clock time: it looks every minute, and locks when the clock went back more than 30 seconds since the
  last look. The 14 days before Android asks for the master password again still run on the phone's clock.
- **A team's CSV export also defuses formulas inside a value.** Excel splits a CSV on `;` in many countries. A `;`, tab or
  line break inside a value then starts a cell, whatever the quotes, so a formula after it gets a `'` too. The price: a
  line in the notes that starts with `-` gets one as well. One's own export is still written exactly as stored.

- **"Listed with other keys" stays until it is put right.** For a member without a check for the team, the next sync
  cleared the warning. Now only a newer member list with the user's own keys does; a server showing no lists doesn't.

## Security review changes, 2026-12-23, older copies and the extension

- **A vault or team the server hides keeps its save counts here.** Leaving it out of one list made the device drop its
  copy, and once the user took it back nothing could tell an older save in it. The counts now wait on the device
  (`CachedTeams.droppedCounts`) until it is open here again; an older save then gets the warning `older_copy_returned`.
  Only counts stay. A personal vault hidden while the device is locked keeps its ciphertext, as the counts can't be read
  then. One the user leaves or deletes keeps nothing. *Residual:* a team hidden while this device is locked or has it
  closed is not compared; edits in a hidden vault that weren't synced yet are lost.
- **A refused save the user discarded can't pass for the current one.** The next save had the same count, so a server
  could serve the discarded one in its place. Saves now count above discarded ones (`CachedVault.discarded`).
- **A folder in a "conflict" answer is compared too.** A rename answered with an older name, in the trash, was taken as it
  was. The device now keeps its own name and says the server sent an older copy.
- **An item the server calls moved must have the same content in the team.** Its id and save count were enough, and a
  team member chooses both: together with the server they could make a personal item disappear without a notice. The
  personal copy now goes only when the team's has the same content (a move leaves the password history behind). Else it
  stays and the sync status says so (`moved_changed`). *Residual:* a real move that was edited before or after it, while
  this device hadn't synced, also leaves the old personal copy here; the user can delete it.
- **The extension locks before it answers.** Its reads (`state`, `items`, `folders`, `pendingCount`, `regions`) skipped the
  deadline check, so just after a sleep a popup could show items before the late alarm locked. They now check it too,
  without counting as activity.

## Security review changes, 2026-12-23, server

- **Tokens copied from the device that changes the password.** A password change, 2FA going on or off and an account-key
  change signed out every *other* session, so a copy of this device's own tokens kept working. The session now has a
  token generation (`sessions.token_gen`, in the access token as `gen`) that such a change raises: access tokens from
  before it are refused at once. The app refreshes right after the change, so a copied refresh token is a replaced one:
  refused, and taken as theft after the 10-second grace. If the copy is refreshed first, in that moment, the
  device's own next refresh after the grace signs that session out. Tokens from before this version count as generation 0.
- **The team list counts towards the sync limits.** `GET /api/teams` and the personal sync carry each team's admin notes
  and signed member list, up to 30 MB, and nothing limited them. Both are now charged for that list before it is built,
  1 GiB an hour per account in a share of its own, and `GET /api/teams` takes a sync turn (four at once).
- **A trickle can't hold a key-change upload's place.** The pace was only checked after half a second of silence, so an
  upload sending tiny pieces kept its reservation for the full minute. It is now checked after every piece.
- **A few networks taking turns can't hold the email-wide sign-in lock.** Each network's own count started over after 24
  quiet hours, the email-wide one never did while some try came in every day: six IPv4 addresses, or three IPv6 sites,
  could keep an owner out of every network they hadn't signed in from. The email-wide counter now runs per week, and a
  network adds at most 5 tries to it in that week (an IPv6 site 15; `login_email_shares`). Reaching the lock takes ten
  addresses, or four sites; holding it all week takes dozens. *Residual:* up to nine addresses that stay below it can
  each go on guessing at their own pace, about one try an hour.
- **A member can't use up the others' sync limit.** Deleting a folder, or trashing and restoring an item, is a small request
  that makes every member fetch those rows again. The rows an account's writes to a team touch now count towards 256 MiB an
  hour per account and team; over it the write is refused (429) and nothing changes. An answer of up to 1 MiB also still
  goes when a member's hour is used up, from a reserve of 64 MiB. *Residual:* several members together can still do it.
- **Confirming a member and giving access back** also check, before the member's user row is locked, that they are in
  that team. Being an admin was enough, and anyone is one of a team they make.
- **No proxy named in production means no visitor's address is known**, also without a `CF-Connecting-IP` header. The
  peer's own address was used then: behind another proxy that one address stood for everyone.

## Security review changes, 2026-12-22, fifth round

- **A dropped row keeps its save count.** A server could take a row away first (trashed, then left out of a purge reset;
  or "not found") and serve an older save of it afterwards: the device had nothing left to compare it with, and said
  nothing. The cache now keeps the save count of every item and folder the server took away (`dropped`; only the count,
  the ciphertext goes once the count is read). An older save that comes back is shown, since a restored backup does this
  too, with the warning `older_copy_returned`, which stays, also after a lock or restart, until the user saves it again
  (above the dropped count) or deletes it.
- **...also when it was trashed, and across an account-key change** *(security review 2026-12-23)*. A purge reset could
  serve a trashed row live again as an older save at its original, lower revision: that was neither compared nor sent
  again. Its count is now kept like that of a dropped row, so the older save is told. An account-key change empties a
  device's cache; the counts of everything in it are read with the old key and kept (`moveCacheToNewKey`), so a device
  that held newer saves than the one that made the change says so. Without the old key they can't be read, and the
  notice after the key change says that. Rows dropped several times while locked all keep their ciphertext until read.
- **These warnings are said apart from sync errors** *(security review 2026-12-23)*. `VaultStatus.warning` holds them,
  so a server can't hide one behind a failing sync. All three apps show it as text with the vault's name, for every
  vault, whichever one is shown.
- **Confirming a member and giving access back** check that the caller is an admin before the member's user row is locked.
- **`TRUSTED_PROXIES` left empty in production** now means nobody's `CF-Connecting-IP` is believed; it was everybody's.

## Security review changes, 2026-12-22, third round

- **A refused save doesn't make the device forget its copy.** When a save in My vault was answered with a conflict that
  named no server copy, or with "not found", the edit was kept as a conflict copy but the held original was dropped, so
  an older copy served next came in without a notice. The held copy now stays until the next pull, which
  compares it as usual: an older one is refused (`rolled_back`) and the held one is sent again.

## Security review changes, 2026-12-22, second round

- **The rollback check can't be skipped.** A served copy this device couldn't read, or a lock during the pull, let an
  older copy in unseen. In My vault an unreadable copy now counts as older: the held one stays and is sent again
  (`rolled_back`). In a team or extra vault the held copy stays, with the notice `unreadable_copy`, until the vault opens
  under another key version. A copy that couldn't be checked because the vault was locked is not taken; the next unlock
  downloads everything again and checks it. A copy is also compared when only its wrapped item key differs.

## Security review changes, eighth round (2026-12-15)

- **A save answered at a lower revision isn't taken.** The server could echo this device's own content at a revision
  below the one it held: the save was dropped and the older copy stayed with nothing newer to compare it with. An
  answer (normal or through a 409) must now be at least the revision held and above the one the save was built on;
  otherwise the save stays queued, the sync stops with `rolled_back`, and it is sent again on the next sync.
- **Folder answers are checked like item answers.** A rename, trash or restore answered with another id, name or
  parent keeps this device's copy and fetches everything on the next pull.
- **An account-key change refuses an older save.** Held rows carry their save count, trashed rows included; a served
  copy with a lower count (or none) at a newer revision stops the change (`rotation_refused`). Before, the older
  copy was re-encrypted and became the only one.
- **A rename that wins a conflict counts above the copy it overwrites**, so a device that renamed more often no longer
  takes it for an older one and sends its own name back.
- **Save counts stop at 2^52.** A higher count (written by a team member) counts as none: it can't make a copy that
  always wins, nor make the next save fail.
- **Sign-out shows the vault locked at once** on web and phone too (the extension did since the seventh round), while
  the server is told. On the web, a failed logout no longer stops the cleanup of a failed sign-in (the refresh token
  goes); a sign-out during the last step of an unlock wins; a sign-in as someone else in another tab closes this one.
  The extension drops the key in session storage before the lock deadline, and clears the clipboard last, waiting at
  most 2 s.
- **Account-key changes.** Another session's change holds the account only while that session is live (not signed
  out, not expired), and a session that starts again keeps its first start time. Only the session that started a
  change can add rows to it or commit it.
- **"Someone is trying your 2FA code" is mailed once** per run of guesses (when they first reach the lock), not on
  every later lock.

## Security review changes, ninth round (2026-12-15)

- **A restored server no longer stalls a device.** The eighth round's check refused an answer below a save's base
  revision plus one. A trash or restore queued before the server was restored from a backup kept a base the server no
  longer had, so every reply was refused and the device never pushed or pulled again. A trash or restore sends no base,
  so only the held copy sets the lowest answer now, and a refused answer (`rolled_back`) still lets the pull run, so a
  restore is seen as one.
- **Save counts start again instead of stopping at the top.** A team member could write a count of exactly 2^52;
  every later save then had the same count and a server could swap them unnoticed. A count at or above 2^52 is no
  count, and a save that would reach it counts from 1 again. *Accepted:* after such a restart, a copy from before it
  with a higher count looks newer until the new saves pass it; a member can edit team items anyway.
- **Web recovery has a time limit.** After the recovery key is entered, the account key waits for the new master
  password at most 5 minutes (as a sign-in's 2FA step); then it is wiped and the recovery key is asked again. A wrong
  recovery key is cleared from the form too.
- **A key change can't be held for good.** The same session starting its account-key change again keeps its first start
  also once its hold is over, so starting again just after each expiry holds nothing. The "running on another device"
  answer says to sign out the other devices if it isn't the user's.
- **Syncs are limited by what they carry.** The eighth round counted full syncs by a flag: `since=1` or a made-up
  epoch got everything uncounted, and the count came after the answer was built. Now each sync is charged, before it is
  built, the bytes it will carry, out of 1 GiB an hour per account and space (`SYNC_BYTES_PER_HOUR`); four at once per
  account as before. Per space: a team admin who keeps emptying the trash (each purge makes members' next team sync a
  reset) uses up that team's syncs only. Emptying a team's trash is limited to 20 an hour per account.
- **A deleted account's email leaves team logs after 90 days**, and at once from the log of a team that is gone.

## Security review changes, 2026-12-22

- **Pre-login answers unknown emails with shipped KDF settings only.** It gave the settings most accounts have, and
  anyone could confirm enough accounts on settings of their own to choose that answer and make every ordinary account
  stand out. Only the settings the apps have shipped count now (`SHIPPED_KDFS` in the server's `config.ts`): a release
  that changes `DEFAULT_KDF` must add the old one there.
- **An IPv6 site (/48) has its own sign-in lock** (15 tries per email), next to the one per /64. And a network counts
  towards the email-wide lock only up to its own lock: one that tries again after every lock no longer reaches it.
- **An unconfirmed 2FA setup ends with the password.** A password change, a recovery and an account-key change drop it,
  and a setup whose password check was overtaken by one of them isn't stored.
- **The web app has a new API client for every sign-in**, as the extension does: a late answer for the user before can't
  store their tokens as the next user's, or send their request again as the next user.

## Security review changes, 2026-12-23, third round

From the audit in `docs/audits/2026-12-23-security-audit.md`; the codes are its findings.

Vault data:

- **Trashing or restoring from a device that is behind (M1).** When the answer holds other content than the device has,
  the device takes only the trash state, keeps its row at the old revision and does a full pull, so its queued edits
  conflict as usual and become conflict copies.
- **A save count planted near the maximum no longer wins from later saves (M4).** Counts start again at 1 after the top, so
  the nearest way round decides which is later (`laterCount`, `latestCount`). *Residual:* a device that is offline while
  a count wraps around can't tell which save is later.
- **Two saves with the same count give one conflict copy, not one per device (L1).** The copy's id comes from the item and
  its content, so every device makes the same one.

Team trust:

- **Member lists only hold lower-case ids (M2).** A list with another spelling is refused, such an entry can't sign, and
  the next list leaves it out.
- **A check with an admin is judged by the team's list, not by the clocks (M3).** Confirming a member looks at the current
  list again just before it is sent (L2).
- **A stale confirmation gives a warning (L3).** The member sees `never_opened` when they check with that admin.
  *Residual:* a server can still deliver an old confirmation after a new invite. Closing that needs a protocol change.
- **A server that keeps withholding a team's lists is reported (L4)** after two such answers in a row.
- **A removal another admin finished is no longer owed (L5),** and the person's return is still reported.

Server:

- **Host names of allowed networks are looked up outside transactions (M6).** A check that meets an unknown name rolls
  back, looks it up with no database connection held, and runs again.
- **Uploads are limited per session, per account and in memory (M7),** and one that is too slow ends with 408. A body
  without a stated length isn't refused, since a proxy may drop the header: it reserves the largest size allowed.
- **A request held open over a sign-out no longer goes through (L18):** the session is checked again as the last step of
  the transaction. Deadlocks are tried again (L19).
- **`previous` is required when saving the allowed networks (L10).** The form can't be used before the list has loaded.

Apps:

- **An export belongs to one vault (M5).** If that vault can't be exported any more, the export stops and the passwords are
  cleared. The button, the message and a team's file name say which vault it is. Leaving the page or 15 seconds without
  an answer ends a plain export (L6).
- **Late answers only touch the user who asked (L7):** a password change, an account deletion, "Revoke".
- **Sign-out and "Revoke" count every change that isn't on the server,** in every vault, refused ones included (L8, L15).
  The extension shows the refused ones.
- **Folders are walked without recursion and drawn at most 50 levels deep (L9),** in all three apps; deeper ones are
  listed at that level. The web app has an error screen from which the vault can still be locked.
- **A recovery left before the new key was saved is said at the next sign-in (L11).** The mark is stored by email address
  before the request is sent.
- **A link to a team that is gone says so (L12)** and shows My vault. An item can't move to a team while it has unsaved
  edits (L13).
- **The extension's lock and clipboard timers don't follow the clock (L14).** Chrome's alarms do, so the offscreen document
  counts, with the alarms as the fallback. Firefox has no such document and only uses its alarms.
- **Android:** no activity has a task affinity (L16), and folders are found by vault and id (L17).

## Security review changes, 2026-12-23, fourth round: server

From the audit in `docs/audits/2026-12-23-security-audit-4.md`; the codes are its findings. This replaces what the third
round says about reserving a body's stated length.

- **Uploads count what has arrived, not what a request says will come (M1).** A few accounts that only stated a length kept
  everybody else from changing a password or signing out a device. An upload takes its place at its first byte, and a
  request without a body takes none. When the memory for them (64 MiB) is full, the account holding the most is cut off, so
  a small request still goes in. *Residual:* someone with a copy of a session's own token can still take that session's
  four places; signing out, or another session, works.
- **The sign-in, sign-up and recovery routes read bodies the same way (L15):** 32 at once per network and 16 MiB in all.
- **Item saves and the other signed-in routes read bodies the same way** (vault, teams, invites, feedback): 32 at once per
  session, 96 per account, and 64 MiB in all for these routes together, of which one account gets at most a quarter: what
  has arrived and is being handled can't be cut off any more. They used Hono's limit, which caps one body but not
  how many. A slow one has the full 60 s, whatever its size. A refused save (429) stays queued in the app and goes
  with a later sync.
- **Every write without a password ends with the session check (L13),** through one helper (`signedInTx`): feedback, the
  operator's answers, declining an invite and recording an export were missing.
- **Account changes are limited per session, 30 an hour, and per account, 90 (L14).** A stolen session no longer uses up the
  owner's.

## Security review changes, 2026-12-24, fourth round: vault data

- **The server says when a team's key changed (M2).** A `409 conflict` on a team write names the team's `keyVersion`, and
  a client only waits for a new key when that differs from the one it wrote under. A row it can't open no longer means
  that: any member can write one, and it stopped everything a colleague saved. Only for a server that names no version is
  it still judged the old way.
- **A conflict copy whose id is taken gets a random one (M2).** The id follows from the item, so a member can put something
  unreadable there first, or take it in a vault of their own.
- **Save counts are compared as plain numbers, except near the top (M3).** This replaces "the nearest way round" of the third
  round. Only a count below 2^20 comes after one within 2^20 of the top. After the top, counts go on at 2^19 instead of 1,
  so an offline device's honest count stays below them. A count that rises by more than 2^20 at once is taken, with the
  warning `count_jumped`. *Residual:* a member who writes several such counts while a device that holds one of them is
  offline can still have that device take a later save for an older one.
- **Trashing or restoring a folder on a device that is behind takes only the trash state (L1),** as for items.

## Security review changes, 2026-12-24, fourth round: which vault

- **A team is always shown as "Team: X" (M4),** through `vaultLabel`, because its admin can name it "My vault". Rows carry
  the label already, so a screen can't forget it. Editing an item says which vault it is in, and for a team that everyone
  in it can see it.
- **The extension suggests the user's own items before those of teams (M4),** also when a team's item matches the address
  more exactly: the match rule and the star of a team's item are set by its members.
- **Signing out counts the unsynced changes of every space on the device (L7),** also of a team that is closed there
  (`unsyncedCount`).
- **An import and a new item stay with the vault they started in (L8).** When it goes, the import stops and a new item can't
  be saved; one that comes back takes nothing over. The import button and the result name the vault.

## Security review changes, 2026-12-24: review of the fourth-round fixes

- **Save counts have an "unclear" order (`countOrder`).** This replaces the M3 rule of the fourth round, which a count planted
  just below its boundary still got past: any rule that lets counts start again has such an edge. Counts from 2^20 on, which
  no app reaches by itself, are always above ordinary ones, and start again at 2^20 after the top. Where either of two
  counts can be the later one (among those, or next to one near the top), the served save goes in and the held one stays as
  a conflict copy, with a warning. Nothing is sent back over it. An ordinary lower count is still an older save, and refused.
  *Residual:* for an item with such a count, a server can show an older save again; the newer one is then in the copy. A
  folder gets no copy, only the warning.
- **Warnings, the export page, the import hint and the move target say "Team: X" too.**
- **An item made from a link to a team that is gone opens in My vault once saved.**

## Security review changes, 2026-12-24, fourth round: removals and the web session

- **An owed removal remembers the signed list it was made from (L2, L3),** `CachedTeams.removedMembers[].marks`. Only a
  departure in a later list finishes it. After a restart a device starts at the list the account verified last: when it
  missed lists and the team's key changed since, it can't tell whether the person left and was let back in. It then warns the
  admin (`REMOVED_MEMBER_BACK`) instead of removing them. *Residual:* a removal remembered by an older version has no such
  mark until the next list is taken.
- **Only the latest sign-in of a web tab opens anything (L9).** Leaving the sign-in page, or starting another sign-in, ends
  the one under way, and its server session with it. A sign-out that waits for the server leaves whoever signed in
  meanwhile alone.
- **A re-encryption that changed nothing puts the warning about an earlier unsaved recovery key back (L10).**
- **Signing out during a re-encryption leaves no account record or cache (L11):** what it still wrote is removed again.

## Security review changes, 2026-12-24, fourth round: team trust

- **An id under another spelling is refused when it is new (L4).** `confirm` stops before the check, and `nextRoster` only
  leaves out such entries when the list before already held them.
- **Such an entry in an older list no longer counts (L5):** not when a new member's starting list or an admin's own
  hand-over is compared with the list before, not as an admin who can sign, and not as this user's own entry
  (`listedEntry`).
- **A check stops when what the account holds about the team changed while it ran (L6),** `CHECK_OVERTAKEN`: nothing is
  kept and the user starts again. This replaces the third round's guess at which of two checks was meant. A second device
  whose check was overtaken by the first one gets the team from the space list, without a check of its own.

## Security review changes, 2026-12-24, fourth round: slow input, the PostgreSQL upgrade and Android transfers

- **Input from someone else can't freeze the tab (L12).** Trailing characters are removed with a loop (`withoutTrailing`)
  instead of a regular expression that starts again at each one: base64 in imports, and the path of an item's web address.
  The CSV export works out each folder's path once and writes at most 1,000 characters of it: "…/" and the folders nearest
  to the item.
- **`docker/pg-upgrade.sh` runs both databases without a network (L16),** the new one with a random password.
- **Android data extraction rules (L17),** `plugins/with-no-transfer`: all app data is left out of cloud backups and
  phone-to-phone transfers, next to `allowBackup="false"`.

## Security review changes, 2026-12-24, fourth round: updates, restores and the extension's sign-in

- **`docker/update.sh` only installs code whose tests passed.** It asks GitHub for the results of the CI jobs `check` and `e2e` of
  the commit. No result, a failed one or no answer stops the update; a running one is left for the next run.
  `--skip-ci-check` is for updates by hand. *Residual:* tags aren't signed, so whoever can push to the repository can still
  release.
- **The restore steps start the app only when every step worked,** and look for the dump before the database is dropped.
- **"Start over" in the extension's 2FA step holds while a code is on its way (L9):** the late answer opens nothing, and its
  server session ends. The Android app doesn't offer it then. In both apps sign-ins run one after the other, so a late one
  can't take another user's place.
- **The check with an admin also proves how new the team's list is (L6):** the admin's code is tied to the newest member list on
  their device (signed rosters design §5.4). A server that hides from a second device that its user was removed and invited
  again can't put it back on the old team key any more, whenever the space list arrives. A check on two devices still works.
  *Versions:* update the server first. A new app of the admin stops on an older server; an older app of the member is told to
  update (426). While the admin's app is an older one, the check works as before, without this protection. *(Not since the
  fifth round: the member's app refuses the check until the admin's is updated.)*
  *Residual:* a server that also shows the admin's own device only lists from before the member first joined.

## Security review changes, 2026-12-24, fifth round: login and teams

Report: `docs/audits/2026-12-24-security-audit-5.md`.

Sign-in and sessions:

- **Signing out of a locked extension ends the session at the server.** The refresh token is sealed then, so the request never
  went out. Sign-in and refresh now also give a sign-out token (`makeSignOutToken`: the session id and an HMAC under a key
  from `JWT_SECRET`), which `POST /api/auth/end-session` takes without a sign-in and which can do nothing else, so the
  extension keeps it in the clear. When the server doesn't confirm a sign-out, the sign-in screen says so and points to the
  device list in the web app. *Residual:* whoever reads the browser profile can sign that session out.
- **The limits on re-encrypting, team key changes, notes, renames, confirms, role changes and emptying a team's trash are per
  session,** with three times as much for the account (`sessionRateLimit`), as account changes had since the fourth round. One
  stolen session used up the owner's.
- **A sign-out in another tab removes what this tab was still writing** (`signedOutElsewhere`): a re-encryption or a save that
  was under way could put the account record or a vault back.

Teams:

- **Every check that opens a team is tied to its newest member list** (signed member lists design, §5.4). A server working with
  a removed member could have an honest check open the team on its old key. A server that doesn't say which list the
  admin's code is tied to is refused.
- **A key change gives the new key only to who is in the new list.** An entry under another spelling of an id, from before
  0.1.32, stops it (`MEMBER_KEY_MISMATCH`) until an admin removes that person.
- **A team's key links** come in pages of 1000, take a sync turn and have an hourly share of their own (`<team id>:links`).
  Apps from before this read only the first page.

Apps:

- **The extension names the vault of every row when the chosen team is gone,** as it lists all vaults then.
- **"Open website" in the web list is now "Open <host>",** and is only there when the row shows that host.
- **Half a character in a 2FA label or issuer** is written as U+FFFD; it stopped a team's CSV export and Android's edit screen.

## Security review changes, 2026-12-24, sixth round: login and teams

Sign-in and sessions:

- **The bytes an account may sync are per session,** with three times as much for the account (`syncGate.spend`), for every
  space, the team list, member lists and key links. One stolen session used up the owner's, also for an hour after it was signed
  out, and re-encrypting starts with a full sync. *Residual:* three stolen sessions together still can.
- **`/api/auth/*` only takes JSON** (`jsonOnly`, 415 before anything is counted), except signing out, which has no body and needs
  a sign-in. Another website could have a visitor's browser send wrong sign-ins and recoveries from the visitor's own network,
  which locked them out there.
- **A sign-in in the web app ends the sessions this browser held before,** with the sign-out token it now stores next to the
  refresh token. Signing in from two tabs left one session open that no sign-out ended.
- **The web and Android apps say so when the server doesn't confirm a sign-out,** as the extension does.

Teams:

- **The admin's code of "Check with" is tied to the newest member list itself,** its number and hash (signed member lists design,
  §5.4). A removed admin working with the server could add lists of their own until the number was the same. *Versions:* both
  people need the new app; with an older one on one side the digits never match.
- **A conflict copy only names an item id.** Anything else in `vault:conflictOf` stopped the web app's list for the whole team.
- **An import into a team leaves earlier passwords out,** as a move does, and the preview says so. A vault of one's own keeps them.
- **The Android folder menu says which folders are a team's.**

## Security review changes, 2026-12-25, seventh round: login and teams

Report: `docs/audits/2026-12-25-security-audit-7.md`.

Sign-in and sessions:

- **Ending a newer session takes the password.** `DELETE /api/account/sessions/:id` ends this session or an older one, and answers
  `403 password_required` for a newer one; `POST /api/account/sessions/:id/revoke` ends any, with the password and the 2FA code when
  on. A stolen session could end every session its owner started.
- **10 wrong passwords or codes end the session** that sent them (`SESSION_WRONG_SECRETS`), whatever network they came from, and the
  owner is mailed. The email-wide count doesn't apply to signed-in requests, as it would lock the owner out.
- **The device name is one plain line,** and a network is only remembered in the transaction that stores the session. A sign-in
  that failed in between made the network a known one, and the next one sent no mail.
- **The trash of My vault can be emptied** (`POST /api/account/empty-trash`, with the password). The app names the rows its key
  doesn't open, not those of a newer app, to go along. The trash counts towards the vault's limits.
- **An account that is closed writes nothing** (`AccountStorage`). Signing out waits for writes under way (`VaultAccount.written`) before
  it clears the device. An answer that came late put the team record back, or an older one over a newer.
- **An extension that locks during a sync stays locked.** Without a token to send, the server refused nothing. Another server
  never gets a token of the one before, and a sign-in ends the session this browser had, as in the web app.
- **Web: a sign-out only ends its own session.** The stored sign-out token says which session the tokens are of, as it stays the
  same for as long as one lives. A sign-in in another tab meanwhile, of this user or another one, keeps its tokens and its data.
- **Web: a sign-in stops when another tab signs out,** and what it had written goes.

Teams:

- **Every team write takes the account's turn for writes** (`inWriteTurn`), and so do the account's keys and space list. Requests that
  waited for one row held a database connection each.
- **What a session's writes may make a team fetch is per session,** with three times as much for the account, and so is the pause after a
  refused one. *Residual:* three stolen sessions together still can.
- **At most 32 levels in an item** (`MAX_PAYLOAD_DEPTH`). Deeper is unreadable, as other malformed items are, and can't be saved or
  imported. One row that can't be compared no longer stops the pull of the others.
- **The last active admin can delete the team from any network,** with the password and the 2FA code when on. Another admin could
  allow only an address of their own and leave.
- **A suspended member who changes their own key** no longer raises the team's revision, which refused the key change that removes them.
- **A list whose signer isn't in it, who checks with whom, and removing an admin at their hand-over:** signed member lists design, §5.4.

Apps:

- **No "Open" for an address that hides its host** (`hidesHost`), in the extension and on Android, and the host it opens is shown below the
  buttons.
- **Android always says which folders are a team's,** also on the closed button and read aloud.

## Security review changes, 2026-12-25, eighth round: login and teams

Report: `docs/audits/2026-12-25-security-audit-8.md`. Migration `0029`.

Sign-in and sessions:

- **One change of an account at a time** (`inChangeTurn`): password, recovery, 2FA, ending sessions, emptying the trash, deleting the
  account, the commit of a key change and the sign-in itself. They lock the user's row, and waiting for it held a database connection
  each. Argon2 runs before the turn. It isn't the turn for writes, which a session without the password could fill, and the two never
  nest.
- **"New sign-in" mails.** `users.signed_in_before` says whether it is the first; the activity log is only kept for a year. A session
  remembers its network (`network_hash`), and ending it from another one, or a password or key change, marks that network
  (`login_known_networks.mail_again`): the next sign-in there is mailed. It stays exempt from the email-wide lock, or this could keep
  the owner out.
- **A weekly total of tries per email** (`LockKeys.total`), next to the email-wide count, that a sign-in doesn't start over. From 50
  on, a network that used up its own share gets one try per 24 hours of rest. One that didn't is never refused by it, so an outsider
  can't use it against the owner's new network. *Residual:* an owner who typed five wrong passwords there falls under it.
- **The right password without the right 2FA code** is logged (`login_code_missing`). Every five minutes the server looks for ones older
  than 15 minutes, from a network the owner doesn't use, that no sign-in followed, and mails at most once a day.
- **A failed or cancelled sign-in removes what it wrote** when the device held nothing of that user (`nothingHeld`). Otherwise all of it
  stays, queued changes included.
- **Android forgets the former server's tokens** at a change of server, keeps the sign-out token, and ends the session before at a sign-in.
- **Web: a sign-out also ends the session whose tokens it removes,** and waits for an unlock under way.

Stolen sessions:

- **Changes to a team are signed** (`X-Team-Signature`, `signTeamChange`): key change, confirm, re-confirm, role, name, notes, allowed networks
  and emptying the trash. The Ed25519 signature is over a fixed label, the user, method, path, and the hashes of the access token and
  the body, so a copied request ends with its token. The first valid one sets `users.signs_team_changes`; from then on an unsigned one
  gets `426 upgrade_required` and a wrong one `403 signature_invalid`. The app sends that first one at its first sync
  (`POST /api/account/signs-team-changes`). A signed key change may replace lists the caller's own account added
  (`replaceOwnRosters`), which is how an admin's app gets past a junk one.
- **Earlier space lists are kept:** see the fresh-device rollback design. `acceptOwnVault` opens a vault only the user is in when its list is
  lost, only after they say it is theirs: the server could have made it up.
- **Teams that don't open** (`teamsThatDontOpen`) are listed with Delete or Leave, only when the sealed key is there and fails.
- **Emptying the trash names the revision the device saw** (`revision`); rows changed after it stay.

Teams and items:

- **Rows of a team that no key opens** can be named by an admin when emptying its trash, with the password and the team's current key
  version. Only a device that trusts the team, on that key and just synced, names any.
- **An admin can hold a team's writes** (`POST /api/teams/:id/hold-writes`, always signed) after a second refused key change: 30 seconds, more
  for a big team, a minute's gap after it, 12 an hour. Others get `429 rate_limited`, which every app retries.
- **Who checks, replaced lists and removing an admin:** signed member lists design, §5.4 and §8.
- **At most 8 KB of unknown fields in an item** (`MAX_UNKNOWN_BYTES`), at their written size, the smallest first, the same on reading and
  writing. A save that doesn't fit is refused at once (`item_too_large`), after leaving out the largest old passwords if that helps.
- **The extension's list holds no secrets** and at most 10,000 rows, the user's own first. `item` fetches one in full.
- **An address that hides its host never matches a site** (`hidesHost`, now in `core`), nor does one with letters outside ASCII. Android shows and
  opens such a host as `xn--`.

## Security review changes, 2026-12-25, ninth round: login and teams

Report: `docs/audits/2026-12-25-security-audit-9.md`. Migration `0030`.

Sign-in and sessions:

- **A signing key that isn't the user's no longer locks them out.** A session can store one while the account has none. A device
  that never had a signing key of the account opens the vault without one (`signKeyNotOurs`); it signs nothing, and trusts nothing
  because of it. A device that had one still refuses the vault. The owner replaces it in the web app under Settings > Security
  (`POST /api/account/sign-key`), with the password and the 2FA code. That signs every other session out and mails the owner. The
  request names the key it replaces, so it never replaces a newer one.
- **Sign-ups of one address wait their turn in memory** (`inSignupTurn`), and one for an address with an account no longer locks that
  account's row. Marking an account as signing its team changes takes the turn for writes, so `teamSignature` must not run inside one.
- **Known networks belong to an account** (`login_known_networks.user_id`). A password, 2FA or key change marks all of them but the
  current one, whether or not a session from there still exists.
- **The right secret without the 2FA code is logged everywhere.** At `/recover` as a started recovery, mailed at most once a day unless the
  first step already was. Behind a session like at sign-in (`login_code_missing`), and not mailed when the code followed from there.
- **API answers carry `Cache-Control: no-store`,** unless they set their own (`/api/regions`).
- **A sign-out never waits for a sync.** It closes the vault, which writes nothing more, clears the device, and only then waits up to
  two seconds for an unlock it ended, after which it clears again. In the web app nothing can be unlocked meanwhile.
- **Accepted limit: the email-wide lock.** Someone who locks an address on purpose can see afterwards whether it has an account, or that
  its owner just signed in: a sign-in starts the count over, and networks the owner uses are exempt. Without those two an outsider
  could keep the owner out, which is worse. It takes at least 50 wrong tries from ten networks each time.

Stolen sessions:

- **Stopping someone's access, giving it back, removing someone and leaving are signed too,** once the account signs.
- **Earlier space lists are kept per session that wrote them** (`written_by`): see the fresh-device rollback design.
- **A key change upload is one at a time per session,** three per account.

Teams and items:

- **What changes nothing no longer raises a team's revision,** and an account-key change that would touch a team whose writes are held
  gets `429 rate_limited` and changes nothing.
- **A team closed at a replaced list stays closed** when the server leaves it out of a list and brings it back (`droppedForks`).
- **A vault taken back by hand gets a new key at once** (`acceptOwnVault` sets `vault-rekey:`).
- **A percent-encoded host hides its host** (`hidesHost`): it never matches a site and gets no link.

## Security review changes, 2026-12-26, tenth round: Vault and Teams

Report: `docs/audits/2026-12-26-security-audit-10.md`. Migration `0031`.

Trust in keys:

- **A signing key that isn't the user's is nobody's here** (changes the ninth round's `signKeyNotOurs`). Only a key this device opened with the
  account key counts as its own when it checks a member list; until then it has none. A device that had one compares it at sign-in as
  well as at unlock (`assertSignKeyOurs`). All three apps say not to save anything in a team before the key is replaced.
- **A key nothing can be sealed to is refused** (`canSealTo`): by the server at sign-up, at `PUT /account/keys` and at an account-key change, by the
  apps when a member is confirmed or re-confirmed. A key change that still meets one names the member (`member_key_unusable`).
- **A key change names only members the server can remove** (`sentRemovals`). The next signed list leaves out the others as well, so made-up entries
  go. A list with such entries isn't refused: that would close the team for everybody else.

My vault:

- **Moving an item to a team is signed** like the other team changes.
- **Items the server calls moved, while no team of the user has them, wait to be sent again** (`strays`). They count as unsent, survive a full
  sync, and are saved under a new id at the pull after the one that said so.
- **An answer that names an id twice is refused** (`repeated_id`), also before an account-key change. What a device decrypted belongs to the item key and
  the payload together.
- **My vault has a team's hourly limit on what writes make the server store again** (`RESENT_BYTES_PER_HOUR`).
- **Moves are kept for 30 days, and 10,000 for each account at most.** A device that last synced before the ones that went does a full sync. They count
  towards the sync limit.

Server:

- **A hold on a team's writes belongs to one session** (`teams.writes_held_session`). Another session of the same admin waits too, but may land a key change, which
  is signed. Joining and leaving wait as well.
- **Reporting an export and opening a member's key check take the turn for writes.** Indexes on `items.folder_id` and `folders.parent_id` keep emptying the trash short.
- **`GET /account/sessions` answers 100 devices at a time,** this one first (`?before=<id>`, `more`), and counts like a sync.

Extension:

- **A page a site isolates with a sandbox header isn't filled:** its address is the site's, but its own origin is `null`.

Accepted limit: the server keeps no earlier version of an item, so junk saved over one is only repaired by a device that still has it.

## Security review changes, 2026-12-26, eleventh round: Vault and Teams

Report: `docs/audits/2026-12-26-security-audit-11.md`. No migration. Findings 4 to 10 of it are open.

- **Junk saved over an item is repaired in teams and extra vaults too.** `GET /teams/:id/sync` names the `keyVersion` its rows are under, read together with
  them. A row under the key a device holds, which that key doesn't open, is junk: the held copy is sent again (`judge`, `sameKey`). Under another version, or
  when an older server names none, the held copy only stays (`unreadable_copy`), as it may be a newer row under a key still to come.
- **A trashed item is repaired as well** (changes the note at `sendAgain`): restored, saved and trashed again, as the server takes no save of a trashed one. A trash or restore
  the user queued decides where it ends up.
- **Good copies survive a key change made elsewhere.** The items a device held before an account-key change go along, sealed under the new key, until its next sync
  (`CachedVault.former`); in a team, those its older team keys open. Where the server then has a row the current key doesn't open, the held copy becomes a refused write
  (`recoverFormer`, `OLDER_KEY_COPY_MESSAGE`). It is never sent without the user: whoever had the older key could have made it.
- **An item may come back bigger from a team's key change** (changes the ninth round's rule). More than `ROTATE_ITEM_SLACK` is charged to the admin like a save
  (`TEAM_QUOTA_PER_USER`), and the item becomes theirs to count. Refusing it let a member with short junk keep the key from changing.
- **Deleting a folder counts its subfolders before the work,** and all teams and extra vaults of an account (since the twelfth round not My vault) share `WRITTEN_BYTES_PER_HOUR` on top of the limit for each.

Accepted limit, as before: the server keeps no earlier version of an item, so junk is only repaired by a device that still has the item.

## Security audit changes, 2026-12-27, twelfth round: Vault and Teams

Report: `docs/audits/2026-12-27-security-audit-12.md`. Migration `0032` (one nullable column, `items.reserved_size`). Findings 4 to 10 of the eleventh round
(`docs/audits/2026-12-26-security-audit-11.md`) were fixed with it.

- **Team changes without a body are signed too,** over an empty text: leaving, removing someone who isn't confirmed, and giving access back were refused.
- **After a key change a held copy that isn't older than the server's isn't dropped** (`recoverFormer`): a later save, another one with the same count, or one whose
  password the server's never had, becomes a refused write (`NEWER_KEY_COPY_MESSAGE`). The device that changed the key may have put an older copy over junk.
- **A save that goes for a later one which never had its password stays as a conflict copy** (`missesPassword`, `overruledCopies`), whether it is the one served or the one held:
  one of the two was made on an older copy that was put over junk. Its id follows from the row, so every device makes the same one. For a held one only while the
  other's history isn't full (`missesHeld`): a device that was off for more than ten changes would make a copy each time.
- **`OLD_PASSWORD_NEEDED` also for items held here** that the new password can't open, not only for unsent changes.
- **The repair of junk stops** (`sendAgain`). A copy the server refused isn't sent again by itself. In an hour one item is put right three times over junk (twice in the
  trash, where it takes three writes) and ten times over an older save that opens: another device may have put its older copy over the junk, and the newest must
  win from that. After that the copy is a refused write (`REPAIRED_OFTEN_MESSAGE`), until the user saves it or the server has a readable, older save. Counted in memory.
- **My vault has its own hourly share of writes** (`MY_VAULT`); `WRITTEN_BYTES_PER_HOUR` is for teams and extra vaults together. One session can write 768 MiB an hour at most
  (was 512), an account three times that, and what the next point adds.
- **Every large write has an hourly limit.** Moves to a team and team notes count like a save there. Two have a share of their own, which nothing else uses up: vault lists
  (`LIST_BYTES_PER_HOUR`) and key changes of teams (`KEY_CHANGE_BYTES_PER_HOUR`). A key change that removes a member goes over its limit: members can make a team owe key changes, and
  would keep themselves in with it. *Residual:* an admin with other accounts to add and remove can write 60 whole teams an hour a session (`rotate`).
- **The vault list counts in a sync** (`SYNC_BYTES_PER_HOUR`), and in the `409` of a refused save.
- **The history of vault lists also keeps each session's last one of the day:** a junk write seconds after it pushed it out on a busy day.
- **Refused changes are listed in every app** (`Vault.refused`, `saveRefused`): by name, the trash too, at most 20 at once in the popup and on the phone. Saving one that is in the
  trash restores, saves and trashes it. Discarding asks first: it may be the last good copy.
- **My vault, after a key change: a live item held here that the server no longer has is a refused write** (`GONE_COPY_MESSAGE`), unless a team has it now. The user may have
  deleted it with what couldn't be opened. Changes the eleventh round's rule. Without a key change it is dropped and told, as before: nothing tells it from an ordinary delete.
- **What a team's pull replaces while the vault locks is kept** in `CachedVault.former` too, until `recoverFormer` could check it.
- **An item the server calls moved is put back only after every team was asked** (`heldInTeams` says null otherwise). A team the user never took part in doesn't count: a stolen
  session can make one. Its new id can be worked out by whoever moved it, so what is there is compared, and another id is taken when it is junk (`strayId`).
- **A user without a signing key of their own** (hidden or swapped by the server) is compared with the team's list by encryption key (`whoseEntry`).
- **A team item that gets smaller keeps the room it had** (`items.reserved_size`, `countedSize`), in the team's limit and in that of the account it is charged to, until nobody saved it for
  `TRASH_DAYS`. So junk makes no room that others can fill, and a good copy put back is charged to nobody (changes the ninth and eleventh round's rule). My vault has no such rule.
- **The free minute follows every hold** (`endHold` keeps when it ended), and an account that held one team can't hold another before it is over: re-encrypting a vault needs all teams of
  a member free at once. An honest admin may have to wait a minute between two key changes that saves got in the way of.
- **Addresses and folders others made can't freeze an app:** `matchItem` compares at most 500 addresses of an item, and `ResultBuilder.folder` looks folders up by parent.
- **Warnings next to errors:** `teamWarnings` has a team's key warning and "someone you removed is a member now", whatever else it reports. The web app's status counts all vaults.
- **A device that vouched for itself can lose that** (fresh-device design §4), and **host names have at most 64 addresses** (team IP restrictions design).
- **Removing an admin asks for a new check of the keys they changed** (`noteKeys`, `keysPutBy`, `KeysInDoubtError`, code `reconfirm_needed`). Each device notes who put another
  signing key in whose entry (`CachedTeams.keyNotes`), also through someone whose own key they had changed, or by taking a member out and adding them again. The key change
  waits until `reconfirm` passed for each of them, which signs nothing when the key stays the same, or until they are removed too. The member's side is "Show your safety
  number" on the team's page in the web app. Limits: a device that didn't see the change depends on the older lists the server gives it, and people the admin added are not named.
- **An id the server denied counts as gone** (`DroppedRow.denied`): when a save is answered with "no such item" and goes on under a new id, whatever comes back under the old
  id is told as older.
- **A closed team whose list has another key for the user is told** (`VaultAccount.closedWarnings`), also on a device that never opened it.
- **Server messages are cut to 800 characters before they are cleaned** (`plainServerMessage`).
- **Each server needs its own master password.** The apps say so (`PASSWORD_PER_SERVER`). Accepted for now: the login key isn't tied to the server, so with the same address and
  password on two servers, a hostile one of the two can get into the account on the other, though not into the vault.

## Security audit changes, 2026-12-28, thirteenth round: Vault and Teams

Report: `docs/audits/2026-12-28-security-audit-13.md`. Migration `0033` (`purged_items`, `items.reserved_at`, `items.reserved_by`).

- **The id of an item that was deleted for good can't be used again in that space** (`purged_items`, `wasPurged`): a create gets a `409` without `current`, and the client saves under a
  new id. Kept for `PURGED_ID_DAYS`, the newest `MAX_PURGED_IDS` of each space. A move into the team gets a `400`.
- **The room of a shrunk team item counts from `reserved_at`** and no longer from the last save (changes the twelfth round's rule). `freeRoomOf` ends it for someone who leaves or is removed, only for
  items they made both big and small again.
- **Bodies have a limit on the number of values** (`tooDense`, `MAX_BODY_VALUES`), and the signature of a team change is checked before its body is read.
- **Session ids are compared in small letters.**
- **Unsent changes outlive a dropped team** (`unsentOf`): a slot with only `pending` and `rejected` stays, `unsyncedCount` counts it, and My vault's `status().warning` says so (`left_behind`). The
  user's own leave or delete still clears everything.
- **Answers to a new device carry `v: 2`** (`ACK_VERSION`). Unmarked ones, of older apps, are ignored. A device that vouched for itself before this version asks again only when the list names something older.
- **Names:** `compareNames` (core, with a copy in the phone app's `views.ts`) sorts by the first 200 characters. `TeamView.since` and `shownName` tell spaces of one name apart; `renamedFrom` is told for 7 days.
  A rename starts from the space's own name (`VaultOption.ownName`).
- **`UnsupportedItem.deletedAt`:** the web app can move an item it can't open to the trash and take it back.
- **`TeamView.keysLeftBehind`:** someone's keys were put in the list by an admin who is gone since; no new key goes to them until `reconfirm` passed.

## Security audit changes, 2026-12-28, fourteenth round: Vault and Teams

Report: `docs/audits/2026-12-28-security-audit-14.md`. Migration `0034` (`items.next_size`, `items.next_at`, `items.others_size`; `items.reserved_by` is gone).

- **The room of a shrunk team item** (changes the twelfth and thirteenth round's rules; `roomAfter` in `vault/size.ts`, used by saves and by key changes): each time an item gets smaller, what it held keeps its room for
  30 days from then. An item remembers two sizes with a date of their own, `reserved_size` and the smaller `next_size` that came after it, so an older one that runs out can't take a newer one with it. `others_size` is what the item counted for before
  `created_by` made it bigger, or the biggest someone else saved since. When `created_by` leaves the team, or their junk is replaced within 30 days after they left, only that much keeps its room. An item that only `created_by` ever
  made bigger keeps its room: a colleague's app puts the good copy back at nobody's cost.
- **Copies this device keeps** (`sealedCopies`, `takeCovered`): kept copies are under the newest key before the cache with that key is saved, also when the app is locked in the middle of a re-encrypt. A row that opens but
  can't be read counts as one that doesn't open. A copy that waits for the user only goes when it was compared with what the server has.
- **New devices:** answers carry `v: 3` and, when the trust goes back to a device that vouched for itself, that moment; what it had then is in the list (`device-since`); see the fresh-device design, section 3. When a device stops trusting itself, the keys of teams it took on trust go too (`forgetTakenOnTrust`).
- **`KeyNotes` hold the last signed list that was read** (`last`: number, hash, members with their keys), saved at once and compared by hash. A restart between reading a list and checking a safety number no longer loses who gave a member their keys.
- **Names:** with two or more teams, every team shows since when you have it. A name next to a date shows no unseen or direction signs and at most 40 characters (`shownName`). The last name that showed something is kept
  (`names`, also for a team that was dropped), and a new name is compared with that one. The extension and the phone app use `shownName` in their notices too.
- **The host of an address is searched for, not split off** (`url-match.ts`, `urlHost`, `totp-link.ts`, the phone app's `views.ts` and `web-url.ts`).
- **`docker/update.sh`** notes the commit that came up healthy (`.git/vault-deployed`) and deploys again when that isn't the one checked out. Tags that are gone on origin are removed, and the newest tag's signature is checked on every run.
  `docker/update-test.sh` tests this in CI.

## Security audit changes, 2026-12-29, fifteenth round: Vault and Teams

Report: `docs/audits/2026-12-29-security-audit-15.md`. Migration `0035` (`items.content_at`).

- **A write that puts back a held copy is marked** (`PendingWrite.repair`) and never goes over a refused save the user made themselves (`ownRefused`, `toldRefused`): not in what is shown, nor in "Save again" and "Discard".
  When that save wasn't made on the held copy, the copy stays beside it as a conflict copy.
- **An edit that wasn't made on the copy held here keeps that copy as a conflict copy** (`copiesBeside`; changes the twelfth and fourteenth round's rules), also when the server was restored from a backup and after a key change (`copyBesideEdit`).
- **Of two copies kept from before a key change the earlier one stays,** unless the later one was built on it (`formerItems`, `losesSave` in `saves.ts`).
- **Each device marks the vault keys it held under an account key that was replaced elsewhere** (`noteHeldBefore`), and an account-key change is refused on a device that waits to be confirmed (`refuseUnconfirmed`, code `device_unvouched`).
- **The result of a key change counts only when the team's keys weren't dropped since it started** (`TeamSpace.forgets`), and whether a key was taken on trust is noted with it (`takenOnTrust`), not worked out from times (changes the fourteenth round's rule).
- **Names:** `drawn` cuts names of items, users and folders at 150 characters wherever they are drawn. `shownName` puts the date before a team's name, and cleans and cuts it without a date too. `quotedName` is for a name inside a sentence.
- **The room of a team item** (changes the fourteenth round's rules; `roomAfter`): `content_at` is when its content last changed. The trash, a restore and a key change that keeps the lengths don't set it. Content that stood for `TRASH_DAYS` counts as the
  team's, whoever made it. `others_size` is also noted at the first save by someone else. A key change may make nothing bigger for free: `ROTATE_ITEM_SLACK` of the eleventh round is gone.
- **Earlier space lists:** a session keeps the first `MORE_OF_DAY` of a day, at most `FIRST_CHARS_OF_DAY` together (changes the ninth and twelfth round's rule).
- **A sign-in only starts the email-wide count over** (`clearAttempts`; changes the rule for the counts per network and IPv6 site). Its own try is given back with its time, so nobody on the same network sees it. AR-1 stays as it is.
- **The mail about a new sign-in has no text of the client** (`appName`). One that couldn't be sent goes out at the next sign-in from that network, and a sign-in waits at most `SIGN_IN_MAIL_WAIT_MS` for it.
- **Lists are checked up to the first wrong entry before the schema** (`wrongInList`, `@vault/core/first-wrong`), in items and in answers of the server.
- **Imports:** a CSV with more rows than fit is refused, and more than `maxWarnings` entries that can't be used end an import. **Master passwords:** `estimateStrength` counts common words, keyboard rows, repeats and years for next to nothing.
- **`docker/update.sh`** only shows the name of a tag with a valid signature (`name_of`), and notes the newest signed release it saw (`.git/vault-release`): when that one is gone, it is an error. **`docker/pg-upgrade.sh`** makes the new cluster in `.pgup-new` and
  renames it at the very end. **`docker/backup/backup.sh`** compares the weekly copy with the dump, and tries again the next day. `docker/pg-upgrade-test.sh` and `docker/backup-test.sh` test the last two in CI.

## Security audit changes, 2026-12-31, sixteenth round: Vault and Teams

Report: `docs/audits/2026-12-31-security-audit-16.md`. No migration.

- **After a real restore the devices also send back trashed items** (`requeueAfterRollback`), and put them in the trash again.
- **A key change counts the kept room of all items** (`countedNow`, `countedAfter` in `teams/rotate.ts`), and is refused when it makes the team larger and takes it over `QUOTA_CHARS`.
- **Keys a device only knows from its list are marked as known to someone else too** (`noteListedBefore`, `recordedVaultKey`): up to the newest `vault-key:` entry of a vault, and up to the anchor of a team.
- **New entry in the space list, `team-invited:<id>`** (`TEAM_INVITED_PREFIX`): this account joined that team by invite. Such a team is never opened on a list the user signed themselves (`SignedContext.invited`).
- **Saves:** a save that is accepted settles the older refused one (`settleOlder`). `RejectedEntry.trashed` keeps a refused item in the trash. A team item whose id the server no longer knows in the team is saved under a new one that follows from the old (`moveItem`). At most
  `COPIES_WAITING` copies of one item wait for the user, and the user's own saves (`CachedVault.ownSaves`) are never dropped.
- **Names** in questions go through `quotedName`, also in the phone's copy of `discardQuestion`.
- **Earlier space lists** (changes the fifteenth round's rule): the characters of a day are counted per size class above `SMALL_LIST`, not over all lists.
- **Sign-in counters:** `countNothing` does the writes of the shared counters for a known network, on counters of its own. They are given back like the others, and never lock.
- **Exports and imports:** `MAX_EXPORT_CHARS` is for making and for reading an encrypted export. `assertFewParts` counts the entries of a file before it is parsed. A CSV is decoded by the importer's rules, never with replacement signs.
- **Lists in the apps:** rows use `content-visibility: auto`. What a search compares is kept per item (`searchText`, a copy in the phone's `views.ts`).
- **`docker/pg-upgrade.sh`** holds a lock per volume, and `.pgup-made` has a checksum of the old cluster's `pg_control`. **`docker/update.sh`** deploys the backup after the rest (`backup_problem`). **`docker/backup/backup.sh`** keeps `.weekly-failed` on the backup volume.
