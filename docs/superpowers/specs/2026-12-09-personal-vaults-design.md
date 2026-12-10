# Vault — Extra Personal Vaults, Synced Team Trust, Mobile Creation — Design

Date: 2026-12-09
Status: Draft, review questions answered, awaiting approval
Builds on: `2026-11-27-teams-design.md` (teams, unverified teams, rosters) and
`2026-12-05-android-app-design.md`. Everything not mentioned here stays as those specs say.

## 1. Intent

Three related wishes from the owner:

1. **More personal vaults**, used as *separate collections* of their own items (not for sharing).
2. **Teams and vaults can be created from the Android app**, not only on the web.
3. **A new browser or phone should not make me re-approve my teams.** Today, after signing in on a
   new device, every team is blocked as "unverified" until the user finds the Teams page and clicks
   "I know this team". Nothing on the vault page says so, so the teams just seem missing.

(3) is in scope because (1) makes it worse: extra personal vaults are built on teams (§4), so
without (3) every personal vault would also be blocked on every new device.

## 2. Goals, non-goals, anti-goals

Goals
- A user can create extra **personal vaults** (they share the existing limit of 20 teams per
  account, `MAX_TEAMS_PER_USER`, with real teams; the owner chose to keep it; when reached, both
  New vault and New team show a clear "limit reached" message), each with its own name, items, nested
  folders, trash, search, import/export target, exactly like the main personal vault ("My vault").
- Personal vaults are listed with "My vault" in the vault/space switcher on web, extension and phone,
  and **not** on the Teams page. The Teams page lists only real teams.
- Items can move between any personal vaults and teams (existing "move to space" flow).
- Rename and delete a personal vault (web and phone).
- Android: **New vault** and **New team** actions. Team member management stays on the web.
- The set of teams/vaults a user trusts is **synced across devices**, encrypted with the account
  key: approving (or creating, or accepting an invite to) a team once covers all devices.
- A visible prompt on the vault page (web, extension popup, phone) when teams still need approval
  on this device, with a one-tap way to approve.

Non-goals
- Sharing a personal vault. A personal vault never offers invite/member UI. (No "convert to team".)
- Inviting, confirming or removing team members on Android (link to the web page instead).
- Changing the main personal vault ("My vault"): it stays user-owned rows under the account key.
- Server-side knowledge of which teams are personal vaults.

Anti-goals (failure even if it works)
- The server can tell personal vaults from teams, or read the trust list.
- The server can make a device trust a team the user never approved (the reason `unverified` exists).
- A personal vault appears under Teams, or a real team appears as a personal vault.
- A sign-in on a new device still needs a trip to the Teams page for teams already approved elsewhere.

## 3. Constraints (from the code today)

- Every item/folder row belongs to exactly one owner: `user_id` (My vault) or `team_id`
  (`items_space_check`, `folders_space_check` in `apps/server/src/db/schema.ts`).
- A team = team key sealed to each member's X25519 key, encrypted name/notes/roster
  (`packages/core/src/team.ts`), lifecycle in `VaultAccount` (`packages/vault-client/src/account.ts`).
- Trust is per device: `VaultAccount.known` and `tombstones` (dropped teams with highest key version),
  persisted only locally as `CachedTeams.known` / `CachedTeams.dropped` (`storage.ts`).
  `TeamView.unverified = !known.has(id)`; unverified teams are not used as targets.
- The team list rides on the personal sync (`GET /api/sync` → `PersonalSyncResponse.teams`).
- Creating a team: `VaultAccount.createTeam(name)` (one member: the creator, admin).
- Deleting a team requires re-auth (`deleteTeam(teamId, authKey, totpCode?)`).
- Mobile already lists teams as spaces and has `teamsToConfirm` / `acknowledgeTeam`
  (`apps/mobile/src/vault-data.ts`); it has no create/manage screens.

## 4. Approaches considered

- **A. Vaults and teams are one concept** (rename Teams → Vaults; a one-member team is a vault).
  Smallest change, but rewords the whole team UI and one invite silently turns a private vault shared.
- **B. Personal vaults as one-member teams, marked as personal in an encrypted, synced list. ← chosen**
  No new storage kind on the server, reuses team sync/crypto/move/trash on every client; the Teams
  page stays for real teams. Cost: a small encrypted per-user record and filtering in three clients.
- **C. Real personal vaults on the server** (new owner kind, migration, new sync and crypto paths in
  every client). Weeks of work; for separate collections it buys nothing over B.

For the trust problem, two options were considered: **sync the trust list (chosen)** vs. only a
clearer per-device prompt (every device and every personal vault would still need approving once).
The prompt is built anyway, for teams approved before the sync existed and for genuinely new ones.

## 5. Design

### 5.1 The synced space list (new)

One encrypted record per user, the **space list**:

```
SpaceList {
  version: number            // inside the ciphertext; +1 on every write
  entries: {
    [teamId]: {
      state: "known" | "dropped"
      kind: "team" | "personal"      // meaningful for state "known"
      highestVersion?: number        // for "dropped": highest key version held (as tombstones today)
      at: string                     // ISO time of the last change to this entry
    }
  }
}
```

- Encrypted with the **account key** (core AEAD), AAD `space-list:<userId>`. New core helpers
  `encryptSpaceList` / `decryptSpaceList` with a zod schema, plus test vectors like other formats
  (`packages/core/test-vectors/space-list.json`, frozen).
- **Wire encoding** (inside the ciphertext): states and kinds are one-letter codes (`state`: `k`
  known / `d` dropped; `kind`: `t` team / `p` personal), so every value encodes to the same length,
  and the JSON is padded with ASCII spaces to a multiple of 512 bytes (JSON.parse ignores them). The
  ciphertext length therefore never tells the server whether a new space is a team or a vault.
- **Forward compatibility:** an entry that is not exactly a known v1 entry (an unknown state, kind or
  field, or not an object) is kept **opaque**: carried through merges and uploads unchanged and never
  used for trust. Only a malformed envelope (bad `version`, `entries` not an object) fails to decrypt.
- Server: nullable `space_list_enc` and `space_list_revision` (server counter, for optimistic
  concurrency only) on `users`, or a small `user_space_lists` table — builder's call. Returned in
  `PersonalSyncResponse` when the revision changed since the client's cursor (or always; it is small).
  New `PUT /api/space-list { spaceListEnc, baseRevision }` → 409 with the current copy on mismatch.
  The server never parses the ciphertext. Optional fields, so older clients keep working.
- **Known limit (accepted):** a brand-new device has no version to compare with, so a server could
  serve it an old list. Worst case: a team the user since left shows as trusted on that device,
  and only if the server also re-adds the user to it with an old sealed key. Accepted for this
  release; not worth a signed counter.
- **Rollback guard:** each device stores the highest `version` it has accepted (in `CachedTeams`).
  A decrypted list with a lower `version` is ignored (and not merged), and the device re-uploads its
  own. A list that fails to decrypt is ignored the same way (logged as a sync error, not fatal).
- **Merge** (on 409, and when a newer list arrives while local changes are pending): per entry, the
  later `at` wins; ties prefer `dropped`. `highestVersion` takes the max. When both entries are
  `known`, `personal` wins the kind (only `createVault` writes it; a device that acknowledges a vault
  before its entry arrived writes `team`). Opaque entries take part by their `at`. Result gets
  `version = max(local, remote) + 1` and is uploaded.
- `VaultAccount` treats the list as an extra source of `known` and `tombstones`: an entry `known`
  adds to `known`; `dropped` adds to `tombstones`. **Only explicit user actions write the list**
  (decided in review): create team/vault, accept an invite, "I know this team", and the user's own
  leave/delete. Automatic per-device changes (an invite merely seen, an "accepted" status in the
  list, a team missing from one sync) stay local, as today, so the server cannot turn one device's
  automatic change into trust or distrust on every device. The local `CachedTeams.known/dropped`
  stay as the offline cache.
- `dropped` entries are kept forever (they are tiny), so a later list never forgets a leave/delete.
- **First run / migration:** when a device with local `known`/`dropped` sees no list (or a list
  missing its entries), it merges its local state in (`at` = now, `kind: "team"`) and uploads.
  Until some device has done that, teams approved before this change still show the prompt (§5.4).
- Trust semantics are unchanged: a team that shows up confirmed and is *not* `known` in the list is
  still `unverified`. A `dropped` team that is listed again still needs acknowledging (rejoined).

### 5.2 Personal vaults

- `VaultAccount.createVault(name)`: same as `createTeam`, then sets the entry `{state: "known",
  kind: "personal"}` and uploads the list. Returns the id.
- `TeamView` gets `kind: "team" | "personal"` (from the list; `"team"` when absent).
  `teams()` keeps returning **all** team spaces (decided in review), so existing consumers keep
  working: spaces/save targets, `teamsToConfirm`, rotation and the account-deletion check
  (`lastAdminTeam` only blocks for teams with more than one member, which a personal vault is not)
  need no change. Only the UI splits by `kind`: the space switcher (personal vaults grouped after
  "My vault"), the Teams page (only `kind: "team"`), and hiding member/invite UI for personal ones.
- `kind` is cached locally with the trust state (a `CachedTeams` field, e.g. `personal: string[]`),
  so the creating device shows the vault as personal at once. A pending list upload is kept in the
  cache and retried on the next sync until it lands; until then other devices may show the new
  vault as unverified (accepted, short-lived).
- On the server a personal vault is an ordinary team with one admin member; no server change.
- Rename: `renameTeam`. Delete: `deleteTeam` (re-auth as today); the entry becomes `dropped`.
- Item moves, folders, trash, import/export target and search reuse the team code paths.
- A personal vault never shows invite/member/role/rotation UI. If its roster ever has more than one
  member (only possible via an older client or a hostile server), show it as a team instead and
  show nothing as personal — builder decides the exact display, but it must not stay "personal".

### 5.3 Clients

Web (`apps/web`)
- Space switcher: "My vault", then personal vaults (by name), then teams. `?space=<id>` unchanged.
- A **New vault** action next to the switcher (name prompt), plus rename/delete in a small vault
  settings page (reuse `team-settings.tsx` patterns, without member sections).
- Teams page lists only `kind: "team"`.

Extension (`apps/extension`)
- Personal vaults appear as save targets and in the popup's space list like teams do today,
  labelled as vaults. No create/manage UI in the extension (out of scope; link to web if needed).

Android (`apps/mobile`)
- `vault-data.ts` spaces include personal vaults (after "My vault", before teams).
- Settings (or the space dropdown) gets **New vault** and **New team** (name prompt, then switch to
  the new space). Rename/delete for personal vaults (delete asks the master password like the web).
- A **Manage teams on the web** link (existing web-link mechanism in `settings.tsx`).
- `VaultLike`/account interface in `vault-data.ts` grows `createVault`, `createTeam`, rename, delete.

### 5.4 The "needs approval" prompt (all three clients)

- When `teamsToConfirm` (unverified + rejoined) is non-empty, the vault page shows a banner:
  "N teams need your OK on this device" with a button to review and approve them (web: inline list
  or link to the Teams section; phone and extension: their existing confirm flows, made visible
  from the main screen).
- Approving updates the synced list, so other devices stop asking.

## 6. Testing

- Core: space-list encrypt/decrypt round trip, wrong AAD/user/key fails, schema rejects junk, vectors.
- vault-client: list applied on sync; rollback (lower version) ignored; merge rules; create/accept/
  acknowledge/drop update the list; migration from local `known`; new device trusts listed teams and
  not unlisted ones; personal vault created, listed by kind, excluded from teams; multi-member
  "personal" vault falls back to team.
- Server: PUT/409 behaviour, revision bumps, field in sync response, ownership (only self).
- Web, extension, mobile: switcher ordering, New vault/New team flows, Teams page filtering, banner.

## 7. Left to the builder

- Server storage shape (column vs table), exact endpoint path and response field names.
- Upload debouncing/retry; when exactly the list is fetched (piggyback on sync is preferred).
- Exact copy and placement of buttons and banners, following each client's existing patterns.
- Whether the web vault settings page is a new route or a variant of team settings.
