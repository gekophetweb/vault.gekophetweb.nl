# Phase 2 — Server and Web Vault Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The first version anyone can use: accounts, a synced and encrypted vault with folders, TOTP and the generator, import/export, and a web app at vault.gekophetweb.nl behind a Cloudflare Tunnel.

**Architecture:** A Hono API (`apps/server`) on PostgreSQL through Drizzle. It also serves the built React web app (`apps/web`). Request and response shapes live in `@vault/api-client` (Zod). Client-side vault state (sync, decryption cache, conflict copies) lives in `@vault/vault-client`, so the extension and phone app reuse it in Phases 3 and 4. Import/export parsers live in `@vault/core`.

**Tech Stack:** Hono 4 on `@hono/node-server`, Drizzle ORM + drizzle-kit, `postgres` (postgres.js), `@node-rs/argon2`, Zod, React 18, Vite, React Router 6, TanStack Query 5, Playwright, papaparse, fast-xml-parser, fflate, Docker Compose, cloudflared, Mailpit (dev email).

**Spec:** `docs/superpowers/specs/2026-11-26-password-vault-design.md` (§5, §7.2, §7.4–7.7, §8.1–8.4, §10)
**Builds on:** `docs/superpowers/plans/2026-11-26-phase-1-foundation.md` (the `@vault/core` API and the `T` tools command)

## Global Constraints

- Containers: `app`, `db` (`postgres:17`), `cloudflared` (`cloudflare/cloudflared`), `backup`. The DB is only on the internal network. No host ports in production. The tunnel sends `vault.gekophetweb.nl` → `http://app:3000`.
- The server never receives a master password, an account key, an item key or plaintext item data. It stores `Argon2id(authKey)` only.
- Access token: HS256 JWT, 15 minutes. Refresh token: 32 random bytes, stored as SHA-256, rotated on every use, valid 30 days.
- Trash: soft delete; purge after 30 days.
- Rate limits *(Claude's call)*: prelogin 30/min/IP, login 10/min/IP, register 5/hour/IP. Account lockout after 5 failed logins with backoff 1 min doubling, max 1 h.
- Client auto-lock: 15 minutes idle by default. The account key lives only in memory.
- Env (`.env`, validated by Zod at boot): `DATABASE_URL`, `JWT_SECRET` (≥32 bytes), `SERVER_ENC_KEY` (32 bytes b64url, encrypts login-2FA secrets), `PRELOGIN_SECRET`, `SMTP_URL`, `MAIL_FROM`, `APP_ORIGIN`, `TUNNEL_TOKEN` (prod only).
- Dev: `docker compose -f docker/compose.dev.yml up` runs `db`, `mailpit` (UI on :8025), `server` (:3000, `tsx watch`) and `web` (:5173, Vite proxy `/api` → server). `T` is still the tools container, on the same network.
- Commit messages have no AI attribution lines.
- **`@vault/core` API as built in Phase 1, after the final-review fixes. This takes priority over the older names used in the tasks below:**
  - `createAccount()` returns `{ registration, secrets }`. Only `registration` (`kdf, salt, authKey, wrappedAccountKey, wrappedAccountKeyRecovery`) is ever sent to the server. `secrets` (`accountKey, recoveryKey`) stays on the client.
  - Login runs Argon2 exactly once: `deriveLoginKeys(password, salt, kdf)` → send `authKey` → `openAccountKey(wrapKey, wrappedAccountKey)`. Use `unlockAccount` only where the wrapped key is already cached (offline unlock).
  - Clients must enforce minimum KDF parameters from prelogin (`memoryKiB ≥ 65536`, `iterations ≥ 3`, salt ≥ 16 bytes) through a `@vault/core` `assertKdfParams` helper. This was carried over from Phase 1, and Task 3 adds it, so a hostile server can't downgrade the KDF.
  - Errors extend `VaultError` with a stable `code`. A newer item version gives `UnsupportedPayloadError`, not `DecryptError`, so the UI shows "update the app".
  - The generator UI shows `passwordEntropy` / `passphraseEntropy` for generated values. `estimateStrength` is only for typed input.

## Review Focus

1. **Someone probes which emails have accounts.** Prelogin for an unknown email must return a stable fake salt and the default KDF settings (HMAC of `PRELOGIN_SECRET` and the lowercased email), never a 404. Pinned in Task 3.
2. **The same item edited on two devices offline**, then both sync. Nothing may be lost: the second writer gets a `409` and `vault-client` keeps a conflict copy. Pinned in Tasks 6 and 7.
3. **A stolen refresh token used after the real client has rotated it** must revoke the whole session. Pinned in Task 3.
4. **CSV exports from real tools**, with a UTF-8 BOM, CRLF line endings, quoted fields with commas and newlines in notes, and empty TOTP columns, must import correctly. Pinned in Task 9.
5. **The access token expiring mid-session** (laptop wakes from sleep) must refresh once and retry silently, and log out cleanly only when the refresh fails. Pinned in Task 5.

---

### Task 1: Dev stack, server skeleton and config

**Files:**
- Modify: `docker/compose.dev.yml` (add `db`, `mailpit`, `server`, `web`; volume `pgdata-dev`; init script creating the `vault_test` database)
- Create: `docker/postgres-init/01-test-db.sql`, `.env.example`
- Create: `apps/server/package.json`, `apps/server/tsconfig.json`, `apps/server/src/config.ts`, `apps/server/src/app.ts`, `apps/server/src/main.ts`
- Test: `apps/server/test/health.test.ts`

**Interfaces:**
- Produces: `loadConfig(env: NodeJS.ProcessEnv): Config` (throws, listing every missing or invalid variable), and `createApp(deps: AppDeps): Hono`, where `AppDeps = { config: Config; db: Db; mailer: Mailer; clock: () => Date }`. `GET /api/health` → `200 {"status":"ok","db":"ok"}` (it runs `select 1`).

- [ ] **Step 1: Write failing tests:** `GET /api/health` returns 200 and the shape above (through `app.request()`); `loadConfig({})` throws an error whose message names `DATABASE_URL` and `JWT_SECRET`.
- [ ] **Step 2: Run** `T pnpm --filter @vault/server test health`. Expected: FAIL.
- [ ] **Step 3: Implement** the config, app and `main.ts` (listening on `:3000`), and add the compose services.
- [ ] **Step 4: Run** the tests, then `docker compose -f docker/compose.dev.yml up -d` and `curl localhost:3000/api/health`. Expected: PASS and `{"status":"ok","db":"ok"}`.
- [ ] **Step 5: Commit** with `feat(server): dev stack and health endpoint`.

---

### Task 2: Database schema, migrations and the api-client package

**Files:**
- Create: `apps/server/src/db/schema.ts`, `apps/server/src/db/client.ts`, `apps/server/drizzle.config.ts`, `apps/server/drizzle/` (generated)
- Create: `apps/server/test/helpers/db.ts`
- Create: `packages/api-client/package.json`, `packages/api-client/src/schemas.ts`, `packages/api-client/src/client.ts`, `packages/api-client/src/index.ts`
- Test: `apps/server/test/db.test.ts`, `packages/api-client/test/client.test.ts`

**Interfaces:**
- Produces (DB): the tables from spec §7.4, plus `users.revision bigint not null default 0`, `users.failed_logins int`, `users.locked_until timestamptz`, `users.totp_login_last_step bigint`, `users.recovery_auth_hash text`, and `email_tokens(id, user_id, token_hash, purpose, expires_at, used_at)`. UUID v7 primary keys are generated by the client for items and folders and by the server for everything else. Unique `lower(email)`. Indexes on `(user_id, revision)` for `items` and `folders`.
- Produces (test helper): `withTestDb(): { db: Db; reset(): Promise<void> }`, which runs the migrations against `vault_test` once and truncates between tests.
- Produces (api-client): Zod schemas for every route in spec §7.7, named `<Route>Request` and `<Route>Response` (for example `LoginRequest = { email, authKey, totpCode?, deviceName: string, deviceType: "web"|"extension"|"ios"|"android" }`, `LoginResponse = { accessToken, refreshToken, kdf, salt, wrappedAccountKey, userId }`, `SyncResponse = { revision: number, folders: FolderDto[], items: ItemDto[] }`, `ItemDto = { id, folderId: string|null, wrappedItemKey, payloadEnc, revision, updatedAt, deletedAt: string|null }`, `FolderDto = { id, parentId: string|null, nameEnc, revision, updatedAt, deletedAt }`, `PutItemRequest = { folderId, wrappedItemKey, payloadEnc, baseRevision: number|null }`). Also `ApiError = { code: string; message: string }` with codes `invalid_credentials | email_unverified | totp_required | totp_invalid | locked | conflict | not_found | rate_limited | validation | unauthorized`.
- Produces: `createApiClient({ baseUrl, getTokens, setTokens, onLoggedOut, fetch? })`, which returns one typed method per route, refreshes once on `401` and retries, and calls `onLoggedOut` when the refresh fails.

- [ ] **Step 1: Write failing tests:** the migration applies to an empty `vault_test` and `select * from items` works; a second user with the same email in different case is rejected by the unique index; api-client: a fake `fetch` returns `401`, then `200` on the refresh, then `200` on the retry, so the original call resolves and `setTokens` was called once; when the refresh returns `401`, `onLoggedOut` is called and the call rejects with an `ApiError` whose code is `unauthorized`.
- [ ] **Step 2: Run** `T pnpm --filter @vault/server test db && T pnpm --filter @vault/api-client test`. Expected: FAIL.
- [ ] **Step 3: Implement** the schema and run `T pnpm --filter @vault/server drizzle-kit generate`, then write the schemas and the client.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** with `feat: database schema and typed api client`.

---

### Task 3: Auth — register, verify email, prelogin, login, refresh, logout

**Files:**
- Create: `apps/server/src/auth/routes.ts`, `apps/server/src/auth/tokens.ts`, `apps/server/src/auth/password.ts`, `apps/server/src/auth/middleware.ts`, `apps/server/src/mail/mailer.ts`, `apps/server/src/audit.ts`
- Test: `apps/server/test/auth.test.ts`

**Interfaces:**
- Consumes: Task 2 schemas. In tests, `@vault/core` `createAccount().registration` and `deriveLoginKeys` build real client payloads. Add `assertKdfParams(p: KdfParams): void` to `@vault/core` (throws `KdfParamsError` below the minimums in Global Constraints), with a test.
- Produces:
  - `deriveRecoveryAuth(recoveryKey: string): Promise<string>`, added to `@vault/core` (`b64url(hkdf(parseRecoveryKey(k), "vault-recovery-auth-v1"))`), with a unit test there. *(Claude's call: this lets the server check the recovery key without being able to decrypt anything.)*
  - `POST /api/auth/register {email, kdf, salt, authKey, wrappedAccountKey, wrappedAccountKeyRecovery, recoveryAuth}` → `201`. The server stores `Argon2id(recoveryAuth)` in `users.recovery_auth_hash`. Then it and sends a verification email with a link to `${APP_ORIGIN}/verify?token=…` that is valid for 24 h. A duplicate email still returns `201` and sends a "you already have an account" email instead (no enumeration).
  - `POST /api/auth/verify-email {token}` → `204`
  - `POST /api/auth/prelogin {email}` → `{kdf, salt}`. For an unknown email it returns `DEFAULT_KDF` and `salt = b64url(HMAC-SHA256(PRELOGIN_SECRET, lower(email)))[:16 bytes]`.
  - `POST /api/auth/login` → `LoginResponse`. An unverified email → `403 email_unverified`.
  - `POST /api/auth/refresh {refreshToken}` → new pair. Reusing a token that was already rotated revokes the session and returns `401`.
  - `POST /api/auth/logout` → revokes the current session.
  - `requireAuth` middleware sets `c.get("userId")` and `c.get("sessionId")`.
  - `interface Mailer { send(to: string, subject: string, text: string): Promise<void> }`, with an SMTP implementation (nodemailer) and a `MemoryMailer` for tests.
  - `audit(db, userId, event: "login"|"login_failed"|"password_changed"|"2fa_enabled"|"2fa_disabled"|"export"|"session_revoked"|"account_deleted", req)`, which stores an IP hash (SHA-256 of the IP with `PRELOGIN_SECRET`), never the raw IP.

- [ ] **Step 1: Write failing tests:** register → verify → prelogin → login returns tokens and the same `wrappedAccountKey`, and `unlockAccount` on it with the password gives the account key; a wrong authKey → `401 invalid_credentials` and `login_failed` is audited; prelogin for `nobody@x.com` twice returns the same salt, and that salt differs from the one for `nobody2@x.com`; an unverified login → `403`; refresh rotates (the old token now fails); presenting the old refresh token after rotation revokes the session (the newest token also fails afterwards); the DB never contains the raw `authKey` (assert that `auth_hash` doesn't contain it and starts with `$argon2id$`).
- [ ] **Step 2: Run** `T pnpm --filter @vault/server test auth`. Expected: FAIL.
- [ ] **Step 3: Implement.** The server-side hash uses `@node-rs/argon2` with its defaults.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(server): zero-knowledge auth with rotating refresh tokens`.

---

### Task 4: Rate limiting, lockout and login 2FA

**Files:**
- Create: `apps/server/src/security/rate-limit.ts`, `apps/server/src/security/lockout.ts`, `apps/server/src/account/two-factor.ts`
- Modify: `apps/server/src/auth/routes.ts`
- Test: `apps/server/test/security.test.ts`, `apps/server/test/two-factor.test.ts`

**Interfaces:**
- Produces:
  - `rateLimit({ key: (c) => string, limit: number, windowMs: number })`, a Hono middleware with an in-memory sliding window that answers `429 rate_limited` with `Retry-After`. Use the limits from the Global Constraints.
  - Lockout: 5 failed logins → `locked_until = now + 1 min`, doubling on each further failure, max 1 h. While locked, login returns `423 locked` with `retryAfter`. A successful login resets it.
  - `POST /api/account/2fa/setup` → `{secret, otpauthUri}`, held as pending. `POST /api/account/2fa/enable {code}` → `204`. `POST /api/account/2fa/disable {authKey, code}` → `204`. The secret is stored with `encrypt(SERVER_ENC_KEY, …)` from `@vault/core`.
  - When 2FA is enabled, a login without `totpCode` → `401 totp_required`, and a bad code → `401 totp_invalid`. It accepts ±1 time step, and a step ≤ `totp_login_last_step` is rejected (no replay).

- [ ] **Step 1: Write failing tests:** the 11th login in a minute → `429`; 5 wrong passwords → the 6th attempt with the right password → `423`; after advancing the fake `clock` 61 s, the right password works and resets the counter; 2FA: setup → enable with `generateTotp` at the clock time → login without a code → `totp_required`, with a code → OK, the same code again → `totp_invalid`, the code from the previous step → OK once.
- [ ] **Step 2: Run** `T pnpm --filter @vault/server test security two-factor`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(server): rate limits, lockout and login 2FA`.

---

### Task 5: Account management — password change, sessions, delete

**Files:**
- Create: `apps/server/src/account/routes.ts`
- Test: `apps/server/test/account.test.ts`

**Interfaces:**
- Produces:
  - `POST /api/account/password {currentAuthKey, kdf, salt, authKey, wrappedAccountKey}` → `204`. The recovery wrap stays as it is, because the account key doesn't change. It revokes all other sessions and audits `password_changed`. The client builds the body with `rewrapForNewPassword`.
  - `POST /api/auth/recover {email, recoveryAuth, kdf, salt, authKey, wrappedAccountKey}` → `204` if `recoveryAuth` matches `users.recovery_auth_hash` (from Task 3). It sets the new password material, revokes all sessions and audits `password_changed`. A mismatch → `401 invalid_credentials`. The client first runs `recoverAccount` (to get the account key), then `rewrapForNewPassword`.
  - `GET /api/account/sessions` → `[{id, deviceName, deviceType, createdAt, lastSeenAt, current}]`. `DELETE /api/account/sessions/:id` → `204`.
  - `DELETE /api/account {authKey}` → `204`. It hard-deletes the user's rows in all tables (`on delete cascade`) and sends a confirmation email.

- [ ] **Step 1: Write failing tests:** a password change → the old authKey login fails, the new one works, another session's refresh fails, and `unlockAccount` with the new password returns the *same* account key as before; recover with the recovery key → set a new password → login works; recover with a wrong recovery key → `401`; listing sessions marks `current`; revoking a session makes its refresh fail; delete account → login fails and the `items` count for that user is 0.
- [ ] **Step 2: Run** `T pnpm --filter @vault/server test account`. Expected: FAIL.
- [ ] **Step 3: Implement** (including the `@vault/core` addition and its test).
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(server): password change, recovery, sessions and account deletion`.

---

### Task 6: Sync, folders and items API

**Files:**
- Create: `apps/server/src/vault/routes.ts`, `apps/server/src/vault/revision.ts`, `apps/server/src/vault/purge.ts`
- Test: `apps/server/test/vault.test.ts`

**Interfaces:**
- Produces:
  - `nextRevision(tx, userId): Promise<number>`, which runs `update users set revision = revision + 1 … returning revision` inside the write transaction.
  - `GET /api/sync?since=<n>` → `SyncResponse`, with rows whose `revision > n`, including soft-deleted rows. `since` is left out for a full sync, which skips purged rows.
  - `PUT /api/items/:id` with `PutItemRequest`. A new id with `baseRevision: null` → `201`. An existing id where `baseRevision` equals the current revision → `200` with `ItemDto`. Otherwise → `409 conflict` with `{ current: ItemDto }`. An id owned by another user → `404`.
  - `DELETE /api/items/:id` sets `deleted_at` (soft delete). `POST /api/items/:id/restore` clears it. Both bump the revision.
  - The same three routes for folders (`PUT` takes `{parentId, nameEnc, baseRevision}`). Deleting a folder moves its items and subfolders to its parent (or the root) and bumps their revisions. A `parentId` that would create a cycle → `400 validation`.
  - Limits: `payloadEnc` ≤ 64 KiB, at most 10 000 items per user → `400 validation`.
  - `purgeDeleted(db, now)` hard-deletes rows with `deleted_at < now − 30 days`. `main.ts` runs it at boot and every 24 h.

- [ ] **Step 1: Write failing tests:** create → sync from 0 returns it; update with the correct `baseRevision` → 200, and the revision increases; update with a stale `baseRevision` → 409 with `current`; user B can't read or write user A's item; delete → sync since the last revision shows `deletedAt`; restore clears it; a folder cycle (A→B, then B→A) → 400; deleting a folder moves its child item to the root; `purgeDeleted` removes a row deleted 31 days ago but keeps one from 29 days ago.
- [ ] **Step 2: Run** `T pnpm --filter @vault/server test vault`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(server): revisioned sync for folders and items`.

---

### Task 7: `@vault/vault-client` — client-side vault state and sync engine

**Files:**
- Create: `packages/vault-client/package.json`, `packages/vault-client/src/vault.ts`, `packages/vault-client/src/storage.ts`, `packages/vault-client/src/index.ts`
- Test: `packages/vault-client/test/vault.test.ts`

**Interfaces:**
- Consumes: `@vault/core` (`encryptItem`, `reencryptItem`, `decryptItem`, folder crypto, `withPasswordChange`) and `@vault/api-client`.
- Produces:
  - `interface VaultStorage { load(): Promise<CachedVault | null>; save(v: CachedVault): Promise<void>; clear(): Promise<void> }`, where `CachedVault = { userId; revision; folders: FolderDto[]; items: ItemDto[]; pending: PendingWrite[] }` (ciphertext only). `MemoryStorage` is for tests; the web app uses IndexedDB (Task 8).
  - `class Vault` with `static open({ api, storage, accountKey, userId }): Promise<Vault>`, `sync(): Promise<void>`, `items(): DecryptedItem[]`, `folders(): DecryptedFolder[]`, `saveItem(id: string | null, payload: ItemPayload, folderId: string | null): Promise<string>`, `deleteItem(id)`, `restoreItem(id)`, `saveFolder(id | null, name, parentId)`, `deleteFolder(id)`, `subscribe(fn: () => void): () => void`, `lock(): void` (wipes the decrypted state and the key reference).
  - `DecryptedItem = { id; folderId; revision; updatedAt; deletedAt; payload: ItemPayload; conflictOf?: string }`.
  - Writes go to the local cache and `pending` first, then get pushed. On `409`, the server's `current` replaces the local copy, and the local edit is saved as a **new** item with `name: "<name> (conflict <ISO date>)"` and `conflictOf: <original id>` stored in `fields` as `{name:"vault:conflictOf", value:id, hidden:false}` (`CONFLICT_FIELD`; the `vault:` prefix is reserved). Nothing is dropped.
  - Offline: when a write fails with a network error, it stays in `pending` and is retried on the next `sync()`.

- [ ] **Step 1: Write failing tests** against a fake api in memory that follows the Task 6 rules: two `Vault`s on the same user both edit item X offline, then sync → both end up with the server version plus one conflict copy holding the other edit; an offline write survives `Vault.open` on fresh storage loaded from the saved cache, and is pushed on `sync()`; `lock()` → `items()` throws `VaultLockedError`; search helper `filterItems(items, query)` matches the name, username and URL host, case-insensitively.
- [ ] **Step 2: Run** `T pnpm --filter @vault/vault-client test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(vault-client): sync engine with offline queue and conflict copies`.

---

### Task 8: Web app — auth, unlock and vault UI

**Files:**
- Create: `apps/web/` (Vite React TS). Routes in `src/routes/`: `register.tsx`, `verify.tsx`, `login.tsx`, `unlock.tsx`, `recover.tsx`, `vault.tsx`, `item-editor.tsx`, `trash.tsx`, `settings.tsx`
- Create: `apps/web/src/session.ts` (in-memory account key and tokens, idle auto-lock), `apps/web/src/idb-storage.ts` (`VaultStorage` on IndexedDB), `apps/web/src/components/TotpCode.tsx`, `apps/web/src/components/Generator.tsx`, `apps/web/src/components/FolderTree.tsx`
- Modify: `apps/server/src/app.ts` (serve `apps/web/dist` at `/`, with an SPA fallback to `index.html` for non-`/api` paths, and security headers: CSP `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`)
- Test: `apps/web/src/**/*.test.tsx` (Vitest + Testing Library), `apps/server/test/static.test.ts`

**Interfaces:**
- Consumes: `@vault/core`, `@vault/api-client`, `@vault/vault-client`.
- Produces the screens and behaviour:
  - **Register:** email, master password twice, and a strength meter (`estimateStrength`, which must be at least "fair" to continue). Then the recovery key screen with a "Download as text" button and an "I saved it" checkbox that must be ticked to continue.
  - **Login / unlock:** with 2FA, a code field appears on `totp_required`. Unlock re-derives the key from the cached KDF settings without a network round trip when the vault is cached.
  - **Vault:** the folder tree (nested, create/rename/delete, move an item with drag-and-drop or a "Move to" menu), search, favourites first, and the item list.
  - **Item editor:** name, username, password (show/copy/generate), several URLs, TOTP (paste a secret or `otpauth://` URI; shows the live `TotpCode` with countdown and copy), notes, custom fields, and password history.
  - **Clipboard:** a copied password or code is cleared after 30 s if the clipboard still holds it *(Claude's call)*.
  - **Auto-lock:** after 15 min idle (setting: 1, 5, 15, 60 min or never), `vault.lock()`, then go to `/unlock`.

- [ ] **Step 1: Write failing tests:** `TotpCode` with a fake clock shows `94287082` for the RFC SHA1 8-digit config at t=59 s and counts down; `Generator` regenerates when the options change and its "Use" button puts the value in the password field; the register flow can't continue without the "I saved it" checkbox; the session auto-lock fires after the idle timeout with fake timers; the server serves `index.html` for `/vault/abc` and `404` JSON for `/api/nope`, and the CSP header is present.
- [ ] **Step 2: Run** `T pnpm --filter @vault/web test && T pnpm --filter @vault/server test static`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests, then open `localhost:5173` in the dev stack, register (the email arrives in Mailpit at :8025), add an item with a TOTP secret and check that the code matches another authenticator. Expected: PASS, and the codes match.
- [ ] **Step 5: Commit** with `feat(web): auth, vault, item editor with TOTP and generator`.

---

### Task 9: Import and export (core parsers)

**Files:**
- Create: `packages/core/src/import/types.ts`, `packages/core/src/import/csv.ts` (papaparse wrapper: BOM strip, CRLF), and one file per format in `packages/core/src/import/formats/`: `bitwarden-json.ts`, `bitwarden-csv.ts`, `onepassword-csv.ts`, `onepassword-1pux.ts`, `lastpass-csv.ts`, `browser-csv.ts` (Chrome/Edge/Firefox), `keepass-xml.ts`, `generic-csv.ts`, `otpauth-list.ts`, `google-authenticator.ts`, `aegis-json.ts`, `twofas.ts`
- Create: `packages/core/src/export/vault-export.ts`, `packages/core/src/export/csv-export.ts`
- Create: `packages/core/test/fixtures/import/` (one small sample per format, with notes holding commas and newlines and a TOTP item where the format supports it)
- Test: `packages/core/test/import.test.ts`, `packages/core/test/export.test.ts`

**Interfaces:**
- Produces:
  - `type ImportFormatId = "bitwarden-json"|"bitwarden-csv"|"1password-csv"|"1password-1pux"|"lastpass-csv"|"browser-csv"|"keepass-xml"|"generic-csv"|"otpauth-list"|"google-authenticator"|"aegis-json"|"2fas"`
  - `type ImportResult = { folders: { tempId: string; name: string; parentTempId?: string }[]; items: { folderTempId?: string; payload: ItemPayload }[]; warnings: string[] }`
  - `IMPORTERS: Record<ImportFormatId, { label: string; accept: string /* file input accept */; parse(input: string | Uint8Array, opts?: { columnMap?: Record<string, keyof GenericColumns> }): Promise<ImportResult> }>`
  - TOTP values in source files (a raw secret or `otpauth://`) go through `parseTotpInput`. Invalid ones become a warning, and the item is kept without TOTP. HOTP entries are skipped with a warning.
  - `google-authenticator` accepts `otpauth-migration://offline?data=…` text (one or more lines). It decodes the protobuf by hand: `MigrationPayload.otp_parameters` (field 1, repeated) → `secret` (1, bytes), `name` (2), `issuer` (3), `algorithm` (4: 1=SHA1, 2=SHA256, 3=SHA512), `digits` (5: 1=6, 2=8), `type` (6: 2=TOTP).
  - `exportEncrypted(data: ExportData, password: string): Promise<string>`, which produces JSON `{ "format": "vault-export", "version": 1, "kdf": KdfParams, "salt": string, "data": EncString }` (AAD `"vault-export"`). `importEncrypted(json, password): Promise<ExportData>`. `ExportData = { folders: { id; name; parentId: string|null }[]; items: { id; folderId: string|null; payload: ItemPayload }[] }`.
  - `exportPlainJson(data): string` (the same `ExportData` as plain JSON) and `exportCsv(data): string` (columns `folder,name,username,password,url,totp,notes`, where `url` joins several URLs with newlines and `totp` is `toOtpauthUri`).

- [ ] **Step 1: Write failing tests:** each fixture parses to the expected item count, names, usernames, URLs and TOTP secrets; `browser-csv` with a BOM, CRLF and a quoted note with a comma and a newline keeps the note exactly; a CSV row with an invalid TOTP keeps the item and adds one warning; KeePass nested groups → nested `folders` with the right `parentTempId`; Google Authenticator: the fixture migration URI holding two TOTP entries and one HOTP entry → 2 items + 1 warning; an `exportEncrypted` → `importEncrypted` round trip is equal; the wrong password → `DecryptError`; an `exportCsv` → `IMPORTERS["generic-csv"].parse` round trip keeps every field in the CSV columns.
- [ ] **Step 2: Run** `T pnpm --filter @vault/core test import export`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(core): importers for password managers and authenticator apps, encrypted export`.

---

### Task 10: Web import/export and settings screens

**Files:**
- Create: `apps/web/src/routes/import.tsx`, `apps/web/src/routes/export.tsx`
- Modify: `apps/web/src/routes/settings.tsx` (change password, 2FA setup with a QR shown via the `qrcode` package, sessions list/revoke, auto-lock time, delete account)
- Modify: `apps/server/src/vault/routes.ts`: `POST /api/audit/export` (audits `export`, `204`)
- Test: `apps/web/src/routes/import.test.tsx`, `apps/web/src/routes/export.test.tsx`

**Interfaces:**
- Consumes: Task 9's `IMPORTERS`, `exportEncrypted`, `exportPlainJson`, `exportCsv`; Task 7's `Vault`; Task 5's routes.
- Produces:
  - **Import:** pick a format, pick a file, then a preview (`N items, M folders, K warnings`, with the warnings listed), then Import. That creates the folders first, maps `tempId` → new ids, and saves the items through `vault.saveItem` with a progress bar. For generic CSV, there's a column-mapping step.
  - **Export:** encrypted (asks for an export password twice) or plain JSON/CSV (red warning, then re-enter the master password, checked with `unlockAccount`). It downloads `vault-export-YYYY-MM-DD.(json|csv)` and calls `/api/audit/export`.
  - **Delete account:** type the email to confirm, then the master password.

- [ ] **Step 1: Write failing tests:** importing the Bitwarden fixture through the UI calls `saveFolder` before `saveItem` and gives items the mapped folder ids; plain export is blocked until the correct master password is entered (a wrong one shows an error); encrypted export with mismatched passwords is disabled.
- [ ] **Step 2: Run** `T pnpm --filter @vault/web test import export`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(web): import/export and account settings`.

---

### Task 11: Production containers, Cloudflare Tunnel and backups

**Files:**
- Create: `apps/server/Dockerfile` (multi-stage: pnpm install → build web with Vite → bundle server with tsup → `node:22-bookworm-slim` runtime, non-root user, `HEALTHCHECK` on `/api/health`, runs migrations at start)
- Create: `docker/compose.yml` (`app`, `db`, `cloudflared` with `tunnel run --token ${TUNNEL_TOKEN}`, `backup`; networks `internal` (db, app, backup) and `edge` (app, cloudflared); `restart: unless-stopped`; no `ports:`)
- Create: `docker/backup/Dockerfile`, `docker/backup/backup.sh` (`pg_dump -Fc` daily at 03:00, keeps 14 daily and 8 weekly dumps in the `backups` volume)
- Create: `docs/deploy.md` (create the tunnel in the Cloudflare dashboard, route `vault.gekophetweb.nl` → `http://app:3000`, fill in `.env`, `docker compose -f docker/compose.yml up -d`, restore steps)
- Test: `docker/smoke-test.sh`

**Interfaces:**
- Produces: `docker compose -f docker/compose.yml up -d` gives a working service. `smoke-test.sh` builds and starts the stack without `cloudflared` (`--profile local`, which adds a `ports: 127.0.0.1:3000:3000` override), waits for health, registers a user through the API, logs in, creates an item, runs `backup.sh` once and checks that the dump file exists and is not empty.

- [ ] **Step 1: Write** `smoke-test.sh` with the checks above, each exiting non-zero on failure.
- [ ] **Step 2: Run** `sh docker/smoke-test.sh`. Expected: FAIL (no Dockerfile yet).
- [ ] **Step 3: Implement** the Dockerfiles, compose, backup script and deploy doc.
- [ ] **Step 4: Run** `sh docker/smoke-test.sh`. Expected: `SMOKE OK`. Then `docker compose -f docker/compose.yml config` shows no `ports:` on `db`.
- [ ] **Step 5: Commit** with `feat(deploy): production compose with Cloudflare Tunnel and backups`.

---

### Task 12: End-to-end tests

**Files:**
- Create: `e2e/package.json`, `e2e/playwright.config.ts`, `e2e/tests/vault.spec.ts`
- Modify: `docker/compose.dev.yml` (`e2e` service on `mcr.microsoft.com/playwright:v1.49.0-jammy`, profile `e2e`)
- Modify: `.github/workflows/ci.yml` (job: start the stack with the `local` profile, then run e2e)

**Interfaces:**
- Consumes: the whole stack.

- [ ] **Step 1: Write** `vault.spec.ts` covering: register → read the verification email from the Mailpit API → verify → log in → save the recovery key → create a folder and an item with a password, two URLs and a TOTP secret → the shown code equals `generateTotp` in the test → a second browser context logs in and sees the item (sync) → edit in context A, then a stale edit in context B → B ends up with a conflict copy → encrypted export, delete the item, import the export → the item is back → lock after idle (with a shortened timeout setting) → unlock.
- [ ] **Step 2: Run** `docker compose -f docker/compose.dev.yml --profile e2e run --rm e2e`. Expected: FAIL at first, until the selectors and test ids are added to the web app.
- [ ] **Step 3: Add** the missing `data-testid`s and fix any real bugs found.
- [ ] **Step 4: Run** it again. Expected: PASS, and CI is green on the branch.
- [ ] **Step 5: Commit** with `test: end-to-end vault flow`.
