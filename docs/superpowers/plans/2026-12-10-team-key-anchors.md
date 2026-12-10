# Team Key Anchors Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A device that opens a team for the first time checks the sealed team key the server offers against a fingerprint ("anchor") kept in the account-key-encrypted space list, instead of taking it on trust.

**Architecture:** `@vault/core` gets the anchor function and an optional `anchor` field on space list entries, merged on its own `at`. `@vault/vault-client` sends a team's first key through the existing `pending` → `activate` path, which checks it against the anchor (directly or by walking the key chain down to it). It also writes anchors (gated behind `writeTeamAnchors`, off until release B) and exposes a mismatch flag plus a reset action. Web and phone show the mismatch and the reset; the extension shows the message only.

**Tech Stack:** TypeScript, WebCrypto (HMAC-SHA256), zod, vitest, React (web), React Native/Expo (phone).

**Spec:** `docs/superpowers/specs/2026-12-10-team-key-anchors-design.md` (read §5 before any task).

## Global Constraints

- Anchor = `HMAC-SHA256(key = teamKey, msg = utf8("team-key-anchor:<teamId>:<keyVersion>"))`, 32 bytes, b64url (43 chars).
- Wire form inside the space list ciphertext: `anchor: { "v": <positive int>, "h": "<43-char b64url>", "at": "<ISO>" }` or, after a reset, `anchor: { "r": 1, "at": "<ISO>" }`. Allowed on both states (`k` and `d`). Any other shape makes the entry opaque (the schema stays `.strict()`).
- Writing an anchor never changes the entry's own `at` or `state`. Only `set()` (an explicit user action) changes those.
- Anchor merge: later anchor `at` wins; never lost because one side lacks it; same `at`: the reset wins, then the larger `h`.
- Existing frozen vectors in `packages/core/test-vectors/*.json` must not change. New vectors go under new keys.
- No server, API or database change.
- "I know this team" (`acknowledgeTeam`) never overrides an anchor mismatch.
- Writing anchors is off by default (`writeTeamAnchors: false`) until Task 7 (release B). Reading, merging and checking are always on.
- No `Co-Authored-By` or other attribution lines in commit messages; push after each commit (`git push origin HEAD`).

## Review Focus

1. **A leave on one device and an anchor backfill on another, racing:** the leave must win (the team stays dropped everywhere). Test in Task 5.
2. **Locked or offline while a first key is being checked:** the team stays closed with no key stored, and the next activation tries again. Test in Task 4.
3. **An older app (release A) receiving a list with anchors:** the entries are readable and the anchors survive its `set()` and its merges, so it uploads them back intact. Test in Tasks 2 and 3.
4. **A personal vault (one-member team):** gets an anchor exactly like a team, and its list ciphertext length doesn't reveal the kind. Test in Task 2 (length) and Task 5 (anchor written).
5. **Many teams at once (backfill on first unlock after release B):** one list upload, not one per team. Test in Task 5.

---

### Task 1: Anchor function in core

**Files:**
- Modify: `packages/core/src/team.ts`, `packages/core/src/index.ts`
- Modify: `packages/core/scripts/gen-team-vectors.ts`, `packages/core/test-vectors/team.json` (adds the `anchor` key only)
- Test: `packages/core/test/team.test.ts`, `packages/core/test/public-api.test.ts`

**Interfaces:**
- Produces: `teamKeyAnchor(teamKey: Uint8Array, ref: TeamRef): Promise<string>`; `checkTeamKeyAnchor(teamKey: Uint8Array, ref: TeamRef, h: string): Promise<boolean>`; internal `teamKeyAnchorMsg(ref: TeamRef): Uint8Array` (not exported from index).

- [ ] **Step 1: Write the failing tests** in `team.test.ts`:
  - `"team key anchor matches the vector"`: `expect(await teamKeyAnchor(hex(v.teamKeyHex), { teamId: v.teamId, keyVersion: v.keyVersion })).toBe(v.anchor)`.
  - `"anchor differs per team id and per version"`: the same key with `team-2`, and with `keyVersion + 1`, gives a value `!==` the vector.
  - `"checkTeamKeyAnchor accepts the right key and refuses another"`: true for the vector key; false for `createTeamKey()`; false for `"junk"` (no throw).
  - In `public-api.test.ts`, add both names to the list of exported functions.
- [ ] **Step 2: Add `anchor` to the vector generator.** Add `anchor: await teamKeyAnchor(teamKey, ref)` to `out` in `gen-team-vectors.ts`, run `pnpm dlx tsx packages/core/scripts/gen-team-vectors.ts`, and check with `git diff packages/core/test-vectors/team.json` that **only** the `anchor` line was added. The generator is deterministic; if any other line changed, stop and find out why.
- [ ] **Step 3: Run the tests and check they fail.** Run `pnpm --filter @vault/core test -- team public-api`. Expected: FAIL, `teamKeyAnchor` is not exported.
- [ ] **Step 4: Implement both functions in `team.ts`** with WebCrypto `HMAC`/`SHA-256` (`importKey("raw", …, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])`). Encode with `toB64url`. `checkTeamKeyAnchor` decodes `h` with `fromB64url` inside a try (bad input returns false), requires 32 bytes, and compares in constant time (copy the `sameBytes` pattern from `team-space.ts`). Export both from `index.ts`.
- [ ] **Step 5: Run the tests and check they pass.** Run `pnpm --filter @vault/core test && pnpm --filter @vault/core typecheck`. Expected: PASS.
- [ ] **Step 6: Commit and push.** Message: `feat(core): team key anchor (HMAC of the team key per team and version)`.

### Task 2: `anchor` on space list entries (core)

**Files:**
- Modify: `packages/core/src/space-list.ts`, `packages/core/src/index.ts`
- Modify: `packages/core/scripts/gen-space-list-vectors.ts`, `packages/core/test-vectors/space-list.json` (adds a new `withAnchors` key only)
- Test: `packages/core/test/space-list.test.ts`

**Interfaces:**
- Produces:
  - `type TeamKeyAnchor = { v: number; h: string; at: string } | { reset: true; at: string }`
  - `SpaceListEntry.anchor?: TeamKeyAnchor`
  - `mergeAnchors(a?: TeamKeyAnchor, b?: TeamKeyAnchor): { anchor?: TeamKeyAnchor; conflict: boolean }`, exported (vault-client uses `conflict`)
  - `mergeSpaceLists(a, b)` unchanged in signature. It uses `mergeAnchors` per entry, and its result gets an optional `conflicts?: string[]` (team ids), never encoded.

- [ ] **Step 1: Write the failing tests:**
  - `"an entry with an anchor round trips, known and dropped"`: entries `{state:"known",kind:"team",anchor:{v:2,h:H,at:T1},at:T0}` and `{state:"dropped",kind:"personal",highestVersion:3,anchor:{reset:true,at:T1},at:T0}` decrypt to the same objects.
  - `"a malformed anchor makes the entry opaque"`: for each of `{v:0,h:H,at}`, `{v:1,h:"short",at}`, `{v:1,h:H}`, `{r:2,at}`, `{v:1,h:H,at,x:1}`, the entry lands in `opaque`, and the others still apply.
  - `"anchors are padded like everything else"`: a list with 3 team entries and one with 3 personal entries, all anchored, encrypt to the same length.
  - `"the withAnchors vector decrypts"`: from the new vector key.
  - Merge (`mergeAnchors` and through `mergeSpaceLists`):
    - only one side has an anchor: it is kept, whichever entry wins on `at`.
    - both have one: the later anchor `at` wins, even when the other entry wins the state.
    - same `at`, one is a reset: the reset wins.
    - same `at`, both real: the larger `h` wins.
    - same `v`, different `h`: `conflict: true`, and the team id is in `merged.conflicts`.
    - `"an anchor write never changes the winner of the state"`: A = `known` at T1 with an anchor at T5, B = `dropped` at T2 → merged `dropped`, anchor kept.
- [ ] **Step 2: Add the vector.** Extend `gen-space-list-vectors.ts` with a second list under a new top-level `withAnchors` key (fixed IV `seq(12, 0x81)`). Regenerate, and check with `git diff` that the old keys are byte-identical.
- [ ] **Step 3: Run the tests and check they fail.** Run `pnpm --filter @vault/core test -- space-list`. Expected: FAIL.
- [ ] **Step 4: Implement.**
  - In `WireEntry`, add optional `anchor: z.union([z.object({ v: z.number().int().positive(), h: z.string().regex(/^[A-Za-z0-9_-]{43}$/), at: z.string() }).strict(), z.object({ r: z.literal(1), at: z.string() }).strict()])`.
  - Map `r: 1` ↔ `reset: true` in `toWire` and in decode.
  - `mergeEntry` takes the state from the `at`-winner as today and the anchor from `mergeAnchors`.
  - Export `TeamKeyAnchor` and `mergeAnchors` from `index.ts`.
- [ ] **Step 5: Run the tests and check they pass.** Run `pnpm --filter @vault/core test && pnpm --filter @vault/core typecheck`. Expected: PASS, old vectors untouched.
- [ ] **Step 6: Commit and push.** Message: `feat(core): team key anchor on space list entries, merged on its own time`.

### Task 3: Space list sync keeps and writes anchors (vault-client)

**Files:**
- Modify: `packages/vault-client/src/space-list-sync.ts`
- Test: `packages/vault-client/test/space-list.test.ts`

**Interfaces:**
- Consumes: `TeamKeyAnchor`, `mergeAnchors` (Task 2).
- Produces on `SpaceListSync`:
  - `setAnchor(id: string, anchor: TeamKeyAnchor): void`: changes only the anchor (merged through `mergeAnchors`); keeps the entry's `at` and `state`; no-op when there's no readable entry for `id`; marks pending only when the merged anchor changed.
  - `set(id, entry)` now keeps the existing anchor unless `entry.anchor` is given.
  - `anchorConflicts(): string[]`.
  - `sameEntries` also compares anchors, so a list differing only in an anchor goes back up.

- [ ] **Step 1: Write the failing tests:**
  - `"setAnchor keeps the entry's at and state"`.
  - `"set keeps an existing anchor"`: `acknowledge`-style `set(id, {state:"known",kind})` after `setAnchor` → the anchor is still there.
  - `"a list that differs only in an anchor is uploaded"`: receive a server list, `setAnchor`, `canUpload()` is true; after the upload the server's decrypted list has the anchor.
  - `"a server list without the anchor does not erase ours"`: receive a list where our anchored entry lacks the anchor → merged keeps it and is re-uploaded.
  - `"an anchor conflict is reported"`: two lists with the same `v` and different `h` → `anchorConflicts()` contains the id.
- [ ] **Step 2: Run the tests and check they fail.** Run `pnpm --filter @vault/vault-client test -- space-list`. Expected: FAIL.
- [ ] **Step 3: Implement** the methods above. Collect conflicts from `mergeSpaceLists(...).conflicts` in `receive` and in the 409 path of `uploadOnce`.
- [ ] **Step 4: Run the tests and check they pass.** Expected: PASS, including the existing space-list tests.
- [ ] **Step 5: Commit and push.** Message: `feat(vault-client): space list sync keeps, merges and uploads anchors`.

### Task 4: A team's first key is checked against the anchor (vault-client)

**Files:**
- Modify: `packages/vault-client/src/team-space.ts`, `packages/vault-client/src/account.ts` (`activateContext` only)
- Test: `packages/vault-client/test/account.test.ts` (use the existing `forgeKey` helper)

**Interfaces:**
- Consumes: `checkTeamKeyAnchor` (Task 1); `SpaceListSync.entry(id)?.anchor` (Task 3).
- Produces:
  - `ActivateContext.anchor(teamId: string): { v: number; h: string } | null` (null for no anchor and for a reset).
  - `export const TEAM_KEY_ANCHOR_MISMATCH = "team_key_anchor_mismatch"` (exported from the vault-client index).
  - `TeamSpace.anchorMismatch: boolean`, set when a first key fails the anchor check and cleared when a key is taken.

- [ ] **Step 1: Write the failing tests** (device B is a second `open()` of user A with fresh `MemoryStorage`; seed the anchor by writing A's list with `encryptSpaceList` to the fake server, as the existing space-list tests do):
  - `"a new device takes the team key that matches the anchor"`.
  - `"a new device refuses a forged key at the anchored version"`: `forgeKey(w, teamId, v)` → team not in `teams()` as usable, `lastError.code === TEAM_KEY_ANCHOR_MISMATCH`, no sealed key in storage.
  - `"a new device takes a rotated key by walking down to the anchor"`: anchor at v1, the team rotated to v3 → opens, items readable.
  - `"a forged newer key with forged links is refused"`: anchor at v1, the server offers its own v2 key plus a link it made → mismatch.
  - `"an offered version below the anchor is refused"`.
  - `"no anchor: the first key is still taken on trust"` (as today).
  - `"links unreachable: the team stays closed and is checked on the next sync"`: `failRotations`-style toggle, or make `teamKeyLinks` throw once.
  - `"locked during the check: nothing is stored"`.
  - `"acknowledgeTeam does not open a team whose key fails the anchor"`.
- [ ] **Step 2: Run the tests and check they fail.** Expected: FAIL (today the forged key is taken).
- [ ] **Step 3: Implement.**
  - In `offer()`, the branch `sealed.size === 0 && !rejoin` sets `this.pending = d` instead of storing the key.
  - In `verifyPending`, when no key is opened yet (`opened.length === 0`):
    - `ctx.anchor(id)` is null: take the offered key on trust (store the sealed key, `addKey`), as `offer` did before.
    - Otherwise: open the offered key, refuse if `target < anchor.v`, fetch links `since = anchor.v` when `target > anchor.v`, walk down to `anchor.v`, and accept only if `checkTeamKeyAnchor(walkedKey, { teamId, keyVersion: anchor.v }, anchor.h)`. Keep the intermediate keys with `addKey` (they're the `previous` versions). On failure, set `anchorMismatch = true` and `lastError` with the mismatch code; on success, clear both.
    - A links fetch failure keeps `pending` (same as today).
  - In `activate`, make the "no current key" throw come after `verifyPending`, so a first key can arrive there.
  - In `account.ts` `activateContext`, set `anchor: (id) => { const a = this.lists.entry(id)?.anchor; return a && !("reset" in a) ? { v: a.v, h: a.h } : null; }`.
- [ ] **Step 4: Run the tests and check they pass.** Run the whole vault-client suite. Expected: PASS, existing trust-on-first-use and rotation tests unchanged.
- [ ] **Step 5: Commit and push.** Message: `feat(vault-client): check a team's first key against the anchor in the space list`.

### Task 5: Writing anchors, backfill, mismatch view and reset (vault-client)

**Files:**
- Modify: `packages/vault-client/src/account.ts`
- Test: `packages/vault-client/test/space-list.test.ts`

**Interfaces:**
- Consumes: `teamKeyAnchor` (Task 1); `SpaceListSync.setAnchor`, `anchorConflicts` (Task 3); `TeamSpace.anchorMismatch`, `TEAM_KEY_ANCHOR_MISMATCH` (Task 4).
- Produces:
  - `AccountOptions.writeTeamAnchors?: boolean` (default `false`).
  - `TeamView.anchorMismatch: boolean`.
  - `VaultAccount.resetTeamAnchor(teamId: string): Promise<void>`. The UI confirms the master password before calling it; this method doesn't ask for it.
  - Sync error code `team_anchor_conflict` surfaced through `spaceListError()` when `anchorConflicts()` is non-empty.

- [ ] **Step 1: Write the failing tests** (all with `writeTeamAnchors: true` unless named):
  - `"creating a team and a personal vault writes an anchor for each"`: the server's decrypted list has `anchor.v === 1`, and `checkTeamKeyAnchor` passes with the real key.
  - `"backfill anchors every known team in one upload"`: 3 teams created with `writeTeamAnchors: false`, reopen with `true` → exactly one `putSpaceList` call in `server.calls` and 3 anchors.
  - `"an anchor write does not undo a leave on another device"`: device 1 leaves (dropped, later `at`), device 2 (offline, older list) backfills and uploads → after both sync, the team is dropped on both, and the anchor is kept on the dropped entry.
  - `"a rejoined team is checked against the anchor on its dropped entry"`.
  - `"with writeTeamAnchors off nothing is written, but anchors are still checked"`.
  - `"no anchor is written for a team that isn't known"` (unverified).
  - `"resetTeamAnchor: next key taken on trust and anchored again"`: after a forged-anchor scenario, the reset lets the real key in, and a new anchor (later `at`) replaces the reset.
  - `"TeamView.anchorMismatch is true for a mismatched team"`.
  - `"an anchor conflict shows as a space list error"`.
- [ ] **Step 2: Run the tests and check they fail.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `private async writeAnchors(): Promise<boolean>`: for each space whose list entry is `known` with no real anchor (missing or reset) and that has an opened current key, call `setAnchor(id, { v, h: await teamKeyAnchor(key, ref), at: now })`. Returns whether anything changed. No-op when `writeTeamAnchors` is false.
  - Call it inside `exclusive` at the end of `sync()` and `unlock()`, and after `createSpace`, `acknowledgeTeam` and `resetTeamAnchor`. Upload once (`uploadSpaceList`) when it returns true.
  - `resetTeamAnchor`: `set(id, { state: "known", kind, anchor: { reset: true, at: now } })`; clear that team's sealed keys and opened keys on this device (as `dropTeam` does for keys, but keep the space); clear `anchorMismatch`; re-offer the current dto; activate; upload.
  - Map `TeamSpace.anchorMismatch` into `TeamView`.
- [ ] **Step 4: Run the tests and check they pass.** Run the whole vault-client suite. Expected: PASS.
- [ ] **Step 5: Commit and push.** Message: `feat(vault-client): write and backfill team key anchors, reset a mismatched anchor`.

### Task 6: Mismatch message and reset in the apps

**Files:**
- Modify: `apps/web/src/routes/team-settings.tsx`, `apps/web/src/routes/vault-settings.tsx`, and a new `ResetAnchorBlock` next to `DeleteTeamBlock` in `team-settings.tsx`
- Modify: `apps/mobile/src/vault-data.ts`, `apps/mobile/app/space-settings.tsx`
- Modify: `apps/extension/src/handlers.ts`
- Test: `apps/web/src/routes/team-settings.test.tsx`, `apps/web/src/routes/vault-settings.test.tsx`, the matching mobile test next to `vault-data.ts` if there is one

**Interfaces:**
- Consumes: `TeamView.anchorMismatch`, `VaultAccount.resetTeamAnchor` (Task 5); `session.confirmPassword(pw)` (web and mobile, already there).

- [ ] **Step 1: Write the failing web tests:**
  - `"a mismatched team shows the warning and the reset block"`: text `"This team's key doesn't match the one your account trusts."`.
  - `"reset asks for the master password, then calls resetTeamAnchor"`: a wrong password leaves it uncalled; the right one calls it once.
  - The same pair for a personal vault in `vault-settings.test.tsx` (copy says "vault").
- [ ] **Step 2: Run the tests and check they fail.** Run `pnpm --filter @vault/web test -- team-settings vault-settings`. Expected: FAIL.
- [ ] **Step 3: Implement the web block.** Follow `DeleteTeamBlock`: `MasterPasswordField` → `session.confirmPassword(pw)` → `account.resetTeamAnchor(team.id)`. Warning copy: "Only do this if you're sure the team is genuine: this device will accept the next key the server offers and trust it from then on."
- [ ] **Step 4: Phone.** Add `resetTeamAnchor(id)` to `VaultData` in `vault-data.ts` and the same warning and block to `space-settings.tsx`, using `confirmPassword` from `session.ts`.
- [ ] **Step 5: Extension.** In `handlers.ts` status, when any team view has `anchorMismatch`, set `lastError ??= "A team's key doesn't match the one your account trusts. Open the web app to review it."`.
- [ ] **Step 6: Run the tests and check they pass.** Run `pnpm -r test && pnpm -r typecheck`. Expected: PASS.
- [ ] **Step 7: Commit and push.** Message: `feat(apps): show a team key anchor mismatch, reset it on web and phone`.

**Release A is complete after Task 6:** ship it to web, the extension stores and Android, then do Task 7.

### Task 7: Release B — turn on writing anchors, plus e2e

**Files:**
- Modify: `packages/vault-client/src/account.ts` (default `writeTeamAnchors` to `true`)
- Create: an e2e spec in `e2e/tests/` next to the existing team flow (match its file naming)

- [ ] **Step 1: Write the e2e test.**
  - User A creates a team and adds an item.
  - A second browser context signs in as A and opens the team: the item is readable.
  - Swap A's `wrapped_team_key` in the database with a key sealed by the test (follow how the existing e2e setup reaches the DB; if it can't, take the vault-client tests of Task 4 as the guard and say so in the commit).
  - A third context signs in: the team stays closed and the mismatch text is shown.
- [ ] **Step 2: Flip the default** and update the doc comment on `writeTeamAnchors`.
- [ ] **Step 3: Run everything.** Run `pnpm -r test && pnpm -r typecheck`, then the e2e suite as `docs/deploy.md` or the e2e README describes. Expected: PASS.
- [ ] **Step 4: Commit and push.** Message: `feat: write team key anchors by default (release B)`.
