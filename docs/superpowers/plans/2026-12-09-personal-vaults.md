# Extra Personal Vaults, Synced Team Trust, Mobile Creation — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Personal vaults as one-member teams marked personal in an account-key encrypted, synced space list that also carries which teams the user trusts; New vault / New team on Android; a "needs your OK" banner everywhere.

**Architecture:** `packages/core` gains the `SpaceList` format. The server stores one opaque ciphertext per user, returns it on `GET /api/sync`, and accepts `PUT /api/account/space-list` with optimistic concurrency. `VaultAccount` (`packages/vault-client`) merges the list into its `known`/`tombstones`, writes it on explicit user actions, and exposes `kind` on `TeamView` plus `createVault`. Clients only change UI.

**Tech Stack:** TypeScript, zod, Hono + Drizzle/Postgres (server), React (web), WXT (extension), Expo/React Native (mobile), vitest/jest.

**Spec:** `docs/superpowers/specs/2026-12-09-personal-vaults-design.md`

## Global Constraints

- AAD for the list: `space-list:<userId>`; key: the account key. The server never parses it.
- Personal vaults and teams share `MAX_TEAMS_PER_USER = 20`; on the server's `limit` error both actions show "You've reached the limit of 20 teams and vaults."
- Only explicit user actions write the list: create team/vault, accept invite, acknowledge ("I know this team"), own leave, own delete.
- `teams()` keeps returning all team spaces; only UI splits by `kind`.
- Personal vaults never show invite/member/role/rotation UI.
- Commit messages: no co-author or attribution lines; push after every commit (`git push origin HEAD`).
- All new API fields optional so older clients and servers keep working.

## Review Focus

1. **Older server (no `spaceList` in sync):** account behaves exactly as today, never uploads. Test in Task 3 (`older server: no list, no upload`).
2. **List that fails to decrypt or has a lower version than seen:** ignored, logged as sync error, local trust unchanged, own list re-uploaded. Tests in Task 3.
3. **Two devices editing at once (409):** both changes survive after merge. Test in Task 3 (`409 merges and retries`).
4. **A "personal" team with more than one member:** shown as a team, not personal. Test in Task 3 (`multi-member personal falls back to team`).
5. **Team limit reached when creating a vault on Android:** clear message, no crash, no half state. Test in Task 6.

---

### Task 1: Core `SpaceList` format

**Files:**
- Create: `packages/core/src/space-list.ts`
- Modify: `packages/core/src/index.ts` (export the four names below)
- Test: `packages/core/test/space-list.test.ts`; `packages/core/test/public-api.test.ts` (add names)

**Interfaces:**
- Produces:
  - `SpaceListSchema` (zod) and `type SpaceList = { version: number; entries: Record<string, SpaceListEntry> }`
  - `type SpaceListEntry = { state: "known" | "dropped"; kind: "team" | "personal"; highestVersion?: number; at: string }`
  - `encryptSpaceList(accountKey: Uint8Array, userId: string, list: SpaceList): Promise<EncString>`
  - `decryptSpaceList(accountKey: Uint8Array, userId: string, enc: string): Promise<SpaceList>` — throws `DecryptError` on bad JSON/schema, like `decryptTeamNotes`.
  - `mergeSpaceLists(a: SpaceList, b: SpaceList): SpaceList` — per id the later `at` wins; tie → `dropped` wins; `highestVersion` = max of both; `version = max(a.version, b.version) + 1`.

- [ ] **Step 1: Write failing tests** in `space-list.test.ts`: `round trips`; `wrong userId fails` (decrypt with another userId rejects with DecryptError); `wrong key fails`; `rejects junk` (encrypt `{version:"x"}` via raw `encrypt` with the same AAD → DecryptError); `merge: later at wins`; `merge: tie prefers dropped`; `merge: highestVersion is max`; `merge: version is max+1`; `merge keeps entries only in one side`.
- [ ] **Step 2:** Run `pnpm -F @vault/core test space-list` → FAIL (module missing).
- [ ] **Step 3:** Implement in `space-list.ts` following `encryptTeamNotes`/`decryptTeamNotes` in `team.ts`; AAD `utf8(\`space-list:${userId}\`)`; schema with `version: z.number().int().nonnegative()`, `at: z.string()`, `highestVersion: z.number().int().positive().optional()`.
- [ ] **Step 4:** Run `pnpm -F @vault/core test` → PASS (incl. public-api).
- [ ] **Step 5:** Commit `feat(core): encrypted space list format` and push.

### Task 2: Server storage, endpoint, sync field, API client

**Files:**
- Create: `apps/server/drizzle/0014_space_list.sql` (+ drizzle meta via `drizzle-kit generate`)
- Modify: `apps/server/src/db/schema.ts` (users: `spaceListEnc: text("space_list_enc")`, `spaceListRevision: bigint("space_list_revision", {mode:"number"}).notNull().default(0)`)
- Modify: `apps/server/src/account/routes.ts` (new `PUT /space-list`)
- Modify: `apps/server/src/vault/routes.ts:172-195` (sync adds `spaceList`)
- Modify: `packages/api-client/src/schemas.ts`, `packages/api-client/src/client.ts`
- Test: `apps/server/test/space-list.test.ts`; `packages/api-client` existing client tests if they enumerate methods

**Interfaces:**
- Produces (api-client):
  - `SpaceListDto = z.object({ enc: EncStringIn, revision: z.number().int().nonnegative() })`
  - `PersonalSyncResponse.spaceList?: SpaceListDto | null` (null = user has none yet; absent = older server)
  - `PutSpaceListRequest = z.object({ enc: EncStringIn (max 256 KiB), baseRevision: z.number().int().nonnegative() })`
  - `PutSpaceListResponse = z.object({ revision: z.number() })`; on mismatch 409 `{ code: "conflict", current: SpaceListDto | null }` (same 409-with-current shape as items).
  - `ApiClient.putSpaceList(b): Promise<{ revision: number }>` → `PUT /api/account/space-list`.
- Server: update is `UPDATE users SET space_list_enc=$enc, space_list_revision=space_list_revision+1 WHERE id=$me AND space_list_revision=$base RETURNING revision`; zero rows → 409 with current. Sync always includes `spaceList` (it is small).

- [ ] **Step 1: Failing tests** in `space-list.test.ts` (use helpers in `apps/server/test/helpers`): `sync returns spaceList null for a new user`; `put with baseRevision 0 stores and returns revision 1`; `sync then returns {enc, revision:1}`; `stale baseRevision → 409 with current`; `requires auth (401)`; `one user's put does not touch another user's list`; `oversized enc → 400`.
- [ ] **Step 2:** Run `pnpm -F @vault/server test space-list` → FAIL.
- [ ] **Step 3:** Schema, migration, route, sync field, api-client schema + method.
- [ ] **Step 4:** Run `pnpm -F @vault/server test` and `pnpm -F @vault/api-client test` → PASS.
- [ ] **Step 5:** Commit `feat(server): store and sync the encrypted space list` and push.

### Task 3: `VaultAccount` — sync, trust, kind, `createVault`

**Files:**
- Modify: `packages/vault-client/src/account.ts`, `packages/vault-client/src/storage.ts` (`CachedTeams`), `packages/vault-client/src/index.ts`
- Modify: in-memory fakes used by vault-client tests (`AccountApi` gains `putSpaceList`)
- Test: `packages/vault-client/test/space-list.test.ts` (or next to existing account tests, same folder convention)

**Interfaces:**
- Consumes: Task 1 functions; Task 2 `PersonalSyncResponse.spaceList`, `putSpaceList`.
- Produces:
  - `TeamView.kind: "team" | "personal"`
  - `VaultAccount.createVault(name: string): Promise<string>`
  - `VaultAccount.personalVaults(): readonly TeamView[]` and `VaultAccount.realTeams(): readonly TeamView[]` (filters of `teams()` by `kind`)
  - `CachedTeams` new optional fields: `spaceListVersion?: number`, `spaceListRevision?: number`, `personal?: string[]`, `pendingSpaceList?: boolean`
- Behaviour:
  - Account keeps its own `SpaceList` (built from cache on open; `version` = `spaceListVersion ?? 0`).
  - `onPersonalSync`: if `res.spaceList === undefined` → change nothing (older server). Else decrypt; if decrypt fails or `remote.version < spaceListVersion` → record a sync error on `personal` status path the account already uses, keep local, mark pending. Else merge into local: `known` entries → `known` (+ `kind` into `personal` set), `dropped` → `tombstones` (max version) and remove from `known`. Then re-run trust view (`this.view = null; emit`).
  - Local first run: if local `known`/`tombstones` have ids missing from the list, add them (`at` = now, `kind` = "team" unless in `personal`) and mark pending.
  - Writes (set entry, mark pending, upload): `createTeam` (kind team), `createVault` (kind personal), `acceptInvite`, `acknowledgeTeam`, `leave`, `deleteTeam` (state dropped, `highestVersion` of held keys). Automatic drops in `applyTeams` / invites seen in `invites()` do **not** write the list.
  - Upload: `putSpaceList({enc, baseRevision: spaceListRevision})`; on 409 decrypt `current`, merge, retry (max 3 per call); on other errors keep `pendingSpaceList: true` and retry at the end of next `sync()`. On success store revision/version, clear pending, save cache.
  - `kind` is "personal" only if the id is in the personal set **and** the team's `memberCount <= 1`; otherwise "team".
  - `createVault` = `createTeam` body (shared private helper) + personal entry.

- [ ] **Step 1: Failing tests:** `new device trusts teams listed known`; `team not in list stays unverified`; `dropped in list blocks until acknowledged`; `createVault creates a team, kind personal, listed in personalVaults not realTeams`; `createTeam/accept/acknowledge/leave/delete write the list`; `invite merely seen does not write the list`; `team missing from one sync does not write dropped`; `older server: no list, no upload`; `undecryptable list ignored and reported`; `lower version ignored, own list re-uploaded`; `409 merges and retries` (both devices' entries present after); `upload failure keeps pending and retries on next sync`; `migration uploads local known`; `multi-member personal falls back to team`; `kind survives reopen from cache before any sync`.
- [ ] **Step 2:** Run `pnpm -F @vault/vault-client test` → new tests FAIL.
- [ ] **Step 3:** Implement as above.
- [ ] **Step 4:** Run `pnpm -F @vault/vault-client test` → all PASS; run `pnpm -r typecheck` (or `pnpm -r exec tsc --noEmit`) → clean.
- [ ] **Step 5:** Commit `feat(vault-client): synced space list, personal vaults` and push.

### Task 4: Web — switcher, New vault, vault settings, Teams filter, banner

**Files:**
- Modify: `apps/web/src/session-context.tsx` (spaces ordered: My vault, `personalVaults()` by name, `realTeams()`)
- Modify: `apps/web/src/routes/vault.tsx` (switcher groups; "New vault" action; banner)
- Create: `apps/web/src/routes/vault-settings.tsx` (rename + delete with `session.confirmPassword`, as `team-settings.tsx:290-300`; no member sections), route `/vaults/:id/settings` in `apps/web/src/App.tsx`
- Modify: `apps/web/src/routes/teams.tsx` (list `realTeams()` only; limit copy on `limit` error)
- Test: `apps/web/src/routes/vault-settings.test.tsx`, additions to `app.test.tsx` and `teams.test.tsx`

**Interfaces:** Consumes Task 3 (`createVault`, `personalVaults`, `realTeams`, `kind`, `teamsToConfirm` source = unverified + `rejoinedTeams()`).

- [ ] **Step 1: Failing tests:** `switcher lists My vault, then personal vaults, then teams`; `New vault creates and switches to it`; `Teams page hides personal vaults`; `vault settings renames`; `vault settings deletes after password`; `banner shows "N teams need your OK on this device" and its button opens the confirm list`; `limit error shows the limit message`.
- [ ] **Step 2:** `pnpm -F @vault/web test` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `pnpm -F @vault/web test` → PASS.
- [ ] **Step 5:** Commit `feat(web): personal vaults and team approval banner` and push.

### Task 5: Extension — labels, grouping, banner

**Files:**
- Modify: `apps/extension/src/handlers.ts:25-60` (spaces include `kind`; order My vault, personal, teams)
- Modify: popup screen showing spaces/confirm (`apps/extension/entrypoints/popup/screens/Main.tsx`)
- Test: `apps/extension/src/handlers.test.ts`, `apps/extension/entrypoints/popup/screens/Main.test.tsx`

- [ ] **Step 1: Failing tests:** `spaces carry kind and are ordered`; `Main shows banner when teams need approval and opens the existing confirm flow`.
- [ ] **Step 2:** `pnpm -F @vault/extension test` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `pnpm -F @vault/extension test` → PASS.
- [ ] **Step 5:** Commit `feat(extension): personal vaults in the space list, approval banner` and push.

### Task 6: Android — New vault, New team, rename/delete, banner

**Files:**
- Modify: `apps/mobile/src/vault-data.ts` (`AccountLike` gains `createVault`, `createTeam`, `renameTeam`, `deleteTeam`, `personalVaults`, `realTeams`; spaces ordered like web)
- Modify: `apps/mobile/src/session.ts` (add `confirmPassword(password: string): Promise<{ authKey: string; accountKey: Uint8Array }>` mirroring `apps/web/src/session.ts:423`)
- Modify: `apps/mobile/src/ui/VaultSwitcher.tsx` (groups; "New vault", "New team" entries)
- Create: `apps/mobile/app/space-new.tsx` (name field; param `kind=vault|team`; on success switch to new space), `apps/mobile/app/space-settings.tsx` (rename; delete with password + TOTP when enabled; personal only); register both in `apps/mobile/app/_layout.tsx` under the unlocked guard
- Modify: `apps/mobile/app/(vault)/settings.tsx` (`WEB_LINKS` gains `{ title: "Manage teams", page: "teams" }`; extend `WebPage` in `src/ui/web-links.ts`)
- Modify: `apps/mobile/app/(vault)/index.tsx` (banner when `teamsToConfirm()` non-empty → existing confirm flow)
- Modify: `apps/mobile/src/test/fake-session.ts`
- Test: `apps/mobile/__tests__/space-new.test.tsx`, `apps/mobile/__tests__/space-settings.test.tsx`, `apps/mobile/src/vault-data.test.ts`, `apps/mobile/src/ui/web-links.test.ts`

- [ ] **Step 1: Failing tests:** `vault-data orders My vault, personal, teams`; `New vault creates and selects it`; `New team creates and selects it`; `limit error shows "You've reached the limit of 20 teams and vaults." and stays on the form`; `empty name disables create`; `space settings renames`; `space settings deletes after password`; `wrong password shows error, nothing deleted`; `Manage teams link opens /teams`; `banner shows count and opens confirm flow`.
- [ ] **Step 2:** `pnpm -F @vault/mobile test` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `pnpm -F @vault/mobile test` → PASS.
- [ ] **Step 5:** Commit `feat(mobile): create vaults and teams, approval banner` and push.

### Task 7: Whole-repo check

- [ ] **Step 1:** Run `pnpm -r test` and `pnpm -r typecheck` (or each package's `tsc --noEmit`) → all PASS.
- [ ] **Step 2:** Manual: two browsers signed in as one user; approve a team in one, reload the other → no prompt; create a vault in one → appears as personal vault in the other without prompt.
- [ ] **Step 3:** Update `docs/android-app.md` (New vault / New team) and commit `docs: personal vaults` and push.
