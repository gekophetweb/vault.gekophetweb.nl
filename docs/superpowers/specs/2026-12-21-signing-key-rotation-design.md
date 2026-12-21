# Vault — A New Signing Key on Every Account-Key Change — Design

Date: 2026-12-21. Status: draft, for review.

Builds on: `2026-12-15-account-key-new-keypair-design.md`, `2026-12-11-signed-team-rosters-design.md`,
`2026-12-10-team-key-anchors-design.md`, `2026-12-20-fresh-device-rollback-design.md`.

## 1. Problem (security review 2026-12-21, finding 1)

An account-key change makes a new X25519 keypair, but keeps the Ed25519 signing key: its private key is only
re-wrapped under the new account key (`rekeySignPrivateKey`). Whoever had the old account key could already open
that signing key, and still can. Teammates take a member's new X25519 key purely because the member's signing key on
the trusted list vouches for it (`keySig`: `rotation.ts` `vouched`, `team-space.ts`, `first-list.ts`).

So the old key holder, together with a malicious server or insider, can:

1. sign an X25519 key of their own as the victim (`signEncryptionKey`), and have the server serve it as the victim's
   member key. Admin devices then seal every **new** team key to it: the goal of the 2026-12-15 design ("no team
   key made afterwards") does not hold;
2. if the victim is an admin, sign member lists as the victim: add members, remove them, or rotate to a key they know.

A handover statement signed by the old signing key does not help: the old key holder can sign one just as well. Only
a check that the old key holder cannot pass, the safety-number check with a person, can tell the real new key from
a forged one.

## 2. Goals, non-goals

Goals

- After an account-key change, nothing signed with the old signing key makes anyone take a new key for this user,
  nor a member list this user signed after the change.
- No team key made after the change reaches a key the old key holder made, unless a person checked it.
- The user keeps access to their teams throughout (the commit already seals the held team keys to the new keypair).

Non-goals (accepted limits)

- What the old key holder already read stays read; a team's current key stays known to them until an admin of that
  team changes it (as in the 2026-12-15 design).
- Teams without a signed member list (v1) can't be protected this way; as today, an admin's key change there stops
  (MEMBER_KEY_MISMATCH) until an admin signs the team's first member list.
- Teammates must check the safety number with the user again, once per team (once per admin pair for admins). That
  is the price of the fix and is said up front (§4.5).

## 3. Threat model

As in the signed-rosters design: the server is hostile, and the old account key (so the old signing key and old
X25519 private key) is in the attacker's hands. The user's devices that took part in the change, and the people
doing a safety-number check, are honest.

## 4. Design

### 4.1 The change itself (client, `rotateAccountKey`)

- Make a new Ed25519 signing key and a new X25519 keypair. `keySig = signEncryptionKey(newSign, userId, newPublic)`.
- Wrap the new signing private key under the new account key (AAD `"sign-private-key"`, as now).
- The commit carries `signPublicKey`, `signPrivateKeyEnc` and `keySig` (all new), with the re-sealed team keys.
- The old signing key signs nothing new. It is wiped after the commit.
- A device without a signing key refuses the change (already so since this review's fix to finding 3).

### 4.2 Server

- `commitKeyRotation` takes the new signing key and replaces the stored one in the same transaction, after checking
  that `keySig` verifies the new X25519 key under the new signing key. It is the only path that replaces a signing
  key; `PUT /account/sign-key` still only sets one that is missing.
- Audit `sign_key_replaced`; the "account key changed" mail says teammates will ask to check the safety number again.
- The members views (`/members`, `/public-key`, `/confirming-admin`) serve the new signing key. For each team where
  the user is confirmed, the server sets `rotationPending = true` (already so) and marks the membership
  `recheckNeeded` (new column), cleared when a signed list that holds the new signing key is stored.

### 4.3 A member's new signing key in a team (teammates' devices)

The trusted list still holds the user's **old** signing key. Nothing changes that except a list signed by an admin
that holds the new one, and an admin signs such a list only after a safety-number check with the user **on the new
key**: a re-confirm. That path exists: `signKeyFromConfirm` already counts a list that brings in a member's new
signing key as a confirm, and rotation already stops with MEMBER_CHECK_NEEDED (`signKeyChecked`) for a changed key
nobody checked. What is new:

- The admin's Members screen lists the user as **"New account key — check the safety number again"**
  (`recheckNeeded`, or the members view's signing key ≠ the trusted list's). The check is the confirm check
  (`checkMember`), against the key the server now serves; on a pass the admin's device signs the next list with the
  user's new `signPublicKey`, `publicKey` and `keySig`.
- Until then: no list or rotation takes any new X25519 key for the user. The real one is signed by the new signing
  key, which isn't on the list, so it is refused already. A forged one signed by the old (listed) signing key is
  **not** refused today: rotation takes a changed X25519 key when the listed signing key came in through a confirm
  (`signKeyChecked`), and the old one did. **New rule:** an X25519 key that differs from the listed one is taken only
  with a `keySig` by a signing key that a person checked **after** the listed X25519 key was set; in practice that
  means only through a list that re-confirms the member (this section). The 2026-12-15 flow, where the unchanged
  signing key vouches for the new X25519 key, goes away with this design: every account-key change now brings a new
  signing key, so there is never a legitimate new X25519 key under an old signing key. The admin's rotation stops
  with MEMBER_CHECK_NEEDED for that member until the re-confirm.
- The user's own devices show, per team, **"Waiting for an admin to check your new key"**. They keep the team key
  they hold; they take nothing new until a list holds their new signing key.

Why the old key holder can't pass: the safety number is derived from both parties' signing keys. The admin compares
it with the person, whose device shows the number for the **real** new key. A key the old key holder made gives
another number.

### 4.4 When the user is an admin

Lists the user signs after the change are checked against the signing key in the previous list (`verifyRosterStep`):
the old one. So:

- **Another admin in the team:** they re-confirm the user (§4.3). From the list that holds the new key on, the
  user's lists verify again. Until then the user's device signs nothing for that team (it holds no listed key);
  admin actions there wait, with the reason shown.
- **The user is the only admin:** nobody else can sign. The user's device signs one **handover list** with the old
  signing key, held in memory only during the change (before the commit, never stored), that replaces the user's
  own entry with the new keys, and nothing else (same members, roles, key version). The old key is wiped after.
  - The old key holder can sign a handover list too. The server can then serve either. That is why members never
    take a handover on the list's word: a list whose signer's signing key changed between `prev` and `next`, for
    that signer's own entry, is valid as a step (`verifyRosterStep` unchanged) but makes every member device go to
    **"Waiting for your check"** with that admin (`trust.k` no longer matches the admin's key). The member then
    checks the safety number with the admin on the key in the newest list. The forged handover fails that check.
  - Members whose check is done resume; until then they keep the key they hold and take nothing new.
  - `verifyStartingList` with `checkedAdmin` = the new key roots the re-check on the handover list or a later one
    (never one older than `trust.s`: finding 2's fix).

### 4.5 What the user sees

- **Before the change (Re-encrypt vault):** "Your teammates will need to check the safety number with you again,
  once per team. Until they do, you keep access, but can't take part in new team keys." With the list of teams.
- **After:** per team, "Waiting for an admin to check your new key" (member) or "Members need to check with you
  again" (only admin, handover signed).
- **Teammates:** the Members screen entry from §4.3; members of a team whose only admin changed keys get the
  existing "Waiting for your check" banner.

## 5. Compatibility and rollout

- Behind a flag (`rotateSignKey`, default off) until web, extension and mobile all ship the re-check screens. With
  the flag off the behaviour is today's, and the gap stays listed in the 2026-12-15 design's limits.
- Older teammate devices: they already refuse an X25519 key that the listed signing key doesn't vouch for, so the
  user's new key is never taken by them; they see the user as "keys changed" until they update. No old device takes
  a forged key that a new one wouldn't.
- Server migration: `team_members.recheck_needed boolean not null default false`.

## 6. Testing

- vault-client, hostile server: after a change, a forged X25519 key signed with the old signing key is never sealed
  to by an admin's rotation; the real new key is taken only after a re-confirm.
- Only-admin handover: a forged handover list makes members wait and fails their check; the real one passes.
- The user's own devices: other devices pick up the new signing key at the next unlock; a server that serves the
  old one back is SIGN_KEY_MISMATCH (the account-key fingerprint check covers the wrap).
- Server: the commit replaces the signing key only with a valid `keySig`; `PUT /account/sign-key` still can't.
- Web, extension and mobile: the screens of §4.5.

## 7. Open questions

1. Should the change be refused while the user is the only admin of a team with members who can't check soon?
   Proposed: no, the handover keeps the team usable for the admin; members wait for their check.
2. Should `recheckNeeded` also block the user's own writes to the team? Proposed: no; their writes use the team key
   they hold, which the commit re-sealed to their new keypair, and the old key holder already knows that key.
