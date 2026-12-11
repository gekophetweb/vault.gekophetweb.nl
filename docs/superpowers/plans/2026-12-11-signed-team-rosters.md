# Signed Team Rosters Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Members take a team key, or a change to a team's members or roles, only when it is signed by an admin they verified with a required, typed safety-number check.

**Architecture:** Each user gets an Ed25519 signing key and signs their own X25519 key (`keySig`). Every team change is a signed member list (`seq` chain, kept in a new `team_rosters` table) encrypted under the team key. Devices verify each list against the one before, starting from a list signed by the admin the user checked; the checked admin and the newest verified list are kept in the synced space list (`trust`). Rolled out in two releases behind a `signedRosters` switch, like the anchors.

**Tech Stack:** TypeScript monorepo (pnpm), `@noble/curves` (Ed25519, already a dependency), zod, Hono + Drizzle + Postgres (server), React (web), WXT (extension), Expo (mobile), Vitest, Playwright (e2e).

**Spec:** `docs/superpowers/specs/2026-12-11-signed-team-rosters-design.md`. Read it in full before any task; section numbers below (§) refer to it.

## Global Constraints

- All tests run in the dev tools container: `docker compose -f docker/compose.dev.yml up -d --wait db`, then `docker compose -f docker/compose.dev.yml run --rm tools sh -c "<command>"`. Host `node_modules` don't resolve workspace packages.
- Crypto lives only in `packages/core`, with frozen JSON test vectors in `packages/core/test-vectors/` that every platform runs. Changing a label or format after its vectors are frozen locks users out.
- Domain labels, exactly: `"sign-private-key"` (AAD), `"vault/encryption-key/v1\n"` (keySig message prefix), `"vault/team-roster/v1\n"` (roster signature prefix), `"vault/safety/v1"` (safety number).
- Safety number: 12 groups of 5 digits; each device asks for two groups picked at random after both keys are fixed; a wrong entry starts a new check with new groups.
- The server never decides trust: it checks `seq` order and shape only (§5.2).
- Old roster format (`{ members: { userId, publicKey }[] }`, no `v`) must still decrypt (it is the "v1" roster).
- Commit messages: Conventional Commits as in `git log` (`feat(core): …`, `feat(server): …`). No `Co-Authored-By` or other attribution lines. Push after every commit (`git push origin HEAD`).
- Copy: one plain line saying why the check matters; never "they match" buttons.

## Review Focus

1. **A member whose device is offline or locked while several lists are added** must walk all of them on its next sync and end on the newest, not stop at the first. → test in Task 9 `walks five lists forward after being away`.
2. **An admin who is demoted or removed and then signs a list** (stale admin key) must be refused even if the signature is valid. → test in Task 2 `refuses a list signed by someone who is no longer admin in the previous list`.
3. **The confirming admin signs out or goes offline in the middle of the check**: the member's accepted state must stay "check not done", and a later check with the same admin must work. → test in Task 8 `an interrupted check leaves nothing stored`.
4. **A member whose X25519 key the server swapped under the old optional check** must block the switch-over's first signed list, not be silently carried in. → test in Task 10 `a stored publicKey without a valid keySig blocks seq 1`.
5. **Two of the user's devices completing the check with the same admin at nearly the same time** must merge without a conflict (same `a`/`k`, later `at` wins). → test in Task 3 `two checks of the same admin merge without conflict`.

---

## File Structure

| File | Responsibility |
|---|---|
| `packages/core/src/sign-keys.ts` (new) | Ed25519 keypair create/open, `keySig` sign/verify |
| `packages/core/src/canonical-json.ts` (new) | Deterministic JSON bytes for signing |
| `packages/core/src/signed-roster.ts` (new) | `SignedRoster` types, seal/open, `verifyRosterStep`, `verifyStartingList` |
| `packages/core/src/safety-number.ts` (new) | Safety number, group picking, typed-group check, QR payload |
| `packages/core/src/space-list.ts` | `trust` field, wire form, merge |
| `packages/core/src/account.ts`, `index.ts` | Signing keys at register; exports |
| `packages/api-client/src/schemas.ts`, `client.ts` | New fields, endpoints, `upgrade_required` |
| `apps/server/src/db/schema.ts`, `apps/server/drizzle/0015_signed_rosters.sql` | `user_keys` columns, `team_rosters` table, `teams.roster_seq` |
| `apps/server/src/account/routes.ts` | `PUT /sign-key`, login returns sign keys |
| `apps/server/src/teams/rosters.ts` (new) | `team_rosters` writes, `GET /rosters`, `GET /confirming-admin`, enforcement helper |
| `apps/server/src/teams/members.ts`, `routes.ts`, `rotate.ts` | `seq` on create/confirm/role/rotate, removal inside rotate |
| `packages/vault-client/src/roster-trust.ts` (new) | Per-team trust state: starting list, forward walk, conflict |
| `packages/vault-client/src/team-check.ts` (new) | Admin- and member-side check sessions |
| `packages/vault-client/src/account.ts`, `team-space.ts`, `rotation.ts` | Wiring: sign on every change, gate keys on trust |
| `apps/web/src/components/SafetyCheck.tsx` (new), `ConfirmMember.tsx`, `routes/teams.tsx`, `routes/team-settings.tsx` | Check screens, waiting state, sign-first-list banner |
| `apps/extension/src/handlers.ts`, `views.ts` | Waiting state, link to web |
| `apps/mobile/app/team-check.tsx` (new), `apps/mobile/src/session.ts` | Member-side check with typed groups or QR scan |
| `e2e/tests/teams-signed.spec.ts` (new) | End to end |

---

### Task 1: Signing keys and keySig (core)

**Files:**
- Create: `packages/core/src/sign-keys.ts`, `packages/core/test/sign-keys.test.ts`
- Modify: `packages/core/src/account.ts` (`createAccount`), `packages/core/src/index.ts`, `packages/core/test-vectors/sign-keys.json` (new), the vector generator used for `team.json`

**Interfaces:**
- Produces:
  - `type SignKeys = { publicKey: Uint8Array; privateKey: Uint8Array }`
  - `type SignKeysUpload = { signPublicKey: string; signPrivateKeyEnc: EncString; keySig: string }`
  - `createSignKeys(accountKey: Uint8Array, userId: string | null, encPublicKey: Uint8Array): Promise<{ upload: SignKeysUpload; keys: SignKeys }>` — `userId` null at register (keySig then made after the id is known, see below)
  - `openSignKeys(accountKey: Uint8Array, upload: { signPublicKey: string; signPrivateKeyEnc: string }): Promise<SignKeys>` (throws `DecryptError` on mismatch, like `openUserKeys`)
  - `signEncryptionKey(sign: SignKeys, userId: string, encPublicKey: Uint8Array): string`
  - `verifyEncryptionKey(signPublicKey: Uint8Array, userId: string, encPublicKey: Uint8Array, keySig: string): boolean`
  - `AccountRegistration.signKeys?: { signPublicKey: string; signPrivateKeyEnc: EncString }`; `AccountSecrets.signKeys: SignKeys`

Register has no user id yet, so `keySig` is not sent at register; it is uploaded on first unlock (Task 7) for every account, new or old. *(builder call recorded here: keeps one upload path)*

- [ ] **Step 1: Write the failing tests** in `sign-keys.test.ts`:
  - `createSignKeys` → `openSignKeys` round-trips; wrong account key throws `DecryptError`; a `signPublicKey` not matching the private key throws.
  - `verifyEncryptionKey` is true for the signed `(userId, key)`, false for another userId, another key, or a flipped signature bit.
  - Vectors: `sign-keys.json` entries `{ seed, userId, encPublicKey, signPublicKey, keySig }` verify and reproduce (Ed25519 is deterministic).
  - `createAccount()` returns `registration.signKeys` and `secrets.signKeys` that open with `secrets.accountKey`.
- [ ] **Step 2: Run, expect FAIL** — `pnpm --filter @vault/core exec vitest run test/sign-keys.test.ts` → module not found.
- [ ] **Step 3: Implement** with `ed25519` from `@noble/curves/ed25519.js`; private key wrapped with `wrapKey(accountKey, priv, utf8("sign-private-key"))`; keySig message `utf8("vault/encryption-key/v1\n") ‖ utf8(userId) ‖ 0x00 ‖ encPublicKey`. Generate and freeze `sign-keys.json` with the existing vector generator pattern.
- [ ] **Step 4: Run, expect PASS**, plus `pnpm --filter @vault/core test`.
- [ ] **Step 5: Commit** `feat(core): Ed25519 signing keys and signed encryption keys`

### Task 2: Signed member lists (core)

**Files:**
- Create: `packages/core/src/canonical-json.ts`, `packages/core/src/signed-roster.ts`, `packages/core/test/signed-roster.test.ts`, `packages/core/test-vectors/signed-roster.json`
- Modify: `packages/core/src/team.ts` (`decryptTeamRoster` accepts v1 and v2), `index.ts`

**Interfaces:**
- Consumes: Task 1 `SignKeys`, `verifyEncryptionKey`; `teamKeyAnchor` from `team.ts`.
- Produces:
  - `type RosterMember = { userId: string; publicKey: string; signPublicKey: string; keySig: string; role: "admin" | "member" }`
  - `type SignedRosterBody = { v: 2; teamId: string; seq: number; keyVersion: number; keyCommit: string; prevHash: string | null; members: RosterMember[]; signer: string }`
  - `type SignedRoster = { body: SignedRosterBody; sig: string }`
  - `canonicalJson(value: unknown): Uint8Array` (sorted keys, no whitespace, members pre-sorted by `userId`)
  - `signRoster(body: Omit<SignedRosterBody, "keyCommit" | "v">, teamKey: Uint8Array, sign: SignKeys): Promise<SignedRoster>`
  - `rosterHash(r: SignedRoster): string` (b64url SHA-256 of canonical `{body, sig}`)
  - `encryptSignedRoster(teamKey, ref: TeamRef, r: SignedRoster): Promise<EncString>` / `decryptAnyRoster(teamKey, ref, enc): Promise<SignedRoster | TeamRoster>`
  - `verifyRosterStep(prev: SignedRoster, next: SignedRoster, nextTeamKey: Uint8Array): Promise<RosterCheck>` where `type RosterCheck = { ok: true } | { ok: false; reason: "signature" | "not_admin" | "seq" | "prev_hash" | "key_commit" | "key_version" | "key_sig" | "team" }` — the six checks of §5.2 plus `teamId` equality.
  - `verifyStartingList(list: SignedRoster, prev: SignedRoster | null, teamKey: Uint8Array, opts: { checkedAdmin: { userId: string; signPublicKey: Uint8Array }; me: { userId: string; publicKey: string; signPublicKey: string }; mustAddMe: boolean }): Promise<RosterCheck | { ok: false; reason: "not_checked_admin" | "not_me" | "not_added" }>` (§5.4 starting-list rules; `mustAddMe` false for a re-check and for the switch-over's `seq 1`)

- [ ] **Step 1: Write the failing tests**, one per refusal, each building a valid `prev`/`next` pair then breaking one thing:
  - `accepts a valid next list` → `{ ok: true }`
  - `refuses a bad signature` → `signature`
  - `refuses a list signed by someone who is no longer admin in the previous list` → `not_admin` (Review Focus 2: signer is in `prev` as `member`, signature valid)
  - `refuses a skipped or repeated seq` → `seq`; `refuses a wrong prevHash` → `prev_hash`; `refuses a keyCommit for another key` → `key_commit`; `refuses a keyVersion jump of 2` → `key_version`; `refuses a member with a bad keySig` → `key_sig`
  - `verifyStartingList`: `not_checked_admin` when signed by another admin; `not_me` when my keys differ; `not_added` when I'm already in `prev` and `mustAddMe`.
  - `canonicalJson` gives identical bytes for objects with keys in different order; vectors in `signed-roster.json` reproduce `sig` and `rosterHash`.
  - `decryptAnyRoster` still opens an old v1 roster from `team.json` vectors.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** Signed message: `utf8("vault/team-roster/v1\n") ‖ canonicalJson(body)`. `keyCommit = teamKeyAnchor(teamKey, { teamId, keyVersion })`.
- [ ] **Step 4: Run, expect PASS** (whole core suite).
- [ ] **Step 5: Commit** `feat(core): signed team member lists`

### Task 3: Safety number and the `trust` space-list field (core)

**Files:**
- Create: `packages/core/src/safety-number.ts`, `packages/core/test/safety-number.test.ts`
- Modify: `packages/core/src/space-list.ts`, `packages/core/test/space-list.test.ts`, `packages/core/test-vectors/space-list.json`

**Interfaces:**
- Produces:
  - `safetyNumber(a: Uint8Array, b: Uint8Array): string[]` — 12 strings of 5 digits. `ikm = SHA-256(utf8("vault/safety/v1") ‖ lower(a,b) ‖ higher(a,b))` (byte-wise comparison); `bytes = HKDF-SHA256(ikm, info "vault/safety/v1/digits", 60)`; group `i` = big-endian unsigned integer of `bytes[5i .. 5i+5)` mod 100000, zero-padded to 5 digits. Frozen in `safety-number.json` vectors.
  - `pickGroups(random: () => number): [number, number]` (two distinct indexes 0–11)
  - `checkGroups(number: string[], picked: [number, number], typed: [string, string]): boolean` (whitespace-insensitive, constant-time compare)
  - `safetyQrPayload(number: string[]): string` = `"vault-safety:1:" + number.join("")`; `checkQrPayload(number, payload): boolean`
  - `type TeamTrust = { a: string; k: string; s?: number; h?: string; at: string }`; `SpaceListEntry.trust?: TeamTrust`
  - `mergeTrust(a?: TeamTrust, b?: TeamTrust): { trust?: TeamTrust; needsChainCheck: boolean; conflict: boolean }` — later `at` with a different `a`/`k` replaces (a new check); same `a`/`k`: keep the higher `s` but set `needsChainCheck` (the device verifies before using it, Task 9); same `s` different `h` → `conflict`.
- Wire form `trust: { a, k, s?, h?, at }`; personal-vault entries carry a same-length dummy so padding hides the kind (§5.5). Old apps treat entries with `trust` as opaque, which is why Task 13 gates writing.

- [ ] **Step 1: Write the failing tests**: vectors for `safetyNumber` (same output for `(a,b)` and `(b,a)`; 12×5 digits); `checkGroups` true for the right digits, false for one wrong digit; `pickGroups` never returns the same index twice over 1000 runs; space-list round-trip with `trust`; merge cases: `a new check replaces an older one`, `two checks of the same admin merge without conflict` (Review Focus 5), `same s with different h is a conflict`, `higher s needs a chain check`, `one side lacking trust never loses it`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** `feat(core): safety numbers and team trust in the space list`

### Task 4: API schemas and client (api-client)

**Files:**
- Modify: `packages/api-client/src/schemas.ts`, `packages/api-client/src/client.ts`, `packages/api-client/test/*.test.ts`

**Interfaces:**
- Produces (all optional on reads so release-A servers and clients interoperate):
  - `UserKeysDto` + `signPublicKey?: B64url32`, `signPrivateKeyEnc?: EncStringIn`, `keySig?: string`
  - `PutSignKeyRequest = { signPublicKey, signPrivateKeyEnc, keySig }`; client `putSignKey(b)` → `PUT /api/account/sign-key`
  - `TeamMemberDto` + `signPublicKey?`, `keySig?`; `MemberPublicKeyResponse` + `signPublicKey?`, `keySig?`
  - `TeamDto` + `rosterSeq?: number | null`
  - `CreateTeamRequest`, `ConfirmMemberRequest`, `SetMemberRoleRequest`, `RotateTeamRequest` + `rosterSeq?: number` (the new list's `seq`); `RotateTeamRequest` + `removeUserIds?: Uuid[]`
  - `TeamRosterDto = { seq, keyVersion, rosterEnc }`; `TeamRostersResponse = { rosters: TeamRosterDto[] }`; client `teamRosters(id, since)` → `GET /api/teams/:id/rosters?since=`
  - `ConfirmingAdminResponse = { userId, email, signPublicKey }`; client `confirmingAdmin(teamId)` → `GET /api/teams/:id/confirming-admin`
  - error code `upgrade_required` (HTTP 426) in the error-code union
- [ ] **Step 1: Failing schema tests** for each new field (accepted, and rejected when malformed: `rosterSeq: 0`, `signPublicKey` not 32 bytes).
- [ ] **Step 2: FAIL. Step 3: Implement. Step 4: PASS** (`pnpm --filter @vault/api-client test`).
- [ ] **Step 5: Commit** `feat(api-client): signing keys, signed rosters and check endpoints`

### Task 5: Server — signing keys

**Files:**
- Modify: `apps/server/src/db/schema.ts` (`user_keys`: `sign_public_key`, `sign_private_key_enc`, `key_sig`, all nullable), `apps/server/src/account/routes.ts`, `apps/server/src/auth/routes.ts` (login answer), `apps/server/src/teams/members.ts` (members view and public-key route)
- Create: `apps/server/drizzle/0015_signed_rosters.sql` (Task 6 adds to the same migration; generate with drizzle-kit and keep the meta snapshot), `apps/server/test/sign-keys.test.ts`

**Interfaces:**
- Consumes: Task 4 schemas.
- Produces: `PUT /api/account/sign-key` (204; `409 conflict` if the user already has one; `409 no_keys` without an X25519 key); login `keys` includes the three new fields when set.
- [ ] **Step 1: Failing tests**: upload once → 204, second upload → 409; login returns the fields; admin members view and `public-key` return `signPublicKey`/`keySig`; plain members still don't see them.
- [ ] **Step 2: FAIL. Step 3: Implement** (server stores, never verifies `keySig`). **Step 4: PASS** (`cd apps/server && pnpm exec vitest run`).
- [ ] **Step 5: Commit** `feat(server): store signing keys`

### Task 6: Server — signed list chain and endpoints

**Files:**
- Create: `apps/server/src/teams/rosters.ts`, `apps/server/test/team-rosters.test.ts`
- Modify: `schema.ts` (`team_rosters (team_id, seq, key_version, roster_enc, created_at)`, PK `(team_id, seq)`, FK cascade; `teams.roster_seq integer null`), the 0015 migration, `members.ts` (confirm, PATCH role, DELETE member), `routes.ts` (create, rotate), `rotate.ts`, `apps/server/src/config.ts` (`requireSignedRosters: boolean`, env `REQUIRE_SIGNED_ROSTERS`, default false)

**Interfaces:**
- Consumes: Task 4 schemas.
- Produces:
  - `appendRoster(t, teamId, seq, keyVersion, rosterEnc): Promise<void>` — in the caller's transaction, under the team row lock: `409 conflict` unless `seq === (teams.roster_seq ?? 0) + 1`; writes `team_rosters`, `teams.roster_enc`, `teams.roster_seq`.
  - `requireSigned(c, team, rosterSeq?)`: when `config.requireSignedRosters` and `team.roster_seq !== null` and the request has no `rosterSeq` → `426 upgrade_required`.
  - Create/confirm/PATCH role/rotate: with `rosterSeq`, call `appendRoster` in the same transaction as the change; without it, today's behaviour (the `baseRosterEnc` compare-and-swap stays for unsigned teams).
  - Rotate with `removeUserIds`: deletes those memberships (admin-only, last-admin rule as in DELETE) in the rotate transaction, then requires `members` to equal the remaining confirmed members.
  - `GET /:id/rosters?since=<seq>` (confirmed members): rows with `seq > since`, oldest first.
  - `GET /:id/confirming-admin` (the caller must be `accepted` in the team): the admin who last fetched this member's public key for confirming *(server remembers `team_members.confirming_admin_id`, set by the admin's `GET …/public-key`)*; `404` otherwise. Returns only `userId`, `email`, `signPublicKey`.
- [ ] **Step 1: Failing tests**: seq CAS (`seq` 1 then 3 → 409; two confirms racing → one 409); `team_rosters` rows kept across rotations and served `since`; role change with list applies both, a stale `rosterSeq` applies neither; rotate with `removeUserIds` removes and re-keys in one transaction; `426` only when the flag is on and the team has a signed list; confirming-admin: accepted member gets the admin who fetched their key, a confirmed member and an outsider get 404.
- [ ] **Step 2: FAIL. Step 3: Implement. Step 4: PASS** (full server suite).
- [ ] **Step 5: Commit** `feat(server): keep the signed member list chain`

### Task 7: vault-client — signing keys on unlock

**Files:**
- Modify: `packages/vault-client/src/account.ts` (`open`, `unlock`), `packages/vault-client/test/fake-api.ts`, `packages/vault-client/test/account.test.ts`

**Interfaces:**
- Consumes: Task 1, Task 4 `putSignKey`.
- Produces: `VaultAccount.signKeys(): SignKeys` (throws when locked); on unlock, if `keys.signPublicKey` is absent: `createSignKeys` with the X25519 public key **this device opened** (`openUserKeys`), `signEncryptionKey`, `putSignKey`; on `409` reload and `openSignKeys`. If present: `openSignKeys`, and re-check `verifyEncryptionKey` for the own key; a mismatch is a `sign_key_mismatch` account error (the server swapped something).
- [ ] **Step 1: Failing tests**: first unlock uploads once; second unlock doesn't; a server returning someone else's `signPublicKey` gives `sign_key_mismatch`; the uploaded `keySig` verifies for the device's own X25519 key even when the fake server serves a different `publicKey`.
- [ ] **Step 2: FAIL. Step 3: Implement. Step 4: PASS. Step 5: Commit** `feat(vault-client): upload signing keys on unlock`

### Task 8: vault-client — the check sessions

**Files:**
- Create: `packages/vault-client/src/team-check.ts`, tests in `packages/vault-client/test/team-check.test.ts`
- Modify: `account.ts` (`confirm` replaced, new `checkWithAdmin`)

**Interfaces:**
- Consumes: Task 3 safety functions, Task 4 `confirmingAdmin`, member public-key route.
- Produces:
  - `type CheckSession = { groups: string[]; ask: [number, number]; qr: string; submit(typed: [string, string]): Promise<boolean>; submitQr(payload: string): Promise<boolean> }` — `groups` is what this device shows the other person; `ask` is what it asks its own user to type; a failed submit re-picks `ask`.
  - Admin: `VaultAccount.confirm(teamId, userId): Promise<CheckSession & { commit(): Promise<void> }>` — `commit` throws `check_required` until a submit returned true; it verifies the member's `keySig` against their `signPublicKey` before showing anything (`member_key_unsigned` error otherwise).
  - Member: `VaultAccount.checkWithAdmin(teamId): Promise<CheckSession>` — uses `confirmingAdmin`; a passed check writes `trust: { a, k, at }` to the space list (Task 9 reads it).
- [ ] **Step 1: Failing tests**: admin `commit` before a passed check → `check_required`; wrong groups → false and new `ask`; right groups → `commit` signs and seals; a server-swapped `signPublicKey` on either side → numbers differ, the other side's digits never pass; `an interrupted check leaves nothing stored` (Review Focus 3: member device locked between start and submit → no `trust` written; a new `checkWithAdmin` works); QR payload from the other side passes.
- [ ] **Step 2: FAIL. Step 3: Implement. Step 4: PASS. Step 5: Commit** `feat(vault-client): required safety-number check on both sides`

### Task 9: vault-client — trusting lists and keys

**Files:**
- Create: `packages/vault-client/src/roster-trust.ts`
- Modify: `team-space.ts` (`verifyPending`, `verifyFirst`, `trustFirst`), `account.ts` (`applySpaceList`, `activate`, `createSpace`, `setRole`, `remove`), `rotation.ts` (`rotateOnce`), `packages/vault-client/test/account.test.ts`

**Interfaces:**
- Consumes: Tasks 2, 3, 6, 8.
- Produces:
  - `class RosterTrust { constructor(teamId: string, me: { userId: string; publicKey: string; signPublicKey: string }); current(): SignedRoster | null; adopt(lists: { seq: number; keyVersion: number; rosterEnc: string }[], keyFor: (v: number) => Promise<Uint8Array | null>, trust: TeamTrust): Promise<RosterTrustResult> }` with `type RosterTrustResult = { state: "trusted"; roster: SignedRoster } | { state: "waiting_check"; admin?: string } | { state: "conflict" } | { state: "broken"; reason: string }`
  - `TeamSpace` takes a new key only when `RosterTrust.current()` has `keyCommit` for it (replaces the "chain walk ends in the held key" rule as the trust decision; the key links stay for opening older items).
  - `TeamView.trustState: "trusted" | "waiting_check" | "conflict" | "legacy"` for the UIs (`legacy` = team has no signed list yet, Task 10).
  - Admin changes: `createTeam` signs `seq 1`; `confirm.commit` signs `seq+1`; `setRole` signs `seq+1` and sends `rosterSeq`; `remove` becomes one `rotateTeam` with `removeUserIds` and the signed list; `rotateOnce` builds members from `RosterTrust.current()`, never the server view.
  - Space list: after each verified step write `trust.s/h`; on `mergeTrust(...).needsChainCheck` verify forward before using; `conflict` → `team_trust_conflict`, team closed, `trustState: "conflict"`.
- [ ] **Step 1: Failing tests** (hostile-server describe blocks, fake server):
  - `the H1 forgery is refused`: B removed by A; fake server + B's key forge `v+1` with a list signed by B → C keeps `v`, `lastError` `team_key_untrusted`, never writes under `K′`.
  - `a server promoting someone to admin without a list is ignored`: server flips role; that person's signed list is refused (`not_admin`).
  - `walks five lists forward after being away` (Review Focus 1).
  - `a new device of a checked account opens the team without a prompt`.
  - `a list from another device with a higher s that doesn't chain is a conflict`; resolution: a new check clears it.
  - `remove signs and rotates in one request`; a crash between is impossible (one request).
- [ ] **Step 2: FAIL. Step 3: Implement. Step 4: PASS** (full vault-client suite; existing hostile-server tests must keep passing or be updated where the spec changes the rule, each change noted in the commit body).
- [ ] **Step 5: Commit** `feat(vault-client): take team keys only from signed member lists`

### Task 10: vault-client — switching existing teams over

**Files:**
- Modify: `account.ts`, `roster-trust.ts`, tests

**Interfaces:**
- Produces:
  - `VaultAccount.firstListDraft(teamId): Promise<{ members: RosterMember[]; blocked: { userId: string; email: string; reason: "no_sign_key" | "key_unsigned" }[] }>` (admin)
  - `VaultAccount.signFirstList(teamId): Promise<void>` — refuses while `blocked` is non-empty; uses the member keys from the **old roster** plus each member's `keySig`/`signPublicKey` from the members view, verified with `verifyEncryptionKey`.
  - Members of a `legacy` team keep the held key; after `seq 1` exists and before their check: `trustState: "waiting_check"`, held key still usable, **no new key or list taken**. Their check uses the `seq 1` signer; `verifyStartingList` with `mustAddMe: false`.
- [ ] **Step 1: Failing tests**: `a stored publicKey without a valid keySig blocks seq 1` (Review Focus 4); unchecked member reads and writes with the held key after `seq 1`; a rotation before their check closes the team for them until they check; after the check they take the new key.
- [ ] **Step 2: FAIL. Step 3: Implement. Step 4: PASS. Step 5: Commit** `feat(vault-client): switch existing teams to signed member lists`

### Task 11: Web — check screens and states

**Files:**
- Create: `apps/web/src/components/SafetyCheck.tsx`, `apps/web/src/components/SafetyCheck.test.tsx`
- Modify: `apps/web/src/components/ConfirmMember.tsx`, `apps/web/src/routes/teams.tsx`, `apps/web/src/routes/team-settings.tsx`, `apps/web/src/test/fake-server.ts`, related tests

**Interfaces:**
- Consumes: Task 8 `CheckSession`, Task 9 `trustState`, Task 10 drafts.
- Produces: `<SafetyCheck session={CheckSession} otherName={string} onPassed={() => void} />` — shows the 12 groups and a QR code (existing QR dependency if present, else `qrcode` package) of `session.qr`, two inputs labelled "Group N", a submit; wrong entry shows "Those digits don't match. Ask again — you'll get two new groups." 
- Screens: Confirm (admin) embeds `SafetyCheck` and enables "Confirm" only after `onPassed`; Teams page shows accepted invites with "Check with <admin email>" (member side); `waiting_check` teams show "Waiting for your check with <admin>"; `conflict` shows the §5.5 copy with "Check again"; team settings show the "Sign this team's member list" banner for `legacy` teams (admin), listing `blocked` members.
- [ ] **Step 1: Failing component tests** for each state and for "Confirm disabled until passed". **Step 2: FAIL. Step 3: Implement. Step 4: PASS** (`cd apps/web && pnpm exec vitest run`). **Step 5: Commit** `feat(web): safety-number check for team members`

### Task 12: Extension and phone app

**Files:**
- Modify: `apps/extension/src/handlers.ts`, `apps/extension/src/views.ts`, tests; `apps/mobile/src/session.ts`, `apps/mobile/src/views.ts`
- Create: `apps/mobile/app/team-check.tsx` (member side only: typed groups or QR scan via the existing `scan.tsx` camera code), `apps/mobile/src/team-check.test.ts`

**Interfaces:**
- Consumes: Task 8 `checkWithAdmin`, Task 9 `trustState`.
- Produces: extension lists `waiting_check`/`conflict` teams with "Open the web app to check with <admin>"; phone app lists them with a "Check now" button opening `team-check`.
- [ ] **Step 1: Failing tests** (extension views, mobile session/view tests). **Step 2: FAIL. Step 3: Implement. Step 4: PASS** (extension in container; mobile with `pnpm --dir apps/mobile test` after its own install). **Step 5: Commit** `feat(apps): team check states in the extension and phone app`

### Task 13: Rollout switch (release A / release B)

**Files:**
- Modify: `packages/vault-client/src/account.ts` (`AccountOptions.signedRosters?: boolean`, default `false`), web/extension/mobile session setup (pass nothing in release A), `apps/server/src/config.ts` (Task 6 flag), `.env.example`, `docs/deploy.md`, the spec §5.7 status line

**Interfaces:**
- With `signedRosters: false` (release A): upload sign keys (Task 7), read/keep/merge `trust`, store and serve lists; **don't** require checks, sign lists or gate keys; never write `trust`.
- With `true` (release B): everything above on. Default flips to `true` in a separate later commit once release-A builds of the extension and Android app are out (as the anchors did).
- [ ] **Step 1: Failing tests**: release-A account never writes `trust` and still takes keys by the old rule; release-B account requires the check. **Step 2: FAIL. Step 3: Implement. Step 4: PASS. Step 5: Commit** `feat(vault-client): release switch for signed member lists`

### Task 14: End to end and full verification

**Files:**
- Create: `e2e/tests/teams-signed.spec.ts`; modify `e2e/tests/helpers.ts` if a two-browser helper is needed

- [ ] **Step 1: Write the e2e**: admin creates team, invites B; B accepts; both open the check (two browser contexts), each types the other's two groups; admin confirms; B opens the team and sees an item; admin removes B; C (third member) still opens the team on the new key.
- [ ] **Step 2: Run** `sh docker/e2e.sh` → PASS.
- [ ] **Step 3: Run everything**: `pnpm test`, `pnpm typecheck`, `pnpm lint` in the container, plus `pnpm --dir apps/mobile test` → all PASS.
- [ ] **Step 4: Commit** `test(e2e): signed team member lists end to end`
