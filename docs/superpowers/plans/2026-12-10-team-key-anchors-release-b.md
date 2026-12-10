# Team Key Anchors — Release B Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the three weak points of §5.5b, then turn anchor writing on by default (old plan's Task 7) with an end-to-end test.

**Architecture:** The merge rule in `@vault/core` changes to "first real anchor wins" (no wire change). `@vault/vault-client` treats an unverifiable held key as "can't tell", and adds `checkTeamAgain(teamId)`, a local-only drop of this device's copy of a mismatched team. Web and phone offer it before the reset. Finally `writeTeamAnchors` defaults to `true`, and a Playwright test proves a swapped sealed key leaves the team closed.

**Tech Stack:** TypeScript, zod, vitest, React (web), React Native/Expo (phone), Playwright (e2e).

**Spec:** `docs/superpowers/specs/2026-12-10-team-key-anchors-design.md`. Read §5.3–§5.5b. §5.5b is new.

## Global Constraints

- No wire change: the entry/anchor schema in `packages/core/src/space-list.ts` and the frozen vectors in `packages/core/test-vectors/*.json` stay byte-identical (new vectors under new keys only).
- Anchor merge (new): two real anchors → the earlier `at` wins (ties: larger `h`, then larger `v`); reset vs real → the reset wins if `reset.at >= real.at`, else the real anchor; two resets → the later `at` wins. Conflict detection is unchanged (both real, same `v`, different `h`).
- "Check again on this device" writes nothing to the space list and needs no master password. It wipes this device's keys, cached rows, and pending and refused writes for that team.
- A missing or unopenable link in the held-key check is "can't tell": no mismatch, no anchor written. The error code is `team_key_untrusted`, message `"This team's key couldn't be checked yet"`.
- Copy (exact):
  - button "Check again on this device";
  - its explanation "This device drops its copy of the team and waits for the key your account trusts. Changes to this team on this device that haven't synced yet are discarded."
- Commit messages: no `Co-Authored-By` or other attribution lines. Push after each commit (`git push -u origin HEAD`).

## Review Focus

1. **A mixed fleet (a 0.1.18 app merging "later wins"):** a normal single-anchor team must not cause repeated uploads. Test in Task 1 (the rules agree when only one real anchor exists, or with a reset and a later real anchor).
2. **"Check again" on a device that holds the genuine key while the anchor is forged:** the team stays closed and the reset is still offered. Nothing crashes, and nothing is written. Test in Task 3.
3. **"Check again" while offline:** the team stays closed with no key, and it re-checks on the next sync. Test in Task 3.
4. **The links request fails (network) vs. a link is missing (answer received):** both are "can't tell", and neither flags a mismatch. Test in Task 2.
5. **Writing on by default:** an account opened with no option set writes anchors for created teams and backfills on unlock. Test in Task 5.

---

### Task 1: First real anchor wins (core)

**Files:** Modify `packages/core/src/space-list.ts` (`mergeAnchors` and its doc comment, plus the `mergeSpaceLists` doc comment). Test `packages/core/test/space-list.test.ts`. Add a new vector key `mergeRuleB` in `packages/core/scripts/gen-space-list-vectors.ts` and `test-vectors/space-list.json` only if the existing vector tests encode merge results (otherwise no vector change).

**Interfaces:** `mergeAnchors(a?, b?): { anchor?: TeamKeyAnchor; conflict: boolean }`. The signature is unchanged; only its result changes.

- [ ] **Step 1: Rewrite the existing merge tests to the new rule and add new ones:**
  - `"two real anchors: the earlier at wins"`, in both argument orders;
  - `"same at, real anchors: larger h, then larger v"`;
  - `"a reset beats a real anchor written at or before it"`, with `reset.at === real.at` and `reset.at > real.at`;
  - `"a real anchor written after a reset beats it"`;
  - `"two resets: the later wins"`;
  - `"conflict detection unchanged"`;
  - `"a forged later anchor no longer replaces the first"`: A = real `{v:1, h:H1, at:T1}`, B = `{v:1, h:H2, at:T5}` → H1 wins and `conflict: true`;
  - `"merge stays commutative"`, over a table of all the pairs above.
- [ ] **Step 2: Run and see the tests fail.** `pnpm --filter @vault/core test -- space-list`.
- [ ] **Step 3: Implement the rule** from the Global Constraints in `mergeAnchors`.
- [ ] **Step 4: Run and see them pass.** `pnpm --filter @vault/core test && pnpm --filter @vault/core typecheck`. Then run the vault-client suite (`pnpm --filter @vault/vault-client test`). Tests there that relied on "later wins" must be updated to the new rule; note each one in the report.
- [ ] **Step 5: Commit and push.** Message: `feat(core): the first real team key anchor wins a merge`.

### Task 2: A missing link is "can't tell" (vault-client)

**Files:** Modify `packages/vault-client/src/team-space.ts` (`heldVerdict` and `checkHeld`). Test `packages/vault-client/test/account.test.ts` or `space-list.test.ts`, wherever the held-key tests live.

**Interfaces:** Produces the `TEAM_KEY_UNTRUSTED` code (it already exists) with message `"This team's key couldn't be checked yet"` on the held-key path.

- [ ] **Step 1: Write the failing tests:**
  - `"held key, links answer lacks a link: not mismatched, team stays open, lastError team_key_untrusted, no anchor written"`;
  - `"held key, a link doesn't open: same"`;
  - `"links request fails: same, and re-checked on the next sync"`;
  - `"once the links are there and match, the error clears"`.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.** On the walk-down branch, a missing or unopenable link returns a new "can't tell" verdict instead of the mismatch string. `checkHeld` then sets `lastError` as specified, leaves `anchorMismatch` unchanged, and keeps the vault open. The first-key path (`verifyFirst`) is unchanged.
- [ ] **Step 4: Run the vault-client suite and typecheck.** Expected: PASS.
- [ ] **Step 5: Commit and push.** Message: `fix(vault-client): an unverifiable held team key is "can't tell", not a mismatch`.

### Task 3: "Check again on this device" (vault-client)

**Files:** Modify `packages/vault-client/src/account.ts`. Test `packages/vault-client/test/space-list.test.ts`.

**Interfaces:**
- Produces `VaultAccount.checkTeamAgain(teamId: string): Promise<void>`. It acts only on a team in `mismatchedTeams()` whose list anchor is real (not a reset); otherwise it throws `VaultError("unknown_team")`.
- Adds `MismatchedTeam.canCheckAgain: boolean` (true when this device holds a key and the anchor is real).

- [ ] **Step 1: Write the failing tests** (`writeTeamAnchors: true`):
  - `"checkTeamAgain: a device holding a forged key drops it and takes the real key the server offers next, checked against the anchor"`: no `putSpaceList` call, and the list is unchanged.
  - `"checkTeamAgain while the server still offers the forged key: team stays mismatched, nothing written"`.
  - `"checkTeamAgain discards edits queued under the dropped key"`: the server gets no new rows.
  - `"checkTeamAgain offline: closed, no key, re-checked on the next sync"`.
  - `"checkTeamAgain refuses a team that isn't mismatched, or whose anchor is a reset"` (`unknown_team`).
  - `"canCheckAgain is true for a held-key mismatch and false for a first-key mismatch"`.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.** Reuse the local wipe that `resetTeamAnchor` does: keys zeroed, cache and queue removed, space and membership kept. Do not call `lists.set` and do not upload. Then refresh the team list and activate (the first key goes through `verifyFirst` against the anchor). Factor the shared wipe into one private method used by both.
- [ ] **Step 4: Run the vault-client suite and typecheck.** Expected: PASS.
- [ ] **Step 5: Commit and push.** Message: `feat(vault-client): check a mismatched team again on this device without changing the list`.

### Task 4: "Check again" in the apps

**Files:** Modify `apps/web/src/routes/teams.tsx` (+ `teams.test.tsx`), `apps/mobile/src/vault-data.ts` (+ `vault-data.test.ts`), `apps/mobile/src/session.ts`, and `apps/mobile/src/ui/ConfirmTeamsBanner.tsx` (+ `apps/mobile/__tests__/vault-list.test.tsx`). The extension is unchanged.

**Interfaces:** Consumes `checkTeamAgain` and `MismatchedTeam.canCheckAgain` from Task 3.

- [ ] **Step 1: Write the failing tests.**
  - Web:
    - a mismatched team with `canCheckAgain` shows the button "Check again on this device" with its explanation (exact copy), placed before the reset form;
    - clicking it asks for no password and calls `checkTeamAgain(id)` once;
    - with `canCheckAgain: false` the button is absent.
  - Phone: the same through `VaultData` (with the locked and unknown-team guards, as for reset) and the banner.
- [ ] **Step 2: Run and see them fail.** Web: `pnpm --filter @vault/web test -- teams`. Phone: vitest, plus jest with explicit `--testMatch` globs inside a `.claude` worktree path.
- [ ] **Step 3: Implement**, following the existing reset UI in each app. Use a plain confirm button with no password field.
- [ ] **Step 4: Run the web, mobile and extension suites and typechecks.** Expected: PASS.
- [ ] **Step 5: Commit and push.** Message: `feat(apps): check a mismatched team again on this device`.

### Task 5: Release B — anchors written by default, plus e2e

**Files:** Modify `packages/vault-client/src/account.ts` (default `writeTeamAnchors` to `true`, and its doc comment). Update tests that assumed the default was off: they now pass `writeTeamAnchors: false` explicitly where they test the off state. Create `e2e/tests/team-anchors.spec.ts`, using the helpers in `e2e/tests/helpers.ts` (DB access through `E2E_DATABASE_URL`, as `grantOperator` does). Update spec §5.6 to say that release B is on.

- [ ] **Step 1: Write the failing test** `"an account opened without options writes anchors for created teams and backfills on unlock"` in `space-list.test.ts`.
- [ ] **Step 2: Run and see it fail.** Then flip the default and run the whole vault-client suite. Fix tests that assumed off by passing `false` explicitly.
- [ ] **Step 3: Write the e2e test.**
  - User A signs up, creates a team and adds an item.
  - A second browser context signs in as A and sees the item.
  - Overwrite A's `wrapped_team_key` row for that team in the database with a forged sealed key: a fresh `createTeamKey()` sealed with `sealTeamKey(key, A's public key from the user_keys table, { teamId, keyVersion }, A's userId)` from `@vault/core`. Add `@vault/core` to e2e's devDependencies if it's missing. A key copied from another team would not work: the AAD names the team, so it wouldn't open at all.
  - A third context signs in as A: the team is not listed among usable vaults, and the teams page shows "This team's key doesn't match the one your account trusts."
- [ ] **Step 4: Run.**
  - Run the vault-client and web suites.
  - Run the e2e suite as `docker/e2e.sh` documents. If Docker isn't available here, say so in the report and leave the spec runnable. Don't fake a run.
- [ ] **Step 5: Commit and push.** Message: `feat: write team key anchors by default (release B)`.
