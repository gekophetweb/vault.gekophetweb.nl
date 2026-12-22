# Signing Key Rotation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every account-key change also replaces the Ed25519 signing key, so whoever had the old account key can no
longer vouch for keys as the user, and teammates take the user's new keys only after a safety-number check.

**Architecture:** `rotateAccountKey` makes a new signing key next to the new X25519 keypair and the server swaps
both in the commit. Teammates' admins re-confirm the user (a new `reconfirm` check and signed list). A sole admin
signs a two-list hand-over in the same commit, and members re-check with them. Own devices learn their former
signing keys from the encrypted space list. Everything is behind `rotateSignKey` (default off).

**Tech Stack:** TypeScript, pnpm workspace, vitest (core, vault-client, server, web, extension), jest (mobile),
Hono + Drizzle + Postgres (server), @noble/curves Ed25519, zod.

**Spec:** `docs/superpowers/specs/2026-12-21-signing-key-rotation-design.md` (read it with this plan).

## Global Constraints

- Flag: `AccountOptions.rotateSignKey?: boolean`, default `false`. Web build env `VITE_ROTATE_SIGN_KEY`
  (`"1"`/`"true"` on), wired like `signedRostersFromEnv`. Extension and mobile pass the same option from their
  build config. Teammates' rules (Task 6) and the user's own change (Task 8) are both gated by it.
- Signing keys are b64url Ed25519 public keys (32 bytes); `signKeyHash` and `keySig` (`signEncryptionKey`) as in
  `packages/core/src/sign-keys.ts`. AAD for the wrapped signing key stays `"sign-private-key"`.
- The old signing private key is used only to sign hand-over lists (Task 8), in memory, before the commit, and is
  wiped (`fill(0)`) right after. It is never stored or uploaded again.
- New `VaultError` codes (exported from `packages/vault-client/src/index.ts`):
  `RECONFIRM_NEEDED = "reconfirm_needed"`, `MEMBER_REKEY_NEEDED = "member_rekey_needed"`,
  `HANDOVER_REFUSED = "handover_refused"`.
- New server audit events: `sign_key_replaced`, `team_reconfirmed`.
- Space list: former signing keys go in `opaque` under the key `former-sign-key:<b64url public key>` with value
  `{ at: <ISO time> }`. Opaque entries already survive older clients and merges.
- Deviation from the design, recorded in Task 11: no `recheck_needed` server column. "Needs re-confirm" is derived
  on the admin's device: members view `signPublicKey` ≠ the trusted list's entry. Teams in re-check are closed on
  members' devices, like any re-check today.
- Never commit to `main`; work on `feature/signing-key-rotation` off `develop` (after `feature/login-teams-review-2` is merged into it: Task 8 builds on its rotation refusal). No `Co-Authored-By` trailers.
- Server tests need Postgres (`TEST_DATABASE_URL`, default `postgres://vault:vault@db:5432/vault_test`): run them
  inside the compose stack (`docker compose run --rm server pnpm test`) or point `TEST_DATABASE_URL` at a local db.

## Review Focus

1. **The device dies right after the commit.** The hand-over lists and the new keys are on the server, but this
   device never reopened. The user's other devices must accept their own hand-over through the former key in the
   space list, which goes up re-encrypted in the same commit. → Task 8, test "another device of the account opens
   the team after a hand-over it didn't sign".
2. **Sole admin of a team this device can't open** (closed, waiting for a check, or outside the IP allowlist with no
   held key). No hand-over can be signed: the change must be refused (`HANDOVER_REFUSED`), naming the team, not
   leave a team nobody can sign for. → Task 8, test "refuses when a team it alone administers isn't open here".
3. **The server withholds the second hand-over list.** Members re-check on the newest list they see: the first
   hand-over list, signed by the old key. That must fail, not root trust on it. → Task 5, test "a re-check on the
   first hand-over list alone is refused".
4. **A user who rotated under the 2026-12-15 rules** (same signing key, new X25519). With the flag on, teammates
   refuse that key with `MEMBER_REKEY_NEEDED` and say how to fix it ("re-encrypt again"). Neither a silent stop nor
   taking the key. → Task 6, test "a new encryption key under the unchanged signing key asks the member to re-encrypt".
5. **Re-confirm against a key the server swapped in between.** The admin's check must compare against the signing
   key the members view served **when the check started**, and the list must carry exactly that key. → Task 7,
   test "the list carries the key that was checked, not one served after".

---

### Task 1: Core: a new signing key with the new keypair

**Files:**
- Modify: `packages/core/src/account-rekey.ts`
- Modify: `packages/core/src/index.ts` (export), `packages/core/test/public-api.test.ts` (export list)
- Test: `packages/core/test/account-rekey.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type ReplacedAccountKeys = ReplacedUserKeys & {
    signPublicKey: string;            // new Ed25519 public key, b64url
    signPrivateKeyEnc: EncString;     // under the new account key, AAD "sign-private-key"
    /** The old signing key, opened: the caller signs hand-overs with it, then wipes it. */
    oldSign: SignKeys;
  };
  export async function replaceAccountKeys(
    oldAccountKey: Uint8Array, newAccountKey: Uint8Array, userId: string,
    current: { publicKey: string; privateKeyEnc: string; signPublicKey: string; signPrivateKeyEnc: string },
    teams: readonly HeldTeamKey[],
  ): Promise<ReplacedAccountKeys>;
  ```
  `keySig` is signed by the **new** signing key. `replaceUserKeys` stays as it is (flag off).

- [ ] **Step 1: Write the failing test** `"replaceAccountKeys: new signing key, keySig by it, team keys resealed; the old key is handed back open"`
  - `openSignKeys(newKey, r)` public key equals `fromB64url(r.signPublicKey)` and differs from the current one.
  - `verifyEncryptionKey(fromB64url(r.signPublicKey), userId, fromB64url(r.publicKey), r.keySig) === true`.
  - Under the **old** signing key the same `keySig` does not verify.
  - `r.oldSign.publicKey` equals the current signing public key.
  - Every team key in `r.teamKeys` opens with the new private key to the same bytes as before.
  - Throws `DecryptError` when `oldAccountKey` is wrong.
- [ ] **Step 2: Run it and see it fail.** `pnpm --filter @vault/core test -- account-rekey` → FAIL (`replaceAccountKeys` is not exported).
- [ ] **Step 3: Implement `replaceAccountKeys`.** Reuse `replaceUserKeys`'s body; sign with `createSignKeys(newAccountKey)`. Wipe the old X25519 key and the new private keys in `finally`, but not `oldSign`. On any throw, also wipe `oldSign`.
- [ ] **Step 4: Run the core tests.** `pnpm --filter @vault/core test` → all pass, public-api list updated.
- [ ] **Step 5: Commit.** `feat(core): replaceAccountKeys makes a new signing key with the new keypair`

### Task 2: Vault-client: former signing keys in the space list

**Files:**
- Modify: `packages/vault-client/src/space-list-sync.ts`
- Test: `packages/vault-client/test/space-list.test.ts`

**Interfaces:**
- Produces (on `SpaceListSync`):
  - `addFormerSignKey(signPublicKey: string, at: string): void`, which marks the list pending upload.
  - `formerSignKeys(): ReadonlySet<string>`
- Opaque key format: see Global Constraints. The merge is a union (already so for opaque keys: verify, don't rewrite).

- [ ] **Step 1: Write the failing tests**
  - `"a former signing key is kept, survives a reload, a merge with another device's list and an older client's upload"`.
    `formerSignKeys()` holds the key after each: `load(cacheFields())`; `receive` of a list from another device
    without it; `receive` of a list whose `opaque` came back unchanged through a client that can't read it.
  - `"an opaque entry that isn't a b64url 32-byte key is ignored"`: `formerSignKeys()` leaves out
    `former-sign-key:xyz` and `former-sign-key:<43 chars that decode to 31 bytes>`.
- [ ] **Step 2: Run them and see them fail.** `pnpm --filter @vault/vault-client test -- space-list` → FAIL.
- [ ] **Step 3: Implement both methods.** Validate with `safeB64url` and a 32-byte length.
- [ ] **Step 4: Run the vault-client tests.** `pnpm --filter @vault/vault-client test` → all pass.
- [ ] **Step 5: Commit.** `feat(vault-client): keep the account's former signing keys in the space list`

### Task 3: Server: the commit replaces the signing key and appends hand-overs

**Files:**
- Modify: `packages/api-client/src/schemas.ts` (`CommitKeyRotationRequest`)
- Modify: `apps/server/src/account/key-rotation.ts`, `apps/server/src/audit.ts` (event name)
- Test: `apps/server/test/key-rotation.test.ts`

**Interfaces:**
- Produces, new optional fields on `CommitKeyRotationRequest`:
  - `signPublicKey: B64url32.optional()`. When set, `signPrivateKeyEnc` is the new key's and `keySig` (required
    then) must verify `publicKey` under **this** key, not the stored one.
  - `handovers: z.array(z.object({ teamId: Uuid, keyVersion: z.number().int().positive(), lists: z.array(z.object({ seq: z.number().int().positive(), rosterEnc: RosterEnc })).length(2) })).max(MAX_TEAMS_PER_USER).optional()`.
    Allowed only with `signPublicKey`.
- Server behaviour, in the commit transaction:
  - After `swapTeamKeys` (team rows already locked), for each hand-over: the caller is a confirmed, non-suspended
    admin of the team, and `keyVersion` is the team's current one. Then `appendRoster(tx, teamId, seq, keyVersion, rosterEnc, userId)` for both lists in order. Any failure throws `Stale` (409, the client retries).
  - `userKeys` is updated with the new `signPublicKey`, `signPrivateKeyEnc` and `keySig`.
  - `audit(..., "sign_key_replaced")` after the commit.
  - The owner's mail after a commit with `signPublicKey` (the existing account-key-changed notice, or a new
    `notifySignKeyReplaced` if there is none) adds: `"Your teammates will ask to check the safety number with you again."`

- [ ] **Step 1: Write the failing tests**
  - `"a commit with a new signing key replaces it; keySig must verify under the new key, not the old"`. The stored
    `signPublicKey` equals the new key. A body whose `keySig` was made by the old key → 400 `validation` (as
    `BadKeys` today: assert the same status and code the existing "refuses a key the account's signing key didn't
    vouch for" test asserts), with nothing changed.
  - `"hand-over lists are appended at the next two seqs under the team lock; a stale seq rolls the whole commit back"`.
    The `team_rosters` rows exist with `appended_by` = user. With seq = head + 2 → 409, and the account key version
    is unchanged.
  - `"a hand-over for a team the caller isn't an admin of is refused and changes nothing"` → 409.
  - `"PUT /account/sign-key still can't replace an existing key"` → 409 (regression).
  - Audit has `sign_key_replaced`.
- [ ] **Step 2: Run them and see them fail.** `docker compose run --rm server pnpm test -- key-rotation` → FAIL.
- [ ] **Step 3: Implement the schema fields and the server checks above.**
- [ ] **Step 4: Run the server suite.** `docker compose run --rm server pnpm test` → all pass.
- [ ] **Step 5: Commit.** `feat(server): key-rotation commit can replace the signing key and append hand-over lists`

### Task 4: Server: the re-confirm route

**Files:**
- Modify: `apps/server/src/teams/members.ts`, `packages/api-client/src/schemas.ts`, `packages/api-client/src/client.ts`
- Test: `apps/server/test/team-members.test.ts`

**Interfaces:**
- Produces:
  - `POST /api/teams/:id/members/:userId/reconfirm`, body `ReconfirmMemberRequest = { rosterSeq, keyVersion, rosterEnc }`, 204.
  - Client: `api.reconfirmMember(teamId: string, userId: string, b: ReconfirmMemberRequest): Promise<void>`.
- Rules:
  - `lockAsAdmin` and `confirmLimit` rate limit.
  - The target is a confirmed, non-suspended member.
  - `requireCurrentKey` applies.
  - `appendRoster(...)` (seq compare-and-swap).
  - `auditIn(..., "team_reconfirmed", { targetUserId })`.
  - Never touches `wrappedTeamKey` or the role.
  - A target that is the caller → 400 `validation` (nobody re-confirms themselves).

- [ ] **Step 1: Write the failing tests.**
  - `"an admin's re-confirm appends the list and is audited; the member's key and role are unchanged"`.
  - `"refused for a non-admin (403), an unconfirmed or suspended target (404), oneself (400), a stale seq (409)"`.
  - `"limited like confirms"`: the `confirmLimit` bucket is shared.
- [ ] **Step 2: Run them and see them fail.** `docker compose run --rm server pnpm test -- team-members` → FAIL.
- [ ] **Step 3: Implement the route, schema and client method.**
- [ ] **Step 4: Run the server suite.** → all pass. `pnpm --filter @vault/api-client test` → pass.
- [ ] **Step 5: Commit.** `feat(server): re-confirm a member's new signing key with a signed list`

### Task 5: Vault-client: walking a hand-over list

**Files:**
- Modify: `packages/vault-client/src/roster-trust.ts`, `packages/vault-client/src/team-space.ts`
- Test: `packages/vault-client/test/team-check.test.ts`

**Interfaces:**
- Consumes: `SpaceListSync.formerSignKeys()` (Task 2), through a new `RosterTrust` constructor parameter
  `ownFormer: () => ReadonlySet<string>`.
- Produces: `RosterTrustResult` gains `{ state: "handover"; admin: string }`.
  - **A hand-over step** is a step where `next.body.signer`'s own entry has another `signPublicKey` in `next` than
    in `cur`.
  - `adopt` returns `handover` at such a step, and the walk does not take it, **unless** `next.body.signer` is this
    user, `cur`'s entry key ∈ `ownFormer()`, and `next`'s entry key equals this device's current signing key. Then
    it is taken.
  - `team-space.ts` `walkRoster` maps `handover` to `setWaiting(result.admin, ctx.userId)`, the existing re-check
    path. The team is closed until `checkWithAdmin`.
  - `warnIfListedWithOtherKeys` no longer flags an own entry whose `signPublicKey` ∈ `ownFormer()`, and whose
    `publicKey` that former key vouched for (`ownFormerKey`).
- With the flag off: no change. `ownFormer` returns an empty set, and `handover` is never returned, so a key change
  in the signer's entry still passes the walk, as today.

- [ ] **Step 1: Write the failing tests** (FakeServer world as in `fresh-device-rollback.test.ts`).
  - `"a member's device stops at an admin's hand-over and waits for a check with them"`:
    `teamsAwaitingCheck()` → `[{ id, trustState: "waiting_check", admin: A }]`, and no key newer than the held one
    is taken.
  - `"after the check on the second hand-over list (new key) the team opens again"`: `trustState === "trusted"`,
    and `trust.s` is the second list's seq.
  - `"a re-check on the first hand-over list alone is refused"`: the server withholds list 2, so
    `checkWithAdmin` rejects with `ROSTER_INVALID`, and `trust` is unchanged.
  - `"a forged hand-over (made with the old key by someone else) fails the member's check"`: `submit` with the real
    admin's groups → `false`.
  - `"the admin's own other device takes its own hand-over through the former key"`: `team(id).trustState === "trusted"`,
    with no `LISTED_WITH_OTHER_KEYS`.
  - `"an own entry under a former signing key is not 'listed with other keys'"`, plus the regression
    `"an unknown signing key in the own entry still is"`.
- [ ] **Step 2: Run them and see them fail.** `pnpm --filter @vault/vault-client test -- team-check` → FAIL.
- [ ] **Step 3: Implement the rule in `adopt`, the `walkRoster` mapping and the `warnIfListedWithOtherKeys` change.**
  The hand-over lists in these tests are made with `nextRoster` directly, until Task 8 makes them for real.
- [ ] **Step 4: Run the vault-client tests.** → all pass.
- [ ] **Step 5: Commit.** `feat(vault-client): an admin's own key change in a list waits for the members' check`

### Task 6: Vault-client: rotation takes a changed key only through a re-confirm

**Files:**
- Modify: `packages/vault-client/src/rotation.ts`, `packages/vault-client/src/account.ts` (pass the flag)
- Test: `packages/vault-client/test/account.test.ts` (rotation section)

**Interfaces:**
- Consumes: `AccountOptions.rotateSignKey`, passed to `rotateOnce` as `i.signed.rotateSignKey: boolean`.
- Produces, with the flag on, in the `!sameKey(confirmedKey, m.publicKey)` branch:
  - If the members view's `m.signPublicKey` ≠ the trusted entry's `signPublicKey`: throw
    `new ReconfirmNeededError(userId, email)`, a new class next to `MemberCheckNeededError` (same shape, code
    `RECONFIRM_NEEDED`), with the message
    `"${email} has a new account key. Check the safety number with them again under Members; the team key is changed after that."`.
    `account.ts` records it in `keyCheckNeeded`, as `MemberCheckNeededError`, so `membersAwaitingMyCheck` lists
    them. Their check is `reconfirm` (Task 7), not `checkMember`.
  - Else (same signing key, new X25519: a pre-flag change, or a forgery under the old key): throw
    `VaultError(MEMBER_REKEY_NEEDED, "${email} changed their account key with an older app. Ask them to re-encrypt their vault again; the team key is changed after that.")`.
  - `changedKeys` is no longer filled with the flag on. The next list carries new keys only through `reconfirm` (Task 7).
- Flag off: unchanged.

- [ ] **Step 1: Write the failing tests.**
  - `"flag on: a forged encryption key under the member's old (listed) signing key is never sealed to"`: the server
    serves `{ publicKey: forged, keySig: signEncryptionKey(oldSign, …) }`, so `rotate` rejects with
    `MEMBER_REKEY_NEEDED`, `server.team(id).space.keyVersion` is unchanged, and nothing is sealed to `forged`.
  - `"a new encryption key under the unchanged signing key asks the member to re-encrypt"` (a real pre-flag change
    by the member's own client): `MEMBER_REKEY_NEEDED`, with the message naming their email and "re-encrypt".
  - `"flag on: a new signing key in the members view asks for a re-confirm"` → `RECONFIRM_NEEDED`.
  - `"flag off: the 2026-12-15 behaviour stands"`: the existing tests pass unchanged.
- [ ] **Step 2: Run them and see them fail.** → FAIL.
- [ ] **Step 3: Implement the branch.**
- [ ] **Step 4: Run the vault-client tests.** → all pass.
- [ ] **Step 5: Commit.** `fix(vault-client): with rotateSignKey, a member's new key is taken only through a re-confirm`

### Task 7: Vault-client: the admin's re-confirm

**Files:**
- Modify: `packages/vault-client/src/account.ts`, `packages/vault-client/src/index.ts`
- Test: `packages/vault-client/test/team-check.test.ts`, `packages/vault-client/test/fake-api.ts` (the reconfirm route)

**Interfaces:**
- Consumes: `api.reconfirmMember` (Task 4); `startCheck`, `nextRoster`, `requireList`.
- Produces, on `VaultAccount`:
  - `membersToReconfirm(teamId: string): Promise<string[]>`: user ids in the trusted list whose members-view
    `signPublicKey` differs from the list's, and whose `keySig` verifies their members-view `publicKey` under that
    new key. Sorted. Empty when this user isn't an admin in the trusted list, or the flag is off.
  - `reconfirm(teamId: string, userId: string): Promise<CheckSession & { commit(): Promise<void> }>`:
    - Snapshots `{ signPublicKey, publicKey, keySig }` from the members view at start.
    - The check runs this admin's key against the snapshot's `signPublicKey`.
    - `commit()` signs `nextRoster(current, members with that entry's three fields replaced by the snapshot, …)`
      and posts it.
    - `ROSTER_INVALID` when the target isn't listed; `SIGNED_ROSTERS_OFF` / flag off → `SIGNED_ROSTERS_OFF`.
  - `teamsAwaitingReconfirm(): string[]`: team ids whose trusted list lists this user under a signing key ≠ the
    current one (the user's own devices, after a change).

- [ ] **Step 1: Write the failing tests.**
  - `"an admin re-confirms a member's new key; the member's devices then match the list and rotation goes through"`.
  - `"the list carries the key that was checked, not one served after"`: the server swaps the members view between
    `reconfirm()` and `commit()`, so the stored list's entry equals the snapshot.
  - `"a forged new key (server-made) fails the check: submit with the member's real groups is false, nothing signed"`.
  - `"teamsAwaitingReconfirm lists the team on the member's devices until the re-confirm list arrives"`.
- [ ] **Step 2: Run them and see them fail.** → FAIL.
- [ ] **Step 3: Implement the three methods, and the fake route in `fake-api.ts`, mirroring Task 4's rules.**
- [ ] **Step 4: Run the vault-client tests.** → all pass.
- [ ] **Step 5: Commit.** `feat(vault-client): re-confirm a member's new signing key`

### Task 8: Vault-client: the account-key change with a new signing key and hand-overs

**Files:**
- Modify: `packages/vault-client/src/account-rekey.ts`, `packages/vault-client/src/account.ts`
- Test: `packages/vault-client/test/account-rekey.test.ts`, `packages/vault-client/test/fresh-device-rollback.test.ts`

**Interfaces:**
- Consumes: `replaceAccountKeys` (Task 1), `addFormerSignKey` (Task 2), the commit fields (Task 3).
- Produces:
  - `RotateAccountKeyInput.rotateSignKey?: boolean`.
  - `RotateAccountKeyInput.handovers?: (next: { signKeys: SignKeys; signPublicKey: string; publicKey: string; keySig: string }, oldSign: SignKeys) => Promise<HandoverDto[]>`,
    with `type HandoverDto = { teamId: string; keyVersion: number; lists: { seq: number; rosterEnc: string }[] }`.
  - `VaultAccount.handoverLists(next, oldSign): Promise<HandoverDto[]>`, for each team whose **trusted** list names
    this user the only admin:
    - list 1, signed by `oldSign`: `cur` with this user's entry replaced by `{signPublicKey, publicKey, keySig}`
      from `next`;
    - list 2, signed by `next.signKeys`: the same members, `seq + 1`.

    Both are checked with `verifyRosterStep` before upload. It throws `HANDOVER_REFUSED` naming the team when such a
    team has no trusted list or no current key on this device.
  - `VaultAccount.addFormerSignKey` is called (via `lists`) **before** the space list is re-keyed for the commit,
    with the old signing public key.
  - `RotatedAccount.userKeys` carries the new `signPublicKey`, `signPrivateKeyEnc` and `keySig`. After the reopen,
    `signKeys()` is the new key.
  - The old signing key is wiped after the commit, also on failure.
  - With `rotateSignKey` off: today's path (`replaceUserKeys`), no hand-overs.

- [ ] **Step 1: Write the failing tests.**
  - `"flag on: the change uploads a new signing key, hand-overs for teams it alone administers, and the former key in the space list"`.
  - `"refuses when a team it alone administers isn't open here"` → `HANDOVER_REFUSED`, and `keyRotationCommits` is empty.
  - `"another device of the account opens the team after a hand-over it didn't sign"`: a second device unlocks after
    the change, `team(id).trustState === "trusted"`, with no `LISTED_WITH_OTHER_KEYS`.
  - `"members re-check with the admin and the team opens; nobody is sealed a key made after the change without a check"`.
  - `"no list after the commit is signed with the old key"`: every list the server got after the commit whose
    signer is A verifies under A's new key.
  - The hostile-server version, in `fresh-device-rollback.test.ts`:
    `"the old account key's holder can't get a new team key: a forged encryption key signed with the old signing key is refused"`.
- [ ] **Step 2: Run them and see them fail.** → FAIL.
- [ ] **Step 3: Implement it.** `handovers` runs per attempt, inside the retry loop, after `newKeypair`: the lists'
  seqs depend on the newest list.
- [ ] **Step 4: Run vault-client, core and api-client tests.** → all pass.
- [ ] **Step 5: Commit.** `feat(vault-client): account-key change replaces the signing key (rotateSignKey)`

### Task 9: Web: flag, warnings and the re-confirm screen

**Files:**
- Modify: `apps/web/src/session.ts` (flag from `VITE_ROTATE_SIGN_KEY`, pass `rotateSignKey` and `handovers`),
  `apps/web/src/main.tsx`, `apps/web/src/routes/settings-security.tsx`, `apps/web/src/components/TeamAdmin.tsx`,
  `apps/web/src/routes/teams.tsx`, `apps/web/src/test/fake-server.ts` (commit fields, reconfirm route)
- Test: `apps/web/src/session.test.ts`, `apps/web/src/routes/settings-security.test.tsx`,
  `apps/web/src/routes/team-settings.test.tsx`, `apps/web/src/routes/teams.test.tsx`

**Interfaces:**
- Consumes: Tasks 7 and 8.
- Produces, exact copy from the design §4.5:
  - Re-encrypt screen, flag on: `"Your teammates will need to check the safety number with you again, once per team. Until they do, you keep access, but can't take part in new team keys."`, followed by the list of teams (names).
  - Teams list, per team in `teamsAwaitingReconfirm()`: `"Waiting for an admin to check your new key"`.
  - Team admin Members screen, per user in `membersToReconfirm`: `"New account key — check the safety number again"`
    and a "Check again" button running `reconfirm` through the existing check dialog.
  - `HANDOVER_REFUSED` shows its message on the Re-encrypt screen.

- [ ] **Step 1: Write the failing tests**, one per text and the button flow
  (`"Check again" runs the check and commits; the member leaves the list`).
- [ ] **Step 2: Run them and see them fail.** `pnpm --filter @vault/web test` → FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run web test, typecheck and lint.** `pnpm --filter @vault/web test`, `pnpm --filter @vault/web typecheck`, `pnpm lint` → pass.
- [ ] **Step 5: Commit.** `feat(web): re-check teammates after an account-key change (rotateSignKey)`

### Task 10: Extension and mobile: flag and the waiting text

**Files:**
- Modify: `apps/extension/src/session.ts`, `apps/extension/entrypoints/popup/` (the teams list component that shows
  `teamsAwaitingCheck`), `apps/mobile/src/session.ts`, `apps/mobile/src/ui/TeamsToCheck.tsx`
- Test: `apps/extension/src/session.test.ts`, `apps/mobile/src/session.test.ts`, `apps/mobile/__tests__/team-check.test.tsx`

**Interfaces:**
- Consumes: `rotateSignKey` (build config: `import.meta.env.WXT_ROTATE_SIGN_KEY` and `EXPO_PUBLIC_ROTATE_SIGN_KEY`),
  `teamsAwaitingReconfirm()`.
- Produces: the same text as web, `"Waiting for an admin to check your new key"`, per team. Neither app starts an
  account-key change, so there is no hand-over code here.

- [ ] **Step 1: Write the failing tests**: the flag reaches `VaultAccount.open`, and the text shows for a team in `teamsAwaitingReconfirm()`.
- [ ] **Step 2: Run them and see them fail.** `pnpm --filter @vault/extension test`, `pnpm --dir apps/mobile test` → FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run both suites and typechecks** → pass. The 3 existing `VaultSwitcher.tsx` route-type errors in
  mobile predate this work: note them, don't fix them here.
- [ ] **Step 5: Commit.** `feat(extension,mobile): show teams waiting for a re-check of the user's new key`

### Task 11: Docs and the switch-on checklist

**Files:**
- Modify: `docs/superpowers/specs/2026-12-21-signing-key-rotation-design.md`,
  `docs/superpowers/specs/2026-12-15-account-key-new-keypair-design.md`, `docs/deploy.md`

- [ ] **Step 1: Update the design.**
  - §4.2: no `recheck_needed` column (derived on the admin's device).
  - §4.3 and §4.4: the members' team is closed during a re-check, as every re-check today.
  - §5: a pre-flag change (same signing key, new X25519) gets `MEMBER_REKEY_NEEDED`.
  - Hand-overs are two lists in the commit.
  - Status → "implemented behind rotateSignKey".
- [ ] **Step 2: Update the 2026-12-15 design.** Its "Known gap" line now says: closed when `rotateSignKey` is on.
- [ ] **Step 3: Update `docs/deploy.md`.**
  - Turn on `VITE_ROTATE_SIGN_KEY`, `WXT_ROTATE_SIGN_KEY` and `EXPO_PUBLIC_ROTATE_SIGN_KEY` in the same release.
  - Never turn on one of them alone: teammates' devices with it off keep taking a new key on the old signing key's word.
- [ ] **Step 4: Run the whole repo.** `pnpm test`, `pnpm typecheck`, `pnpm lint`, and the server suite in compose → all pass.
- [ ] **Step 5: Commit.** `docs: signing key rotation design, deploy switch-on`
