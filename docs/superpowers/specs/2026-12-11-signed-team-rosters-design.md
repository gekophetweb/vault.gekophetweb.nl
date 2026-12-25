# Vault — Signed Team Rosters and the Required Safety-Number Check — Design

Date: 2026-12-11. Status: draft, for review.

## 1. Why

A member's device takes a newer team key when walking the backward key links down from it ends in the
key it already holds (`TeamSpace.verifyPending`, `packages/vault-client/src/team-space.ts`; teams spec
§6.4). That proves only that whoever made the new key knew the old one. Sealed boxes are anonymous and
the roster is plain AEAD under the team key, so nothing proves an **admin** made it.

**The attack this closes (security review 2026-12-11, finding H1):** an admin removes M at version `v`.
A hostile server (or anyone with write access to the database) working with M, who still holds `K_v`,
makes `K′`, wraps `K_v` under it, writes a roster of its choice under `K′`, seals `K′` to every
remaining member and serves that as `v+1` to everyone but the rotating admin. Members take `K′`, and
everything they write afterwards is readable by M.

It also closes two neighbours from the same review:
- **M3, trust on first use for a newly confirmed member:** the first sealed key is taken unchecked, so
  the server can confirm a member into a team of its own making (teams spec §6.4 "residual risk"; team
  key anchors spec §2 names this as the separate "signed seal + safety number" work).
- **L4, the admin's fingerprint comparison is optional:** a server can swap in its own public key at
  confirm time and every later rotation seals to it.

## 2. Goals, non-goals, anti-goals

**Goals**
- A device takes a team key, or a change to the team's members or roles, only when it is signed by
  someone who is an admin in the newest member list this device trusts.
- No device trusts a team before its user has done the safety-number check with an admin, once per
  person per team (Jaap, 2026-12-11: required check, option B).
- The check is done once per **account**, not per app or device: web, extension and phone share it
  through the synced space list.
- Existing teams switch over by every member doing the check once (Jaap, 2026-12-11).
- Removing a member or an admin cuts them off with no extra steps.

**Non-goals**
- **A server hiding changes (forking views).** A server can still show some members an older member
  list, for example hide a removal from them, until they see a newer signed one. There is no public
  log. This stays a documented known limit (§8).
- A leaked account key, a compromised device or browser (out of scope per `SECURITY.md`).
- Replacing the key links or the anchors: both stay as they are and keep their jobs.

**Anti-goals (failure even if it "works")**
- A check that can be clicked through ("they match" without comparing).
- Any path where the server's word alone makes someone admin, adds a key a team key is sealed to, or
  makes a device accept a team key.
- Locking existing members out of data they already have during the switch-over.
- Older apps silently dropping the new trust data from the synced space list.

## 3. How it works today (what this builds on)

- **User keys:** one X25519 keypair per user (`packages/core/src/user-keys.ts`); the private key is
  encrypted with the account key (AAD `"private-key"`), stored in `user_keys`. Existing accounts got
  theirs on the next unlock (`PUT /api/account/keys`, accepted only while the user has none).
- **Roster:** `{ members: { userId, publicKey }[] }`, encrypted with the team key (AAD
  `team-roster:<teamId>:<keyVersion>`), stored as `teams.roster_enc`. Written by the creator, by each
  confirm (with `baseRosterEnc` as a compare-and-swap) and by each rotation.
- **Roles** live only on the server (`team_members.role`), changed by `PUT …/members/:id/role`.
- **Key links** point backwards and are never deleted; `GET …/key-links?since=` returns them.
- **Anchors:** each space-list entry can hold an HMAC fingerprint of one team key version, so a new
  device of the same user doesn't take a first key on trust (team key anchors spec).
- **Fingerprint check (admin side only):** the confirm screen shows the member's public-key
  fingerprint; comparing is optional (`apps/web/src/components/ConfirmMember.tsx`).

## 4. Approaches

| | Approach | Trade-off |
|---|---|---|
| **1 (chosen)** | A personal **Ed25519 signing key** per user, and a **signed chain of member lists**: each list is signed by someone who was admin in the previous one | One new key per user, rolled out like the encryption keys. Removing anyone, admin or not, needs nothing extra: the next signed list leaves them out. |
| 2 | One shared signing key per team, held by every admin | One key to trust per team, but removing an admin means replacing it, and the removed admin keeps the old one: the same weakness one level up. Dropped. |
| 3 | Sign with the existing X25519 key (XEdDSA) | No new key, but non-standard crypto, against the project's "standard building blocks with cross-platform test vectors" rule, and it ties two key purposes together. Dropped. |

Option 1 was picked by Jaap on 2026-12-11. The trust root is a **required, typed safety-number check**
(option B, picked by Jaap the same day) rather than trust on first use with an optional check.

## 5. Design

### 5.1 Signing keys (core, server)

- Every user gets an **Ed25519 keypair** via `@noble/curves` (already a dependency, pure TypeScript,
  same code on all three apps).
- The private key is encrypted with the account key, AAD `"sign-private-key"` (a new label, so it can
  never be confused with the X25519 private key). A master password change or a recovery doesn't touch
  it, because the account key doesn't change.
- **New accounts:** `createAccount()` makes it, and register sends it with the other keys.
- **Existing accounts:** on the next unlock the client makes one and uploads it with a new
  `PUT /api/account/sign-key`, accepted only while the user has none (same pattern as `PUT /keys`).
- **Each user vouches for their own encryption key.** With the signing key, the user's own device signs
  their X25519 public key: `keySig = Ed25519(signKey, utf8("vault/encryption-key/v1\n") ‖ userId ‖ publicKey)`.
  It is uploaded with the signing key (new accounts: at register; existing accounts: in the same
  `PUT /sign-key`, made from the X25519 key **this device opens with the account key**, never one the
  server serves). Every device that seals to a user, or puts a user's `publicKey` in a list, first
  checks `keySig` against that user's checked or listed signing key. *(Added after review: the safety
  number covers the signing keys only, so without this a server could pair a genuine signing key with
  an X25519 key of its own, and every rotation would seal to it.)* This also makes the existing
  teams' switch-over safer **for the X25519 keys**: an X25519 key the server swapped in earlier, under the
  optional check, has no valid `keySig` and stops the first signed list (§5.6) — unless the server also made a
  signing key of its own to vouch for it (fifth review: see below and "fifth round"). *(changed after final
  review:)* It says nothing about the **signing** key: `keySig` only shows that a signing key vouches for
  the X25519 key, so a server can make an Ed25519 key of its own and sign a `keySig` with it over a
  member's real X25519 key. A signing key nobody checked therefore never goes into a list as an admin's
  (§5.6.2).
- **Server:** two new columns on `user_keys`: `sign_public_key` (plain) and `sign_private_key_enc`.
  A third, `key_sig`. All are returned to the owner at login, like the encryption keys. The admin
  members view (`TeamMemberDto`) and `GET …/members/:id/public-key` also return `signPublicKey` and
  `keySig`.
- **Signing format:** Ed25519 over a domain-separated message:
  `utf8("vault/team-roster/v1\n") ‖ canonical JSON of the signed body` (§5.2). *(my call: canonical JSON
  with sorted keys and members sorted by `userId`, so every platform produces the same bytes; frozen test
  vectors pin it.)*
- New frozen test vectors in `packages/core/test-vectors/` for key creation, signing and verifying.

### 5.2 The signed member list (core)

The roster becomes a signed list. Plain body:

```
SignedRosterBody = {
  v: 2,                          // format version; the old roster is v1 (no field)
  teamId: string,
  seq: number,                   // 1, 2, 3, …: every change to members or roles bumps it
  keyVersion: number,            // the team key this list belongs to
  keyCommit: string,             // teamKeyAnchor(teamKey, {teamId, keyVersion}) — reuses the anchor HMAC
  prevHash: string | null,       // SHA-256 of the previous list's signed bytes; null only for seq 1
  members: { userId, publicKey, signPublicKey, keySig, role: "admin" | "member" }[],
  signer: string,                // userId of the admin who signed
}
SignedRoster = { body: SignedRosterBody, sig: string }   // sig = Ed25519(signer's key, message §5.1)
```

- It is still encrypted with the team key at `keyVersion` (AAD unchanged), so the server can't read who
  is in the team or their roles. A device decrypts it with the key it is offered, then checks:
  1. the signature verifies with `signer`'s `signPublicKey`;
  2. `signer` is an **admin in the list this device already trusts** (for `seq 1`: the admin whose
     safety number the user checked, §5.4);
  3. `seq` is exactly one more than the trusted list's, and `prevHash` matches it;
  4. `keyCommit` matches the key it decrypted with (so the list vouches for this exact key);
  5. `keyVersion` is the trusted list's, or one more (a rotation);
  6. every member's `keySig` verifies with their `signPublicKey`.
- **Every list is kept.** New table `team_rosters (team_id, seq, key_version, roster_enc)`, never
  deleted, like the key links. New `GET /api/teams/:id/rosters?since=<seq>` (confirmed members) returns
  them oldest first, so a device that was away walks forward one list at a time, each signed by an
  admin of the one before. `teams.roster_enc` stays as "the newest one" for the existing code paths.
- **The server checks shape, not trust:** it refuses a list whose `seq` isn't the current one + 1
  (`409`, the existing compare-and-swap becomes this), but it can't check signatures (it can't decrypt).
  Trust is decided only on devices.

### 5.3 What signs what (vault-client, server)

Every change to members or roles is a new signed list, made on an admin's device:

| Action | Signed list | Team key |
|---|---|---|
| Create team | `seq 1`, creator as admin | `v1` |
| Confirm member (after the check, §5.4) | `seq+1`, member added as `member` | unchanged; sealed to them |
| Make admin / make member | `seq+1`, role changed | unchanged |
| Remove member or admin | `seq+1`, them left out, **in the same `rotate` request** | `v+1` |
| A member leaves, or deletes their account | the next admin rotation signs a list without them | `v+1` |

- `PUT …/members/:id/role` and `POST …/confirm` carry the new signed list (`rosterEnc`, `seq`); the
  server applies the role or confirmation **only together with** a list one `seq` higher, in one
  transaction. A role change without a list is refused once the team has a signed list.
- `rotate` sends the new list (`seq+1`, new `keyVersion`) in the request it already sends;
  `rotateOnce` builds it from the trusted list, never from the server's members view. A confirmed
  member the server lists but who isn't in the trusted list still stops the rotation, as today.
- **Removal and rotation become one step:** the admin's device removes, signs the list without them
  and rotates in one request. This also closes the review's M2 (rotation depending on the server's
  `rotationPending` flag) and L5 (a removal lost on a crash) for removals made by an admin. A
  member leaving still relies on an admin rotating (§8).

### 5.4 The safety-number check (core, all three apps)

- **Safety number for a pair:** one half per person, the lower user id (lowercased) first: each half is
  `PBKDF2-SHA256(signPub, salt "vault/safety/v3/half\n" + lowercased userId, 100 000 rounds)`, 30 bytes, shown as 6
  groups of 5 digits (5 bytes per group, so every group is uniform); 12 groups (60 digits) in all. Both people see the
  same number. The QR payload is `vault-safety:4:` and the 30 digits of the showing device's own half; the scanning
  device compares it with the other person's half only. *(v3, until the 2026-12-22 security audit, held all 60 digits:
  a device's own QR, or its user's other device's, passed its own check, and any QR reader showed the half to type.)* *(v1 was one hash of both keys; v2, from the
  sixth security review, had unsalted halves in key byte order. Changed again in the seventh review, 2026-12-15: see
  the seventh-round section.)*
- **The admin's half also names their newest list** *(2026-12-24, fourth audit, L6)*: while confirming a member, its salt is
  `"vault/safety/v4/half-at-list\n" + lowercased admin id + "\n" + lowercased team id + "\n" + seq`, `seq` being the newest list
  the admin's device trusts (the member isn't in it). The server passes `seq` on (`public-key?listSeq=`, then
  `confirming-admin?list=1`); a wrong or missing one gives digits that don't match. After the check the member's device only
  starts from a list above `seq` that adds them.
  A server that names no list to the member's app is refused (`ADMIN_CANT_CHECK`), since 2026-12-24.
- **Checks with a confirmed member ("Check with", `checkMember` and `checkAgain`) are tied to the newest list too,** since
  2026-12-24: the admin's half uses `"vault/safety/v6/half-at-member-list\n"`, the same three values and `"\n" + rosterHash` of that
  list. *(v5 had no hash: a removed admin working with the server could sign lists of their own until the number was the same.
  Sixth review, 2026-12-24.)* The member's device
  walks from the first list that holds the user to the newest one it is served and roots the team there. Shown older lists, it
  makes other digits. *Found then:* a server working with a removed member showed a second device of a member the team from
  before the removal, and an honest check opened it on the old key. Both people need an app with this: with an older one on
  either side the digits never match. The check of a new account key (`reconfirm`) is unchanged: a pass stores no trust in a
  team on the member's side.
- **Typed, not clicked.** Each device shows its user **their own code**: the 6 groups of the half made from their own
  key, which they read out. When the check starts, it picks **four groups at random of the other person's code**
  (groups 1–6 of it), and asks its user to type them as the other person reads them out from their own screen; it
  compares with the half it computed for that person. *(Changed in the eighth security review, 2026-12-15: before, both
  screens showed the whole 12-group number and named groups by their place in it, so a server that showed both people
  one made-up person sorting after them both made the two numbers share that person's half, and both read it to each
  other. Now each reads a code made from their own key, which only they hold.)*
  The groups are picked only after both keys are fixed, so a forged key would have to match the whole
  number, not a known part of it. *(Fixed positions, such as "the last 10 digits", would be ~33 bits: a
  forger could generate keys until those digits match.)* The phone app can also scan the other device's
  QR code, which compares the whole number. A device that computed a different number (the server
  swapped a key on either side) never matches; a wrong entry starts a new check with new groups, asking
  more of them after a miss (4, then all 6 of the other person's half; a pass resets it). *(Was 2/4/12, then 4/8/12
  over both halves; changed in the seventh security review, 2026-12-15.)* The own number is
  shown while it is read out, then hidden while the other person's groups are typed, so the user can't copy it in. The level is stored on the
  device, so restarting the app doesn't reset it *(changed after final review)*.
- **One conversation, both sides at once.** *(my call, after review: a second call per member would
  be the friction B already costs, twice.)* The check happens while the member is still `accepted`,
  before the admin confirms:
  1. The admin starts "Confirm" on their device; it shows the safety number for (admin, member).
  2. The member's device, on the Teams page, shows the same safety number for that admin. It gets the
     admin's `signPublicKey` from a new `GET /api/teams/:id/confirming-admin` that an `accepted`
     member may call (it returns only the admin's user id, email and `signPublicKey`; still nothing
     about the team itself).
  3. Each types the two random groups the other reads out. The admin's device then confirms (signs the
     new list, seals the key). The member's device keeps the checked admin, as
     `{ teamId, adminUserId, adminSignKeyHash }`, in the synced space list straight away (§5.5), before
     any list or key reaches it.
- **Admin side:** confirming without a passed check is not possible. This replaces today's optional
  fingerprint comparison.
- **Member side, after confirm:** the team stays closed (no key, no items, no move target) until the
  device finds the **starting list** and it passes all of these *(added after review, so the server
  can't choose a convenient old list as the root)*:
  - it is signed by the **checked admin**, with the signing key whose hash was stored;
  - it is the list that **adds this member** (they are absent from the list before it, at `seq-1`);
  - it lists this member with **their own real keys**: the `publicKey` and `signPublicKey` this
    device holds;
  - and it passes the checks of §5.2 against the list before it, as far as they apply.
  From there the device walks forward through every later list to the newest (§5.2). Whether the
  checked admin is still an admin later doesn't matter: each step is checked against the list before.
- **Only the admin who confirms does the check.** *(changed after review: "any admin" would let the
  server pick which list counts as the root.)* If the member was confirmed without a check
  (only during the switch-over, §5.6), they see "Waiting for your check with <admin>" and do the same
  check with the admin who signed the first signed list; that list is their starting list.
  *(changed after final review)* The admin is named by email: a confirmed member may call
  `GET /api/teams/:id/admins` (404 for anyone else), which only lists the team's confirmed admins (user id
  and email); which signing key counts is still decided on the device. On the admin's side, "Check with
  <member>" is offered only for the confirmed members whose check is with this admin: the ones whose first
  list holding them this admin signed. A member who starts the check before any admin opened their
  confirmation is told "Your admin hasn't opened your confirmation yet — ask them to start it, then try
  again.", not the server's 404; when the confirming admin has no signing key yet the server answers 409
  `no_keys` and the member is told their admin's app can't run the check yet.
- **The account's own lists** *(changed after final review)*: with no check stored, or a stored check with
  the account itself (`trust.a` is this user) that doesn't root on this device, a device roots on the
  earliest list holding this user that verifies under this device's own signing key (only this account can
  make one). Without a stored check it then writes `trust` `{ a: me, k, s, h, at }` and walks forward; `at` is
  1970-01-01 *(changed 2026-12-13)*, because nobody was checked, so a real check from another device always wins. With a
  stored check that has an `s`, the self-root counts only when the walk from it ends trusted at or past `s`,
  through the list of that `seq` with hash `h`; otherwise the device trusts no list (signed changes are
  refused, the lists shown as unavailable), and such a walk never records a conflict. So a
  reply lost after creating a team or signing `seq 1` doesn't lock the admin out of their own team. When
  nothing roots and the one to check with would be the user themselves (say a third device after the server
  forged the sealed key), the team is closed as **"This team's key or member list can't be verified on this
  device."**, with nothing to do there; never "Waiting for your check" with oneself.
- **If the chain breaks** (the device can't connect its stored starting point or trust to the newest
  list, or finds a conflict, §5.5), the team goes back to "Waiting for your check". After the check
  the newest list is the new starting list if an admin in it signed it and it holds this member's own real
  keys (the "adds this member" rule doesn't apply to a re-check); the new check replaces the stored trust.
  **Who to check with** *(changed 2026-12-25)*: the admin whose hand-over closed the team, or the one checked
  before; else the signer of the first list with this member; else the signer of the newest list: the first
  of them that is still an admin in it (`TeamSpace.checkPartner`). The name shown, the check itself and the
  admin's "Check with" (`membersAwaitingMyCheck`) follow this one rule. They each had their own, so a member
  could be sent to an admin whose app didn't offer the check, or showed other digits. That list is never older than the one the account verified
  (`trust.s`, §5.5), and never one this user signed: the server could otherwise withhold the newer lists and
  have an honest check root the account on a list from before a removal, lowering its mark on every device
  (security review 2026-12-21). The check then waits until the newer lists are served.
- **A list whose signer isn't in it is not taken** *(added 2026-12-25)*. It leaves no key to check with that
  admin on, so waiting for the check closed the team for good. The team stays open on the last list trusted.
- **Removing an admin at their hand-over** *(added 2026-12-25)*. Any admin can close the team for the others by
  listing another signing key for themselves. Another admin can then remove them instead of checking with them
  (`TeamAwaitingCheck.canRemove`): the team goes on from the last list trusted here, on which the key change
  without them builds. *Limit:* not when they changed the team key too, or when another admin's list follows
  theirs, as a list may be only one key version past the one before. Their access is then stopped (suspended),
  but the team stays closed.
- **Once per account, not per app.** The result goes into the synced space list (§5.5), so the
  user's other apps and devices open the team without asking again.

### 5.5 Space list entry (core)

- New optional field on team entries: `trust: { a: <checked admin's userId>, k: <hash of their signPublicKey>,
  s: <seq>, h: <SHA-256 of that signed list, b64url>, at }`. `a`/`k` are written right after the check
  (§5.4); `s`/`h` record the newest signed list this account has verified, and move forward as devices
  verify newer ones.
- **Merge** *(rules after review; they keep the anchors' lesson that "newer wins" alone lets a bad list
  replace a good one)*:
  - A device takes another device's higher `s` **only after it has verified the chain** from its own
    `s` up to that one (it fetches the lists and runs §5.2 on each step). Until then it keeps its own
    and the team stays on its own `s`.
  - If that chain doesn't connect (a list that opens but fails §5.2 below `s`), or the same `s` has a
    different `h`, it is a **conflict**: direct evidence the server showed this account two histories. A
    list that doesn't open (garbage needs no team key) is no such evidence, nor is one that opens only under
    a key the server offered (it can seal any key to the user): only a key held here, or one a list already
    trusted commits to, counts. The device stays on the list it trusts and tries again, and signs nothing
    from a list older than `s` *(changed after final review)*. A conflict against the account's own check
    (`a` is the user) is shown as "can't be verified on this device", never a check with oneself, and a list
    the account signed itself that reaches `s` clears it. The device records `team_trust_conflict`,
    closes the team and shows "This team's member list doesn't match on your devices — check again
    with an admin". **Resolution is a new check** (§5.4, "If the chain breaks"): it writes a new
    `trust` with a later `at`, which wins over both sides; no other reset path.
  - A newer check (`a`/`k` with a later `at`) always replaces an older one.
- Padding unchanged; personal-vault entries get a same-sized dummy field so presence doesn't reveal the
  kind (same rule as anchors).
- The anchors stay: they still pin the team **key**; `trust` pins the **member list**.

### 5.6 Switching existing teams over (Jaap: everyone checks once)

1. **Keys first.** Every client uploads its signing key on unlock (§5.1).
2. **First signed list.** On an admin's device, an existing team without a signed list gets a banner:
   "Sign this team's member list". The admin sees the current members and roles (from the old roster
   and the server's members view) and signs `seq 1` at the current `keyVersion`. Each member's keys come with
   their own `keySig`, checked on the admin's device; a member whose X25519 key in the old roster has no
   valid `keySig` (it was swapped earlier, or they haven't updated and unlocked yet) is shown and blocks
   signing until resolved. *(after review: this stops a key swapped under the old optional check from being
   carried into the signed chain, unless the server swapped the member's signing key too and signed a `keySig` for
   its X25519 key with it. That pair passes here and the member gets every new team key under it until an admin
   checks them; the member's own device warns about it — see "fifth round".)* *(my call: an
   admin, not the client automatically, because the members come from the server and the admin is the
   one vouching for them.)*
   **Only the signing admin is an admin in `seq 1`** *(changed after final review; supersedes ruling R28)*:
   every other member, admins on the server included, goes in as a `member`, and the banner marks those
   "admin on the server — check with them, then make them admin". Their signing key comes from the server's
   members view and nobody has checked it yet: a key the server made itself passes `keySig` (above, §5.1),
   and as an admin it could sign the next list, with a team key of the server's choosing, that every
   checked member would take. Making someone an admin of a signed team (`seq+1` with the role changed)
   needs a passed admin-side check between that admin and that member, against the signing key in the
   list the admin's device trusts, on that device in that app run; without one it is refused before
   anything is sent. *(R28 accepted a member whose X25519 and signing keys were both swapped, relying on
   the human check to mismatch; that holds for members, but an unchecked admin key would never be checked
   by anyone, so it must not be an admin's.)*
   The admin signs the draft they reviewed: if the members, roles or keys worked out again just before
   signing differ from it, nothing is sent and the admin reviews it again *(changed after final review)*.
3. **Everyone checks once.** Every member, including other admins, sees "Waiting for your check with
   <admin>" for that team, once per account, with the admin who signed `seq 1`. That list is their
   starting list (§5.4); the admin's device shows the safety number from the member's keys **in the
   signed `seq 1`**, not the server's members view. Once checked, the admin makes the other admins admin
   again (above).
4. **Access during the switch-over:** a member who hasn't checked yet **keeps using the team key they
   already hold** (reading and writing) under today's rules, but **takes no new key and no new list**
   until they've checked. A rotation in the meantime closes the team for them until they check.
   *(my call: no one loses data they already have, and the attack needs a new key, which is exactly
   what waits for the check.)* A device that has seen the team with a signed list remembers it (stored on
   the device): a server that later stops naming a list can't put the member back on today's rules, where
   a key linked from the one they hold would be taken *(changed after final review)*. It is remembered only
   on evidence a server without the team key can't fake: a check, a verified list, or a served list that
   opens under a team key the device holds (a bare `rosterSeq` is not enough).
5. **Server enforcement for compatibility (not security):** once a team has a signed list, the server
   refuses confirm, role change and rotate requests without one (`426 upgrade_required`), so an old app
   can't break the chain. Creating a team without a list is never refused *(changed after final review)*:
   that team has no signed list yet, like any team before an admin signs one.

### 5.7 Rollout *(my call, mirrors the anchors rollout)*

1. **Release A:** core and all three apps read, keep and merge the `trust` field and the new
   `team_rosters` data, and upload signing keys, but don't require signatures or checks.
2. **Release B:** once the extension and Android builds with release A are out: signing, the checks,
   and the switch-over banners go live; the server starts refusing unsigned changes for teams that have
   a signed list.

**Status (2026-12-11): release A is implemented on this branch; release B is behind the flag.**
`VaultAccount` takes `signedRosters` (default `false`); web, extension and phone pass nothing, so all three
upload signing keys and read, keep and merge `trust` and the signed lists, but sign, check and gate nothing
and write no `trust`. With `signedRosters: true` (release B) everything is on, including the trust dummy on
personal entries (§5.5: `"dummy"`, 180 characters, the length of a `trust` with a one-digit `s`; dropped when
read). The web app turns it on only in a build with `VITE_SIGNED_ROSTERS=true`, which only the e2e stack makes;
the server's refusal is `REQUIRE_SIGNED_ROSTERS=true` (off by default; on in e2e). Release B flips the client
default to `true` in a later commit and sets `REQUIRE_SIGNED_ROSTERS=true` in production (docs/deploy.md).

**Status (2026-12-13): release B is on.** `signedRosters` defaults to `true` in `VaultAccount`; the web app turns
it off only in a build with `VITE_SIGNED_ROSTERS=false`, and the extension and phone take the default. Production
sets `REQUIRE_SIGNED_ROSTERS=true` once 0.1.23 is deployed (docs/deploy.md).

## 6. Testing

- **Core:** frozen vectors for signing keys, the canonical message, signatures, safety numbers, and the
  `trust` entry merge; tests that every check in §5.2 refuses on its own (bad signature, non-admin
  signer, skipped or repeated `seq`, wrong `prevHash`, wrong `keyCommit`, `keyVersion` jump > 1).
- **vault-client (fake server, hostile-server describe blocks as today):** the H1 attack end to end
  (removed member + server forge `v+1`: members refuse it); a server promoting someone to admin without
  a list; a server-swapped signing key on either side of the check (numbers differ, typed digits never
  match); a device away for several changes walking the lists forward; a new device of a checked
  account opening the team with no prompt; the switch-over with a member who hasn't checked during a
  rotation.
- **Server:** `seq` compare-and-swap, `team_rosters` kept and served, role and confirm refused without a
  list, `426` for unsigned changes after switch-over, sign-key upload only once.
- **Web, extension, phone:** the check screens (random groups typed, wrong digits start a new check, QR on phone), the "Waiting
  for your check" state, the admin's "Sign this team's member list" banner.
- **e2e:** create team, invite, confirm with the check on both sides, member checks, rotation after a
  removal, member still opens the team.

## 7. Left to the builder

- Exact column and endpoint names, and the canonical-JSON helper.
- The QR payload format on the phone app.
- Copy for the check screens, within the rule "say plainly why the check matters, in one line".
- Whether `GET …/rosters` is paged (teams are capped at `MAX_TEAM_MEMBERS`, lists are small).

## 8. Known limits

- **Forked views:** a hostile server can withhold newer lists from some members, for example hide a
  removal, so they keep writing under a key the removed member holds. Signatures stop forged keys and
  lists, not hidden ones. A public log would be a separate project.
- **A member leaving** still relies on an admin's device rotating afterwards; until then the person who
  left holds the current key (same as today, teams spec §6.5.3).
- **A removed admin with a hostile server.** A device that was never shown the list that removed an admin still
  trusts that admin's signature, so the two together can sign more lists for that device alone. It ends when
  the device sees the real list: the list that removed the admin takes the place of one they signed, which is a conflict and
  asks for a new check. A device recognises this up to 100 lists back. One that took such a list before this was added
  (December 2026) and restarted since has to sign out and in, and check again. The same holds for a check: the right digits prove
  who a person is, not that they are still an admin. The apps warn when the admin to check with wasn't an admin
  in the last list verified on the device, isn't the one the account checked with before, or is that one while nothing
  on the device connects the check to the list the account verified last (`trust.s`/`h`): also when the server only
  names the admin, as after a (real or made-up) removal and new invite.
- **Members who never checked.** A device that never saw a signed list of a team and has no check for it can't tell
  a team that was never switched over from one whose lists the server hides: it stays on the old rules until it sees
  one. Once seen, the device remembers it, also after the team is dropped and comes back. Checking once
  (§5.6) closes this for the whole account.
- **Old data:** whatever a removed member already saw stays seen; the "passwords to change" list is
  unchanged.

## 9. Calls made by Claude (to check)

- Canonical JSON with sorted keys as the signed format (§5.1).
- `keyCommit` reuses the anchor HMAC rather than a new hash (§5.2).
- Pairwise 60-digit safety number, one stretched half per key; random groups of 5 from both halves typed per side, or a QR scan (§5.4).
- Each user signs their own X25519 key (`keySig`), so the check covers both keys (§5.1).
- One conversation: the check happens before confirm, with a new endpoint an accepted member may call
  for the confirming admin's signing key (§5.4).
- The starting list must be signed by the checked admin, add this member, and hold their own keys;
  only the confirming admin does the check (§5.4).
- Trust merge: another device's higher `s` only after verifying the chain; a fork (a list that opens under
  a key held here, or one a trusted list commits to, and fails the step below `s`, or another hash at `s`)
  is a conflict whose only fix is a new check, or for the account's own check a list it signed reaching `s`;
  a list that doesn't open, or opens only under a key the server offered, is not (§5.5).
- An admin, not the client automatically, signs an existing team's first list (§5.6.2).
- Unchecked members of existing teams keep the key they hold but take no new key (§5.6.4).
- Two-release rollout and `426` refusals for old apps (§5.6.5, §5.7).

## Security review changes (2026-12-13)

- **No trust on first use under release B for a device's first key.** A device with signed lists on, and no
  anchor (or only a reset) for a team, no longer takes the first sealed key it sees: it waits for a signed list or
  the safety-number check. Release A (flag off) keeps trust on first use.
- **Release A confirm types the fingerprint.** The admin's confirm screen no longer shows the member's 8-group
  key fingerprint to click through; the admin types 4 groups picked at random, read out by the member.
- **A rotation can't silently drop a trusted member.** In signed mode, a rotation refuses
  (`trusted_member_missing`) when members of the trusted list are missing from the server's confirmed list
  beyond the pending removals. *(Since the 2026-12-22 security audit a pending removal isn't enough either: it is
  the server's word too, so a server could hide a member and make up their departure. The rotation stops
  (`departure_unconfirmed`) and team settings name who left; the admin's "Confirm removal" runs the signed removal
  (`confirmDepartures`), which this device decides on.)*
- **A rotation never re-encrypts what the current key doesn't open.** It re-encrypts item keys and folder
  names only from the current team key to the new one. A row only an older key opens (one the server put back) or
  that no key opens goes along unchanged and stays unreadable; it doesn't stop the rotation. Rows sent again
  after a server lost data keep the key version they were pulled under, also after a restart of the app.
- **Purged items.** After a refused rotation the client pulls the whole team space again, so items the server has
  purged from the trash are forgotten here and don't block the next try.
- **No item rollback across a key change.** Once a pull ran under the current team key, rows from the server open
  only under that key; a kept older key opens only rows that were already local.

## Security review changes, third round (2026-12-14)

- **Access stops before the rotation.** A rotation is refused when the team changed while it was made, so someone being
  removed could stay in by writing all the time. The admin's device now first stops their access
  (`POST /api/teams/:id/members/:userId/suspend`), then rotates without them. While someone is suspended the server accepts
  only a rotation that removes them. They stay in the signed list until then, and they don't count as an admin.
- **The server can't start a removal.** A device never removes someone because the server says they are suspended: it
  stops (`removal_unfinished`), and an admin presses "Finish removing" or "Give access back" (`DELETE …/suspend`).
- **Nothing is sealed under a wiped key.** Locking zeroes the keys in memory. Work that was still running now uses its own
  copy and sends nothing after a lock, and the crypto refuses an all-zero key.
- **No way back to an older team key.** A rename takes only the name from the answer, and a team listed at a lower key
  version than the device holds is closed.
- **Rows count as pulled under the key the request was made with,** not the one held when the answer arrives.

## Security review changes, fourth round (2026-12-14)

- **Who appended a list.** `team_rosters.appended_by` records the member who appended each list. A rotation may
  replace lists at or after its own `seq` only when every one of them was appended by someone the rotation removes;
  otherwise it is `409`. A removed admin can't push a list that blocks the key change, and nobody else's list is
  dropped.
- **Several removals at once.** `remove(teamId, userId, { alongWith })` finishes every removal named in one key
  change. If the member is already gone (`404` on suspend), the client checks the member list and still changes the
  key when a removal is owed.
- **Late pulls count for nothing.** A team pull that is answered after the team's key changed is dropped, and a full
  pull follows.
- **Restores from before a key change need the user.** When the server lost rows, ones pulled under an older team key
  aren't sent again on their own: they are listed as refused writes, as someone who was removed may have made them.
- **A name or notes that don't open** don't stop a rotation: the name stays empty and the notes start over.
- **Giving access back** clears the team's last error, unless it is about the team's key.
- **A new team** is only made while the vault is unlocked.
- **Known limit: email labels.** The email shown for a member comes from the server. The safety number and the
  fingerprint check tie a key to a user id, not to an email. A server that swaps two members' email labels is only
  caught when the admin checks the fingerprint with the person, over a call or in person.

## Security review changes, fifth round (2026-12-14)

- **Lists by someone who left.** A rotation may also replace lists at or after its `seq` that were appended by
  someone who is no longer a member at all (who left, or deleted their account): nobody could remove them any more,
  and the chain would be stuck behind them. A list by a current member who stays is still never replaced.
- **Known limit: a key swapped before the switch-over.** Under the old optional check a server could swap a member's
  X25519 key. The first signed list blocks a key without a valid `keySig`, but a server that also made a signing key of
  its own and signed a `keySig` with it passes that check. Such a member then gets every new team key under the
  server's key until an admin checks them (the safety number covers the signing key). The member's own device sees
  itself listed with keys that aren't its own, never trusts that list, and tells the user to ask an admin to remove
  and invite them again.
- **Small-order signing keys** never verify (`zip215: false`, RFC 8032 rules).

## Security review changes, sixth round (2026-12-14)

- **Safety numbers per key, stretched.** The number was one hash of both keys, so a server swapping both could search
  for a collision between two numbers it controls (about 2^50 work for a 3% chance at 4 groups). Now each half comes
  from one key alone (§5.4) and every group asked is split over both halves: the server must match each real half on
  its own, and each key it tries costs 100 000 PBKDF2 rounds. Matching 3 of a half's 6 groups for both keys (a 4%
  chance at 4 groups) is now about 2^67 work. Devices on an older app compute the old number, so a check between an
  old and a new app never passes: both update first.
- **A list at the same key version keeps its key commit.** `verifyRosterStep` refuses a step with the same key version
  and a different `keyCommit` (`key_commit`), even one that matches the key the caller passes.

## Security review changes, seventh round (2026-12-15)

- **The check asks only the other person's half, salted with their user id** (§5.4, `vault/safety/v3`). In the sixth
  round's layout a device's own half was always right, so only 2 of the 4 groups it asked counted against the one key
  a server could swap there, and a half depended on the key alone: one table of keys worked against every user (about
  2^48 work once for a 1-in-15 pass). Now all 4 groups asked come from the other person's half, and that half is
  salted with their user id: matching 4 of its 6 groups is about 2^83 work for that one user (a 1-in-15 chance). A
  miss asks all 6. The QR compares the whole number as before. Apps from before this compute another number: both
  update before checking.
- **Someone removed while only invited, back in a trusted list.** A list carries no time, so a device can't tell a
  list the server held back (one confirming them before the removal) from a later invite by another admin. The admin
  device that removed them shows a warning on the team (`removed_member_back`) when a list it trusts has them again,
  until it locks; it removes nobody on its own. Confirming them again on that device ends the warning for them.

## Security review changes, eighth round (2026-12-15)

- **Each person reads their own code** (§5.4). In the seventh round's layout both screens showed the whole number and
  asked for groups by their place in it. The server could name one made-up person (an id sorting after both, a key of
  its own) to both sides: both numbers then shared that half, the asked groups were all in it, and both people read
  the same digits to each other, so the check passed and the admin sealed the team key to the server. Now each screen
  shows its own 6-group code, made from that device's own key, and asks groups 1–6 of the other person's code: what the
  other person reads out comes from their real key, which the server can't make match. The QR still compares the whole
  number.
- **The server can't name you as your own admin.** A member's check refuses a confirming admin with the member's own
  id or signing key (`roster_invalid`).
- **The admin's miss level is per team**, not per member: the server picks which user id a new member has, so a new id
  each time no longer starts the check at its lowest level again.
- **"Don't confirm" shows again** at the top level (6 groups); it compared with 12.
- **The "removed member is back" warning is kept on the device** (`removedBack` in the team cache, `TeamView.removedBack`),
  not only in the team's last error, so a later error, a sync or a lock can't hide it. It ends when this admin confirms
  or removes them, or says another admin invited them again (`dismissRemovedBack`). Opening their confirmation and
  cancelling it no longer forgets the removal.
- **The salt's claim depends on honest ids.** The user id in a half's salt is the one the server gives the device
  being attacked, so one table for a fixed made-up id works against everyone's real half. That is about 2^62 table
  entries for a 1-in-15 pass, which isn't practical; the seventh round's "2^83 work per user" holds only for real ids.

## Security review changes, ninth round (2026-12-15)

- **"An admin invited them again" ends only that warning.** It also forgot every other removal this admin made of
  someone only invited, so a list held back from before those removals could later bring them back unseen. Now only the
  people warned about are forgotten.
- **The admin's raised level holds until that member passes.** The eighth round kept the admin's miss level per team,
  but any passed check in the team lowered it again. Now a miss raises both the team's level and the member's; a pass
  lowers them only when it clears that member's own misses. Confirming someone else, or the same person under a new id,
  keeps the higher level.

## Security review changes, 2026-12-22

- **A member shown under another id.** Removing an id that isn't in the signed list was a plain removal. A server could
  show a member under a made-up id, so removing them changed nothing while they kept the key. `remove` now refuses
  (TRUSTED_MEMBER_MISSING) while someone in the signed list isn't shown and has no recorded departure.
- **Hidden members are shown.** A server can also answer the removal honestly and hide the member on the next screen.
  Team settings on the web therefore warns whenever someone in the signed list isn't shown (`hiddenMembers`), and
  offers to remove them with a key change. Swapped email labels stay a known limit (fourth round).
- **A failed check is said.** Team settings also shows the error when it can't find out who left (`departuresToConfirm`):
  a server could record a made-up departure, which keeps that member out of `hiddenMembers`, and fail this request.
  The same goes for the lists of members to check or check again.

## Security review changes, 2026-12-22, second round

- **One members answer for the screen and its checks.** The rows, `hiddenMembers`, `departuresToConfirm` and
  `membersToReconfirm` each asked the server for its own members view. A server could leave a removed member out of the
  rows and show them in the answer the warning was made from. Team settings now asks once and passes that view to each
  check. `remove` checks an id outside the signed list against the view the admin saw as well as a new one.
- **Your own entry is checked in every trusted list** (`checkOwnEntry`). A walk takes any change an admin signed, so an
  admin could replace a member's keys with their own and keep getting new team keys under that member's name, also after
  being removed. The member only saw "Waiting for an admin to check your new key". Now their device says the list has a
  key for them that isn't theirs (LISTED_WITH_OTHER_KEYS), doesn't call it waiting, and takes no new team key. The key it
  holds stays usable. A former key of the user's own stays a normal state.

## Security review changes, 2026-12-25, eighth round

Changes §5.4 and §8.

- **Who a member checks with is one rule,** also for a member who never checked (`checkPartner`): the admin the team waits for or was
  checked with before, else the signer of the first list with this member, else the signer of the newest list; the first of them who
  is still an admin in the newest list.
- **A removal first stops the person's access, then fetches the lists again,** so the key change builds on their last list. The server
  still lets a removal replace lists by the person removed.
- **A device that had taken such a replaced list closes the team as a conflict** and asks for a new check (`forkedFrom`). Only for a list
  that opens, is a valid signed step from a list it knows by hash, changes the team key and leaves out the signer of the list it
  replaces. It never takes the other list by itself, and junk closes nothing. For that check the newest list may have a lower
  number than the one verified before, but not lower than where the two histories part.
- **Lists after an admin's hand-over that don't open don't prevent their removal.** The server refuses to replace a list by someone who
  stays. The admin to remove is shown apart from the one to check with.
- **An account's own unreadable lists** (made with a stolen session) are replaced by its next signed key change (`ownListBroken`), never
  below the list the account verified last.

## Security review changes, 2026-12-25, ninth round

Changes §8.

- **A team closed as a conflict stays closed** when the server leaves it out of one list and lists it again: the mark and the hashes it
  was told by are kept with the dropped team, also over a restart. Only a new check opens it.
