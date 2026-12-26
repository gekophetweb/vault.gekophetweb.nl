# Vault — Teams (Company Sharing) — Design

Date: 2026-11-27
Status: Approved, implemented on `feature/teams`
Builds on: `docs/superpowers/specs/2026-11-26-password-vault-design.md` (the "main spec"). This design
lifts the "sharing" non-goal in main spec §3. Everything not mentioned here stays as the main spec says.

## 1. Intent

A **small company** can create a **team** in the vault and keep its shared logins there. The logins
belong to the company, not to whoever created them, so they stay when someone leaves. **Admins**
decide who is in the team.

**Why:** today every item belongs to one person. A company that shares logins has to pass passwords
around outside the vault, and loses them when the person who stored them leaves.

What counts as success: a company admin creates a team, invites colleagues, moves the company's logins
into it, and every member sees and uses them on web, extension and phone. When someone is removed,
their access ends straight away and the admin knows which passwords to change.

## 2. Goals

- Anyone can create a team and becomes its first **admin**. Teams are free, like everything else.
- Admins invite people by email. An invitee joins only after **accepting**, and becomes a member
  only after an admin **confirms** them (§6.4).
- One person can be in several teams, alongside their personal vault.
- **The team owns team items.** An item is either personal or the team's, never both.
- **Every member sees every team item.** There are no collections or per-item access lists.
- Team items have the same features as personal items: TOTP, folders (nested), trash, conflict copies, search.
- A member can move a personal item into a team. It then leaves their personal vault.
- Removing a member ends their access straight away, rotates the team's keys, and gives admins a list
  of items whose passwords the removed person could have seen.
- Zero-knowledge stays: the server never sees a team key, an item key or a team item in plaintext,
  and it can't secretly add itself (or anyone) as a member.

## 3. Non-goals (this phase)

- Collections, or limiting which members see which team items.
- Sharing a single item with a single person, or sharing a personal item without handing it over.
- A read-only member role. *(Two roles only: admin and member, §5.)*
- Policies an admin enforces on members (require 2FA, minimum master password, disable export).
- An admin resetting a member's master password or recovering their account.
- SSO, SCIM or directory sync. Billing or paid tiers.
- Team management screens in the browser extension and phone app. They **show and use** team items in
  this phase; creating teams, inviting and removing are on the web app only. *(my call)*

## 4. Anti-goals (failure even if it "works")

- The server or its operator can read a team item, or can add a key of its own so a client wraps the
  team key for it.
- A removed member can still read or change team items through the server.
- A team loses its items because the person who created them left or deleted their account.
- A team ends up with no admin, so nobody can manage it.
- A member's edit to a team item is silently overwritten by another member's edit.
- An outsider can find out whether an email address has an account by inviting it.

## 5. Roles *(my call)*

| | Member | Admin |
|---|---|---|
| See, copy and autofill team items | ✓ | ✓ |
| Create, edit, move into the team, trash and restore team items and folders | ✓ | ✓ |
| Invite people, confirm and remove members, change roles | | ✓ |
| Rename or delete the team, rotate keys, export the team, view the team log | | ✓ |
| Leave the team | ✓ | ✓ (unless they are the last admin) |

- A team always has at least one admin. The last admin can't leave, be demoted or be removed. They can
  promote someone first, or delete the team.
- Moving a team item **out** to a personal vault isn't offered. A member can **copy** a team item into
  their own vault (they can read it anyway). *(my call: otherwise any member could take an item away
  from the company.)*

## 6. Approaches

### 6.1 Considered

**Where team items live**

| | Approach | Trade-offs |
|---|---|---|
| **A (chosen)** | The existing `items` and `folders` tables get an optional `team_id`. A row belongs either to a user or to a team. | One code path for sync, conflicts, trash and restore. Every query must check access through team membership, so access bugs hide there and need heavy testing (§11). |
| B | Separate `team_items` / `team_folders` tables and endpoints | Access rules easier to see. Sync, conflicts, trash and restore built twice, and they drift. |

**How members get the keys**

| | Approach | Trade-offs |
|---|---|---|
| **A (chosen)** | One **team key** per team, wrapped to each member's public key. Team item keys are wrapped with the team key. | Adding a member wraps one key. Removing one rotates the team key and re-wraps the team's items on the admin's client. |
| B | Every item key wrapped to every member directly | No team key, but adding a member re-wraps every item, and the server stores items × members keys. Dropped. |

**Chosen: 1A + 2A**, by the user, with the keypair primitive and admin confirmation (below) as Claude's calls they accepted.

### 6.2 User keypairs *(Claude's call, accepted)*

- Every user gets an **X25519 keypair**, via `@noble/curves` (pure TypeScript, so web, extension
  and phone run the same code). WebCrypto's X25519 isn't reliable on React Native. RSA-OAEP means large
  keys and slow key generation on phones.
- The **private key** is encrypted with the account key (AES-256-GCM, AAD `"private-key"`) and stored on the
  server. The **public key** is stored in plain. A master password change or a recovery doesn't touch them,
  because the account key doesn't change.
- **New accounts:** `createAccount()` makes the keypair, and register sends it.
- **Existing accounts:** on the next unlock, the client makes a keypair and uploads it
  (`PUT /api/account/keys`, accepted only while the user has none). A user without keys can't create,
  accept or be confirmed into a team, and the UI makes the keys on the spot.
- **Fingerprint:** the first 128 bits of SHA-256 of the public key, shown as 8 groups of 4 hex characters.

### 6.3 Sealed box (wrapping a key to a public key)

`seal(recipientPub, plaintext, aad)`: a new ephemeral X25519 key → ECDH → HKDF-SHA256 (salt
`ephPub ‖ recipientPub`, info `"vault/seal/v1"`) → AES-256-GCM with `aad`. The output is an EncString-style
string with its own version prefix holding `ephPub`, nonce and ciphertext. It lives in `packages/core`, with
fixed test vectors that run on every platform, like the rest of the crypto (main spec §7.3).

### 6.4 Team keys and confirmation

- **Team key:** a random 256-bit key with a `key_version` that starts at 1.
- **For each confirmed member:** `seal(memberPub, teamKey, "team-key:<teamId>:<keyVersion>:<memberUserId>")`.
- **Team item key:** wrapped with the team key, AAD `"team-item-key:<teamId>:<keyVersion>:<itemId>"`.
  The payload keeps the AAD `"item:<itemId>"`. The team id in the AAD means the server can't pass off a
  team's item as personal, or as another team's.
- **Team folder names** are encrypted with the team key, AAD `"team-folder:<teamId>:<keyVersion>:<folderId>"`.
- **The roster** (the verified members) is encrypted with the team key, AAD `"team-roster:<teamId>:<keyVersion>"`:
  `{ members: { userId, publicKey }[] }`, each the exact public key the team key was sealed to. The creator's
  client writes it with itself in it; each confirm adds the confirmed key (below); each rotation rewrites it
  under the new key with exactly the members it sealed to. The server stores it (`teams.roster_enc`) but can
  neither read nor forge it.
- **The key chain:** every rotation also sends `wrapKey(K_N+1, K_N)` with AAD `"team-key-back:<teamId>:<N+1>"`
  (`team_key_links`): the new key wraps the old one, never the other way round. A forward link (the old key
  wrapping the new one) would hand every later key to a removed member who kept an old key and ever sees the
  database (a backup, a compromised server), undoing the rotation. A member that holds `K_N` takes a newly
  sealed `K_N+k` only if walking the links back down from `K_N+k` unwraps to exactly the `K_N` it holds; otherwise it keeps its key and reports an error. It also never takes a key
  version lower than the highest it has seen, nor a different sealed key for a version it already holds.
  *Residual risk:* a member with no earlier key for the team (just confirmed, or on a new device) takes its
  first sealed key on trust (trust on first use), so a hostile server could hand a newly confirmed member a
  key of its own. The fingerprint check covers the admin's side only. Trust on first use happens once per
  team per device: a team dropped from a device (removed, left, deleted, or just missing from a list) leaves
  a tombstone there with the highest key version held. If the team is listed again, even after a genuine
  re-invite, its key is not taken and the team stays closed under "Teams you were in before". It opens only
  when the user says they know it, with a notice that says why. An `accepted` listing or an invite does not
  clear the tombstone; only that acknowledgement does. After it, the key is again taken on trust.
  One other thing clears it (security review 2026-12-23): a safety-number check with the admin that passes while the
  invite is accepted and waits for confirmation. An admin of a team with signed lists can't confirm anyone without that check,
  and it was refused for a team this account had left, so neither side could go on. The key then comes only from a list
  that starts from the check.
- **The rotating admin is in their own rotation.** A rotation is built only if the admin is listed as a
  confirmed member and is in the roster with their own public key. The admin keeps the sealed copy it built
  for itself, never the one the server answers with.
- **The team name** is encrypted with the team key. *(my call, to check: it keeps the name zero-knowledge, but
  the invite email and the accept screen can only show who invited you, not the team name. The name appears
  once an admin confirms you.)*

**Joining, in three steps:**

1. **Invite.** An admin enters an email. The server stores the invite and emails a notice (no token in it:
   the invitee accepts from the Teams page, by invite id). The reply is
   the same whether or not the email has an account. Someone without an account signs up first, then the
   invite is waiting for them.
2. **Accept.** The invitee accepts while logged in, with a verified email that matches the invite, and the
   server records their user id. They are now
   `accepted`: they can see the team in a list but get no keys or items.
3. **Confirm.** An admin's client fetches the invitee's public key and shows its fingerprint. The admin
   can compare it with the one the invitee sees in their settings (in person, by phone). Then the client
   seals the team key to it and, in the same request, sends the roster with exactly that key added (built on
   the current roster: a confirm built on an older one answers `409`, and the client reloads and retries).
   Only now is the member `confirmed`.

**Teams this device never saw an invite for.** A team shows in the switcher and as a move target only when
this device created it, saw an invite for it, or saw the membership as `accepted`. A team that shows up
already confirmed (which only the server, or another device of the same user, could arrange) is listed apart
on the Teams page as "Added without an invite you accepted", with an "I know this team" button; until then
it is no space and no move target. The flag is per device.

The comparison is offered, not forced. Without it, a hostile server could still hand the admin a key of its
own at this step. With it, it can't. The UI says this in one plain line.

### 6.5 Removing a member and key rotation

1. An admin removes a member (or a member leaves). The server ends their access **straight away**: their
   membership row is deleted, and every team endpoint and sync answer for them stops in the same transaction.
2. The team is marked **rotation pending**. The next time an admin's client is unlocked, or right away if one
   is, it rotates:
   - first it checks the members the server lists as confirmed against the roster: each must be in it with
     exactly the listed public key, else the rotation stops ("A member's key doesn't match the one confirmed —
     rotation stopped"), nothing is sent and the team stays pending. A roster member no longer listed is the
     removed one and is left out (the server never edits the roster). A team without a roster (made before
     rosters) can't rotate until its members are confirmed again;
   - a new team key at `key_version + 1`, sealed to each remaining confirmed member's **roster** key, with the
     new roster and the key-chain link;
   - **a new item key for every team item**, with the payload re-encrypted. *(my call: re-wrapping alone isn't
     enough, because the removed member's client may have kept the old item keys)*;
   - every team folder name and the team name, re-encrypted.
   This covers items and folders in the trash too. It sends all of this as one `POST /api/teams/:id/rotate` with the team revision it was based on. The server
   applies it in a single transaction, or answers `409` if anything in the team changed in the meantime, and the
   client syncs and tries again. The request must contain every live and trashed row of the team, or it's
   refused. This endpoint has its own body limit, the team's storage quota, instead of the usual 256 KiB.
   A member confirmed during rotation pending gets the old key, and the rotation then includes them.
3. Members can keep reading and writing during rotation pending. Writes still use the old key version, and the
   rotation includes them, because it starts from the newest revision.
4. **"Passwords to change" list:** every live team item that existed while the removed person was confirmed.
   Admins see it after a removal and can tick items off. *(my call: the list of item ids, with who was removed
   and when, is stored in `teams.notes_enc`, encrypted with the team key, so the server doesn't learn which
   items are ticked off. Being exact about "could have seen" isn't possible, so it's every item the person had
   access to.)* The server keeps who was removed and when (email and time) as `teams.pending_removals`;
   the rotating admin's client builds the notes from it (adding the item ids) in the same `rotate` request, and the list is
   cleared once the rotation is applied.
5. **Cached keys across a lock.** The client keeps the sealed team keys of every version it has seen, so a lock
   in the middle of a rotation doesn't strand cached rows that are still under an older key.

The UI says plainly that rotation stops future access, but whatever the person already saw or copied can only
be fixed by changing those passwords.

## 7. Data model (server)

New tables:

```
teams          id, name_enc, key_version, rotation_pending (bool), revision, purged_revision,
               sync_epoch, notes_enc NULL, roster_enc NULL, pending_removals (jsonb), created_at
               (no deleted_at: deleting a team is immediate, §8)
team_members   team_id, user_id, role ('admin'|'member'), status ('accepted'|'confirmed'),
               wrapped_team_key NULL, key_version NULL, confirmed_at NULL, created_at
               PRIMARY KEY (team_id, user_id), CHECKs on role and status, index on user_id
team_invites   id, team_id, email (lowercased), invited_by, expires_at, mailed_at NULL,
               created_at        (accepted by id: no token; the row is deleted on accept)
team_key_links team_id -> teams ON DELETE CASCADE, key_version, link_enc
               PRIMARY KEY (team_id, key_version)
user_keys      user_id PK, public_key, private_key_enc, created_at
```

Changes to existing tables:

```
items        user_id becomes NULL-able (still ON DELETE CASCADE, for personal rows)
             + team_id NULL REFERENCES teams ON DELETE CASCADE
             + key_version NULL      (set for team items)
             + created_by NULL REFERENCES users ON DELETE SET NULL   (team items only)
             CHECK exactly one of user_id / team_id is set
folders      the same four changes
audit_log    + team_id NULL         (no foreign key, so team events outlive a deleted team; team events: invited, accepted, confirmed, removed, left,
                                     role_changed, rotated, renamed, exported, deleted)
             user_id is SET NULL when the account is deleted. On account delete the user's personal rows are
             deleted and the team rows are kept but scrubbed of ip_hash and user_agent.
space_moves  item_id, user_id, revision, created_at
             (an item that left a personal space; personal sync reports it as gone, §8)
```

- A row is a team row when `team_id` is set, else personal. Team rows have `user_id` NULL, so deleting the
  user who created them never cascades into the team. Composite foreign keys keep the folder and its
  items in the same space: `(folder_id, team_id)` and `(parent_id, team_id)` reference `folders(id, team_id)`,
  and `(folder_id, user_id)` and `(parent_id, user_id)` reference `folders(id, user_id)` (unique indexes on
  both pairs). With MATCH SIMPLE a NULL in either column skips a key, so each covers exactly one kind of space;
  the write paths still check that the folder is live and in the space.
- **Revisions per space.** A team has its own `revision`, `purged_revision` and `sync_epoch`, exactly like
  `users` today. A write to a team row bumps the team's revision (and so serializes that team's writes),
  not the user's.
- `notes_enc` holds the "passwords to change" list (§6.5), encrypted with the team key. `pending_removals`
  holds what the server knows until the notes are rewritten: who was removed and when.
- **Limits** *(my call)*: 50 confirmed members per team, 20 teams per user, the per-user item limit and
  storage quota apply per team as well, and 20 open invites per team.

## 8. API

```
PUT    /api/account/keys                  first upload of a keypair (existing accounts)
GET    /api/teams/:id/members/:userId/public-key   for confirming (admin; only for an `accepted` member)

POST   /api/teams                         create: name_enc, own sealed team key
GET    /api/teams                         my teams, role, status, pending invites for my email
PATCH  /api/teams/:id                     rename (admin)
DELETE /api/teams/:id                     delete the team and all its items, after re-entering the
                                          master password; gone for everyone at once (admin; the last
                                          active one also from a network the team doesn't allow)
POST   /api/teams/:id/invites             invite by email (admin); re-mails an address at most every
                                          12 hours (same answer), rate-limited per IP (30/hour)
DELETE /api/teams/:id/invites/:inviteId   cancel an invite (admin)
POST   /api/team-invites/:id/accept       accept, by invite id (logged in; email must match)
DELETE /api/team-invites/:id              decline an invite (the invitee)
GET    /api/teams/:id/sync                one team's space (members only)
GET    /api/teams/:id/key-links?since=v   the key chain above version v (confirmed members only), in pages
GET    /api/teams/:id/members             members with role and status; for admins also the confirmed
                                          members' public keys (needed to re-seal the key on rotation)
                                          and the pending removals
POST   /api/teams/:id/members/:userId/confirm   sealed team key + new roster, built on baseRosterEnc (admin)
PATCH  /api/teams/:id/members/:userId     change role (admin)
DELETE /api/teams/:id/members/:userId     remove (admin) or leave (self)
POST   /api/teams/:id/rotate              new key version + all re-wrapped rows, roster and key link (admin)
POST   /api/teams/:id/hold-writes         only this admin may change the team for a moment (admin, signed)
PUT    /api/teams/:id/notes               the "passwords to change" list (admin)
GET    /api/teams/:id/audit               team log (admin)

POST   /api/items/:id/move-to-team        teamId, new wrappedItemKey, payloadEnc, folderId, baseRevision
```

- **Items and folders:** the existing `PUT`/`DELETE`/`restore` endpoints take an optional `teamId` in the
  body. With it, the write goes to that team's space and bumps its revision. Every lookup goes through one
  helper that answers "may this user write here?" from `team_members` (confirmed only). A row in a space the
  user can't reach answers **404**, the same as a row that doesn't exist.
- **Move to team** runs in one transaction across both spaces: the row keeps its id, gets the new key and
  `team_id`, and loses `user_id`. A `space_moves` row is written at the new personal revision, and both
  revisions are bumped. The owner's next personal sync lists the id under `moved` (the client drops its
  personal copy), and the team sync brings the team copy. Purging old `space_moves` rows follows
  `purged_revision`, like tombstones.
- **Writes after a rotation:** a team write whose `wrappedItemKey` is for an older `key_version` than the team's
  current one answers `409` with the current row, so the client syncs, gets the new team key and redoes the
  write.
- **Sync:** each space syncs on its own. `GET /api/sync` stays the personal sync (`since`, `epoch`) and adds a
  `teams` array and `moved` (ids that left the personal space for a team). The `teams` array is the whole team
  metadata, the same as `GET /api/teams`: per team its id, role and status, and for confirmed members also
  `name_enc`, `key_version`, the member's `wrapped_team_key`, `rotation_pending`, the member count,
  `roster_enc`, and (admins) `notes_enc`. An `accepted` member gets only the id, role and status. There is no
  `removed` array: a team missing from the list is gone, and the client deletes everything it cached for it
  before anything else. The client then calls `GET /api/teams/:id/sync?since&epoch` per confirmed team, which
  carries only the space: revision, epoch, `reset`, and its changed folders and items.
- **Offline edits of moved items.** An edit made offline to an item that has meanwhile moved into a team
  becomes a personal conflict copy; the team's copy is untouched.
- Request and response shapes are Zod schemas in `packages/api-client`, as today.

## 9. Clients

- **`packages/core`:** keypairs, `seal`/`open`, fingerprints, team key create and unwrap, `encryptTeamItem` /
  `decryptTeamItem`, team folder and name encryption, and a `rotateTeam` helper that takes the decrypted team
  and returns the full rotation request. New test vectors for each.
- **`@vault/vault-client`:** a vault is now a set of **spaces** (personal plus each team), each with its own
  cursor, cache and conflict copies. A conflict copy of a team item is created in the same team.
  Rotation is triggered here when an unlocked admin sees `rotation_pending`. The offline cache stays encrypted,
  and a team's cache is dropped when sync lists it as removed.
- **Web app:**
  - A space switcher in the sidebar: "My vault" and each team. "All items" search covers every space, and
    each result shows which space it's in.
  - Team settings (admins): members with role and status, invite, confirm with fingerprint, remove,
    change role, rename, delete, team log, the "passwords to change" list.
  - Item screen: "Move to team…" on personal items, "Copy to my vault" on team items. The move warns that the
    item will belong to the team.
  - Settings shows your own fingerprint.
- **Extension and phone:** team items show up in lists, autofill and TOTP like personal ones, labelled with
  the team name. The extension popup has a vault switcher like the web app's (main design spec §8.5). No team
  management screens (§3).

## 10. Other behaviour

- **Account deletion:** blocked while the user is the last admin of a team that has other members. The UI asks
  them to promote someone or delete the team. A team where they are the only member is deleted with the account.
  Team items they created stay with the team. *(my call)*
- **Export:** a personal export covers the personal vault only. Admins can export a team separately, from the
  same formats, with the same master-password prompt and audit entry. *(my call)*
- **Import:** imports can go into a team (admins and members). *(my call)*
- **GDPR:** team members and admins see each other's email addresses. The privacy policy mentions this, and
  deleting an account removes the person from every team.
- **Emails:** invite (with the inviter's email, not the team name), "you were confirmed", "you were removed".

## 11. Testing

Integration tests against real Postgres, as in Phase 2. The pinned cases:

1. **Access, the biggest risk.** For every items, folders, sync and team endpoint: a non-member, an
   `accepted`-but-unconfirmed member and a removed member get 404 or nothing in sync, and can't tell a team row
   from a missing id. A member can't do admin actions. One test table over all endpoints × all roles.
2. **Removal.** Right after removal the person's next sync lists the team as removed, and every write fails.
   After rotation, an old team key and old item keys decrypt nothing the team holds.
3. **Rotation races.** A member edits during rotation: the rotation gets `409`, retries, and the edit survives.
4. **The last admin** can't leave, be demoted, be removed or delete their account while others are in the team.
5. **Invite probing.** Inviting an email with and without an account gives the same answer and timing class.
6. **Concurrent edits** by two members on one team item: one `409`, and a conflict copy in the team.
7. **Moving an item** into a team: gone from the owner's personal sync, present in the team's, in one step,
   and the old personal item key can't open the team copy.
8. **Crypto vectors:** seal/open, fingerprint and team AADs pass on Node, browser and React Native. A swapped
   team id or key version in any AAD fails to decrypt.

Playwright: admin creates a team, invites a second user, who signs up and accepts. The admin confirms with the
fingerprint, moves an item in, and the second user sees it. The admin removes them, rotation runs, and the item
is gone from their vault.

## 12. Delivery

A new phase between Phase 2 (server and web) and Phase 3 (browser extension), so the extension and phone app
are built knowing spaces exist. It gets its own plan in `docs/superpowers/plans/`. Rough order:

1. Core crypto: keypairs, sealed box, team keys, vectors.
2. Account keypairs: register, upload for existing accounts.
3. Teams, members, invites and confirmation (server + api-client).
4. Team items and folders, spaces in sync, move to team.
5. Removal and rotation.
6. `vault-client` spaces.
7. Web UI.
8. End-to-end tests.

## 13. Left to the builder

- Exact UI layout, wording and email templates.
- Invite lifetime (suggested: 7 days).
- How sync cursors are encoded on the wire, as long as each space keeps its own revision and epoch.
- Index choices for the new `team_id` columns.

## 14. Calls made by Claude (to check)

- Two roles, admin and member, where members can create, edit and trash team items (§5).
- No moving items out of a team; copying is allowed (§5).
- X25519 with `@noble/curves` and the sealed-box construction (§6.2–6.3).
- Admin confirmation with an optional fingerprint check (§6.4).
- The team name is encrypted, so invites can't show it (§6.4).
- Rotation makes new item keys and re-encrypts payloads, not just re-wraps (§6.5).
- The "passwords to change" list is every item the removed person had access to (§6.5).
- Limits: 50 members per team, 20 teams per user (§7).
- Team management only on the web app this phase (§3).
- Account deletion is blocked for the last admin of a team with others in it (§10).
- Team export is separate and admin only. Imports can go into a team (§10).
- Deleting a team is immediate and final, behind the master password, with no 30-day undo (§8).
- Delivery as its own phase before the extension (§12).

## Security review changes (2026-12-13)

- The team activity log names the member an event is about (confirmed, role changed, removed) and the new role.
  Withdrawn and declined invites and notes changes are logged too.
- Creating a team with an id that a deleted team's log rows still name is refused, so a new team never shows an
  old team's log.
- Open invites an admin sent are deleted when they are made a member, removed, or leave.

## Security review changes, third round (2026-12-14)

- **Passwords to change.** Each item is listed once, under the last removal it is due for. Finished and purged items go at
  the next rotation, so the list is never longer than the team's items and always fits the request. A list that didn't
  fit kept the next person from being removed.
- **Rotation limits.** The body limit of `rotate` covers a team filled to every cap. One rotation per account is read at a
  time, and there is a rate limit per account.
- **Folder loops.** The server refuses a folder under itself whatever the case of the ids, the database has a check for
  it, and clients stop at a loop in what the server sends.
- **Emptying the trash.** `POST /api/teams/:id/empty-trash` (admin) deletes the team's trash for good, with a full pull for
  every member after it. Logged as `team_trash_emptied`. *(Eighth round, 2026-12-25: signed, only what the device had synced, and with
  the password also live rows that no key opens. Main design, "eighth round: login and teams".)*
- **Invite mails.** One person can send an address two invite mails a day, so nobody can use up the address's limit.

## Security review changes, fourth round (2026-12-14)

- **Passwords to change include the trash.** A removed member could read trashed items too, so they are listed.
- **Invite mails.** Past the address's daily limit, a team that hasn't mailed the address today may still mail it, up to
  20 a day in all. One busy team can't use up the address's mails for every other team.
- **Team limits count active memberships.** A suspended membership (a removal not finished) doesn't count toward
  the user's team limit. Giving access back is refused (`400 limit`) when they are in too many teams already.
- **Finishing removals.** The web app asks once and finishes every removal that isn't finished in one key change. The
  extension and the app say so when a removal this admin started isn't finished, or when a key change failed.
- **Saving to a team you were removed from** is refused once ("you can't save to this team any more"), not retried
  as a new item.
- **The vault picker** in the extension and the app groups teams apart from the user's own vaults and marks them
  "Team:", so a team called "My vault" doesn't pass for the user's own.

## Security review changes, fifth round (2026-12-14)

- **A removal names the user.** `pendingRemovals` entries carry the removed member's `userId`. A client that finds a
  member it trusts missing from the list only accepts that when a pending removal names that very user; a count of
  removals the server made up no longer covers it.
- **A removal is remembered on the device.** The admin's device keeps the members it is removing until the key
  change lands. A server that quietly gives access back can't make it forget: the next sync finishes the removal.
  Giving access back on purpose clears it.
- **Someone already gone doesn't block the key change.** A rotation that removes a member who has left meanwhile
  goes ahead (that id is skipped).
- **A member whose access is stopped can't leave instead.** Leaving is `404` for a suspended membership, so the
  removal finishes as one (audit, mail, key change).
- **Giving access back** takes the member's user row lock before the team lock, so it can't race their team limit.
- **Open invites per address.** One address holds at most 50 open invites from other teams (`400 limit`), so many
  senders can't fill its list.
- **A team closed on this device** (its own check conflicts, or it waits for a check after a key change) takes no
  writes either: rename, notes and confirm are refused, not only syncs.

## Security review changes, sixth round (2026-12-14)

- **A removal the server hides still runs.** When stopping a member's access gets `404` (an older server, or one that
  says they're gone), the admin's device still remembers the removal and changes the key without them at once,
  whatever the server says is owed. Someone who really left is `gone` to the server, which skips their id.
- **The passwords to change name a hidden member too.** A member the rotation removes but the server no longer lists
  is still added to the list, by the address the admin's screen knew (or a label when none).
- **Invites per address.** One inviting account holds at most 5 open invites to one address over all its teams. An
  address with 50 open invites makes room for a new one by dropping the oldest invite of whoever holds the most there,
  so a few accounts that fill it only push out their own.
- **Invite mails per account.** One account sends at most 50 invite mails a day, to every address together; past that
  invites are still made, without mail.
- **Rotation body limit per team.** A key change may be as large as what that team stores (its rows re-encrypt to the
  same size), plus room for folder names, the notes and the members; no longer the size of a full team for every
  team. At most 4 are read at once on the whole server (`429` with `Retry-After` past that).
- **Team creation and renames** are audited in the same transaction as the change.
- **Accepted limit: notes within a key version.** The list of passwords to change can be served as an older copy
  under the same key version. Within a version it only changes by ticks, and every rotation writes the full list, so
  an older copy can only bring back items already ticked off: more to check, never fewer.
- **Accepted limit: a made-up departure.** A server that hides a member and records a departure for them makes the
  next key change leave them out (they lose access; they gain nothing). The admin sees it as a removal in the
  passwords to change list.

## Security review changes, seventh round (2026-12-15)

- **Slow uploads can't hold up key changes.** Only a team whose key change may be over 8 MiB takes one of the four
  server-wide slots; smaller ones don't wait for them. Each body must arrive within 60 seconds (`408`). The busy check
  runs before the per-account limits, so a `429` "busy" costs the caller nothing.
- **The key-change size check** reads stored sizes (`octet_length`) instead of unpacking every row.
- **Invite room per address.** A refresh of a team's invite to a full address drops nobody's invite; the sender's own
  invite from that team counts towards who holds the most.
- **Dropped invites are logged** in their team (`team_invite_dropped`, with the reason): one pushed out for room, and
  ones dropped because their sender stopped being an admin (removed, left, suspended, made a member).
- **A suspended member who deletes their account** is logged as removed (`team_removed`), not as having left.
- **Removals still owed go along.** A removal key change also removes everyone this device still remembers removing,
  so a server that quietly gave one of them access back doesn't get them the new key.
- **No older key after a rejoin.** A team this device was dropped from and took back keeps, as its lowest key version,
  the highest one it held before (`versionFloors` in the cache): a server can't hand it an older key that a member
  removed since holds.

## Security review changes, eighth round (2026-12-15)

- **Key change uploads: per account first, then a byte budget.** The seventh round read each body before the
  per-account limits, so one account could hold all four big-team slots with slow uploads, or send hundreds of small
  ones at once. Now each account has one key change upload at a time *(ninth round of 2026-12-25: each session one, an
  account three)* and is charged for it (60 an hour) before
  anything is looked up or read; every upload then reserves its team's body limit out of 256 MiB for the whole server
  (busy: 429), and one that isn't in after 60 s is cut off (the connection goes) with its reservation held until the
  read stops. Node's own limit for a request to arrive is 2 minutes.
- **Syncs per account.** A full sync builds a whole space (up to 64 MiB) in memory and had no limit. An account now
  runs 4 syncs at once, personal and team together (more wait their turn, up to 64; then 429), and gets 300 full
  answers (a full sync, or a reset) an hour. *Accepted:* a client that reads a big answer very slowly still keeps it in
  memory until it is sent.
- **Team notes changes** are limited to 60 an hour per account, before anything is read.
- **Storage across teams.** Each team holds 64 MiB, and one account may create 20 teams. The team items one account
  created, in all teams together, may now take 256 MiB.
- **Invites to a full address.** When the sender ties for holding the most invites there, their own oldest goes; if
  they hold none to drop (everyone there holds one), the invite is refused (`limit`) instead of pushing out another
  team's.
- **The team log names deleted accounts.** Each team row keeps the actor's and the target's email from when it was
  written (`actor_email`, `target_email`), so admins still see who did what after an account is deleted. These
  emails stay in the team's log after the account is gone.
- **Moved items need a team sync that worked.** A team only confirms an item the server says moved out of the
  personal vault when its sync reached the server just now, and its copy is no older a save than the personal one.
  *Accepted:* a team member, working with the server, can still put content of their own under a moved item's id;
  members can edit team items anyway.

## Security review changes, ninth round (2026-12-15)

- **A key change can't make items bigger.** It re-encrypts the very bytes (rekeyTeamItem), so an item that comes back
  more than 64 bytes bigger is refused (`quota`). Before, repeated key changes could grow a team to 64 MiB past the
  eighth round's 256 MiB per account.
- **Key change uploads.** The reservation is what the request says it sends (Content-Length, at most the team's limit);
  a body must keep pace (after 5 s, at least its even share of the bytes reserved for the time gone by, all of it within
  60 s) or it is cut off early; bodies up to 8 MiB have a 64 MiB lane of their own; one network runs two at once; and a
  "server busy" answer no longer counts against the account's 60 key changes an hour. *Accepted:* a few accounts that
  really upload at full speed can still fill the shared budget for big teams for a while.
- **Team storage is charged to who makes an item bigger.** A save that grows an item is charged to the account saving
  it, and the item counts as theirs from then on (`items.created_by`). A member can no longer fill another member's
  256 MiB with their edits, and a creator who left or was deleted no longer blocks edits to their items.
- **Invites to a full address.** When everyone there holds one invite, the invite of a sender whose account is gone or
  newer than this sender's makes room, the newest first; else the invite is refused. Fresh sign-ups can no longer
  block an address for older accounts.
- **Activity log emails** of a deleted account are kept 90 days (`DELETED_EMAIL_DAYS`), then cleared; those of a team
  that no longer exists are cleared at once. Personal rows never had them.
- **Team syncs** are charged per member and team (see the vault spec's ninth round), so a team's own purges use up only
  that team's syncs; emptying the trash is limited to 20 an hour per account.
