# Vault — A New Signing Key on Every Account-Key Change — Design

Date: 2026-12-21. Status: implemented behind `rotateSignKey`; on by default in the web, extension and Android builds since the 2026-12-22 security audit (switch-off in `docs/deploy.md`).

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
  the user is confirmed, the server sets `rotationPending = true` (already so). Nothing else is stored for the
  re-check (see below).

  **As built:** there is no `recheck_needed` column (a deviation from this draft). "Needs re-confirm" is derived on the
  admin's device: the members view's `signPublicKey` differs from the trusted list's entry. A new route,
  `POST /api/teams/:id/members/:userId/reconfirm`, stores the admin's signed list that holds the new key (audit
  `team_reconfirmed`); like every admin route, a caller who is not an admin of the team gets 404, not 403.

### 4.3 A member's new signing key in a team (teammates' devices)

The trusted list still holds the user's **old** signing key. Nothing changes that except a list signed by an admin
that holds the new one, and an admin signs such a list only after a safety-number check with the user **on the new
key**: a re-confirm. That path exists: `signKeyFromConfirm` already counts a list that brings in a member's new
signing key as a confirm, and with the flag off rotation stops with MEMBER_CHECK_NEEDED (`signKeyChecked`) for a
changed key nobody checked. What is new:

- The admin's Members screen lists the user as **"New account key — check the safety number again"**
  (derived on the device: the members view's signing key ≠ the trusted list's; no `recheckNeeded` column), with
  "Check again" (`reconfirm`): the safety-number check against the key the server now serves; on a pass the admin's
  device signs the next list with the user's new `signPublicKey`, `publicKey` and `keySig` as they were when the
  check started.
- The user's side of that check: the user's device shows its own code for the new key and checks the admin's
  (`showCodeForReconfirm`, the admin picked from `reconfirmAdmins`: the admins of the newest list the device can
  open). Each reads out their own code. A pass stores nothing on the user's device (only the admin's device acts on
  it), so the admin's key may come from a list the device doesn't trust yet; a key the server made up only makes
  that side miss. Web and phone run it from "Waiting for an admin to check your new key"; the extension points to the
  web app, as for every check.
- During the re-check the team is closed on the members' devices, as in every re-check today (a changed key waiting
  for a check closes the team until it passes).
- Until then: no list or rotation takes any new X25519 key for the user. The real one is signed by the new signing
  key, which isn't on the list, so it is refused already. A forged one signed by the old (listed) signing key is
  **not** refused today: rotation takes a changed X25519 key when the listed signing key came in through a confirm
  (`signKeyChecked`), and the old one did. **New rule:** an X25519 key that differs from the listed one is taken only
  with a `keySig` by a signing key that a person checked **after** the listed X25519 key was set; in practice that
  means only through a list that re-confirms the member (this section). The 2026-12-15 flow, where the unchanged
  signing key vouches for the new X25519 key, goes away with this design: every account-key change now brings a new
  signing key, so there is never a legitimate new X25519 key under an old signing key. The admin's rotation stops
  with RECONFIRM_NEEDED for that member until the re-confirm (MEMBER_CHECK_NEEDED is the flag-off code). A user who changed keys before this flag (same
  signing key, new X25519 key) gets `MEMBER_REKEY_NEEDED` with the flag on: the message tells them to re-encrypt
  again so a new signing key comes with it. The key is neither taken nor silently dropped.
- The user's own devices show, per team, **"Waiting for an admin to check your new key"**. They keep the team key
  they hold; they take nothing new until a list holds their new signing key. Only the web app changes account keys;
  the extension and the phone app show this state (the phone also runs the user's side of the check).

Why the old key holder can't pass: the safety number is derived from both parties' signing keys. The admin compares
it with the person, whose device shows the number for the **real** new key. A key the old key holder made gives
another number.

### 4.4 When the user is an admin

Lists the user signs after the change are checked against the signing key in the previous list (`verifyRosterStep`):
the old one. So:

- **Another admin in the team who can still sign:** they re-confirm the user (§4.3). From the list that holds the new
  key on, the user's lists verify again. Until then the user's device signs nothing for that team (it holds no listed
  key); admin actions there wait, with the reason shown (an owed key change stops with RECONFIRM_NEEDED: "Another
  admin of this team has to check your new key with you first").
- **The user is the only admin who can still sign:** nobody else can sign. That is the case when the trusted list
  names the user its only admin, and also when every other listed admin's signing key in the members view differs
  from the listed one (their own key changed and nobody re-confirmed them yet: their lists no longer verify). Without
  the second case two admins who both change keys before re-confirming each other would leave nobody who can sign.
  The admin who changes second hands over, then re-confirms the first; the first one's device waits on that
  hand-over and checks with them on the newest list once it holds its new keys (a second check, accepted for now).
  Until then (the newest list still names a key the first one replaced) its device also lists the team as "Waiting for
  an admin to check your new key", so it can show its code for that re-confirm; that stores nothing, and the team
  stays closed. The user's device signs one **handover list** with the old
  signing key, held in memory only during the change (before the commit, never stored), that replaces the user's
  own entry with the new keys, and nothing else (same members, roles, key version). The old key is wiped after.
  **As built, a hand-over is two lists in the same commit:** the first, signed by the old key, swaps the user's own
  entry; the second, signed by the new key, continues from it. A member that re-checks on the first list alone
  (the server withholds the second) is refused: the old key does not root trust.
  - With `rotateSignKey`, `rotateAccountKey` requires `handovers` and `recordFormerSignKey` (`invalid_input`
    otherwise) and refuses with `HANDOVER_REFUSED`, naming the team, for a team that needs a hand-over but can't be
    given one here: one whose trusted list on this device names the user the only admin who can still sign (above)
    but which is closed, waiting for a check or outside the IP allowlist (no usable current key or list); or one with
    no trusted list on this device at all, where the server says the user is an admin. In that last case the
    device can't tell whether another admin could take over, so it trusts the server's role and refuses
    (fail-safe: the change stops before anything is committed; open the team on this device, or let another admin
    take over, first).
  - The server enforces the IP allowlist on hand-overs too: a commit with a hand-over for a team that doesn't take
    requests from the caller's network is refused (403 `ip_restricted`) and changes nothing. Each hand-over and each
    team whose key was resealed get a team log entry (`team_handover`, `team_member_keys_changed`). The member's own
    resealed copy of a team key is taken from any network (security review 2026-12-21, finding 7).
  - The commit has its own body limit, two lists of the largest size for every team the account may administer
    alone (`KEY_ROTATION_COMMIT_BYTES`); other account routes keep 512 KiB (finding 12).
  - The user's other devices accept their own hand-over through the former signing key, which the same commit
    records in the encrypted space list as `former-sign-key:<b64url public key>` (value `{ at }`, in `opaque`).
  - The old key holder can sign a handover list too. The server can then serve either. That is why members never
    take a handover on the list's word: a list whose signer's signing key changed between `prev` and `next`, for
    that signer's own entry, is valid as a step (`verifyRosterStep` unchanged) but makes every member device go to
    **"Waiting for your check"** with that admin (`trust.k` no longer matches the admin's key). The member then
    checks the safety number with the admin on the key in the newest list. The forged handover fails that check.
  - Members whose check is done resume; until then they keep the key they hold and take nothing new.
  - The admin's device lists everyone who was in the list just before its own newest hand-over as **"Members need to
    check with you again"** (`membersToRecheckAfterHandover`) and offers each "Check with" (`checkMember`),
    whoever let them in. A member's own check is kept only in their own space list, so the admin's device can't know
    who checked: a member leaves that list once the admin's side of the check passed on that device in that app run,
    and shows again after a restart (checking again is harmless).
  - `verifyStartingList` with `checkedAdmin` = the new key roots the re-check on the handover list or a later one
    (never one older than `trust.s`: finding 2's fix).

### 4.5 What the user sees

- **Before the change (Re-encrypt vault):** "Your teammates will need to check the safety number with you again,
  once per team. Until they do, you keep access, but can't take part in new team keys." With the list of teams.
- **After:** per team, "Waiting for an admin to check your new key" (member, or an admin with another admin who
  can still sign), with "Check with" per admin to show their code; or "Members need to check with you again" (the
  only admin who can still sign, handover signed; web team settings).
- **Teammates:** the Members screen entry from §4.3; members of a team whose only admin changed keys get the
  existing "Waiting for your check" banner.

## 5. Compatibility and rollout

- Behind a flag (`rotateSignKey`, default off) until web, extension and mobile all ship the re-check screens. With
  the flag off the behaviour is today's, and the gap stays listed in the 2026-12-15 design's limits.
- Older teammate devices: they already refuse an X25519 key that the listed signing key doesn't vouch for, so the
  user's new key is never taken by them; they see the user as "keys changed" until they update. No old device takes
  a forged key that a new one wouldn't.
- No server migration: nothing is stored for the re-check (§4.2). New audit events: `sign_key_replaced`,
  `team_reconfirmed`.
- Build switches: web `VITE_ROTATE_SIGN_KEY`, extension `WXT_ROTATE_SIGN_KEY`, mobile `EXPO_PUBLIC_ROTATE_SIGN_KEY`
  (`1` or `true` is on). Turn on all three in the same release (`docs/deploy.md`): a teammate's device with it off
  keeps taking a new key on the old signing key's word.

## 6. Testing

- vault-client, hostile server: after a change, a forged X25519 key signed with the old signing key is never sealed
  to by an admin's rotation; the real new key is taken only after a re-confirm.
- Only-admin handover: a forged handover list makes members wait and fails their check; the real one passes.
- The user's own devices: other devices pick up the new signing key at the next unlock; a server that serves the
  old one back is SIGN_KEY_MISMATCH (the account-key fingerprint check covers the wrap).
- Server: the commit replaces the signing key only with a valid `keySig`; `PUT /account/sign-key` still can't.
- Web, extension and mobile: the screens of §4.5.

## 6a. Residual limits

- The old signing key can't be revoked. Whoever holds the old account key, together with a server that can partition
  what devices see, can sign a list with it after the change. Every device that hasn't seen the admin's hand-over
  (or, with another admin, the re-confirm) still has the old key as the admin's listed key, and takes that list as a
  normal next step: it can **add members or rotate to a team key the attacker knows**, not only leave the admin's
  entry unchanged. That covers the members' devices and the admin's own other devices, and even the device that made
  the change, if the server serves the forged list at the hand-over's place (`seq n+1`) instead of hand-over list 1.
  The window is open until a device has taken the hand-over (sole admin) or, in a team with another admin, until
  that admin re-confirms the user (there is no hand-over then, so it can last longer). It needs both the old account
  key and a server that serves different histories to different devices, the existing "server can fork views"
  limit; the account's devices see the conflict once their histories meet (`trust.s`/`trust.h`).
  Not done: refusing every list signed with one of the account's own former keys (it would also strand legitimate
  lists signed before the change that a device hasn't fetched yet). Possible later: a look-ahead, where a device
  that finds its own hand-over further along the served lists refuses a different list at the hand-over's `seq`.
- Members' devices never take an admin's key change without a re-check. The admin's own devices take only a
  hand-over that changes nothing but the own entry.
- An admin whose device holds no trusted list for a team, and whom the server names an admin, can't change keys
  (it trusts the server's role there and refuses, `HANDOVER_REFUSED`); nor can the only admin who can still sign
  whose team is closed on this device
  (`HANDOVER_REFUSED`).

- **A server can keep showing admins a member's replaced keys** (security review 2026-12-22, second round). The admins'
  devices then can't know about the change, and seal the next team key to the keypair the old key holder has. That can't
  be prevented without the member telling an admin, so the member is told: the account-key change records each team's key
  version, as held on that device (or before the team was dropped from it), or as in its anchor in the space list when
  that is higher, in the space list (`team-rekey:<id>` = `{ v, at }`), and when the trusted list is on a newer key while it
  still names the user under replaced keys, their devices warn (SENT_TO_OLD_KEY). So hiding a team from
  the device making the change doesn't avoid the warning (2026-12-23). Not seen: a team that device never held and that
  has no anchor, and member lists the server withholds. A hidden team still isn't carried over: it gets no hand-over and
  no team key sealed to the new keypair. The change isn't refused for it, as a team the user was removed from looks the same. (A space list it withholds is noticed: a device
  from before the change keeps its teams closed until that list comes, fourth round.) A device behind on the team's key at the change
  can warn once without cause; a re-confirm and the key change after it end it.
- **The warnings about the user's own entry survive a restart** (security review 2026-12-23): they are saved per team
  (`CachedTeams.ownEntryErrors`), also for a team the server leaves out for a while, and only a member list that was
  read clears them. After a restart with the member lists refused, the team says they can't be checked.
- **Every member list taken is checked for the user's replaced keys,** not only the newest: a team key of that time went to
  those keys too, and is recorded as known to someone else. In a merge of two space lists the highest version of
  `team-key-known:`, `team-rekey:` and `vault-rekey:` wins, whichever was written last.
- **A check after a new invite can't start at an old list.** The check replaced the stored trust and with it the newest
  verified list, so a server could put a returning member on the team as it was before they left. `team-list-floor:<id>`
  now keeps that `seq`, and the new trust only counts once the lists get above it.
- **That floor holds for the list the check starts from,** not for where the walk ends (security review 2026-12-23, second
  round): a list from before the member left, that their device never saw, was enough. The server's word that they are
  confirmed no longer lowers it: only the account's own devices do, when another one finished the check meanwhile. That one's
  list is then kept as the start. A second check ("newest list") needs, after a check that named no list, lists that show the
  member being added above the floor, with every step up to the newest one verified.
- **An admin first confirms that someone left** (`confirmDepartures`) before confirming them again: `confirm` refuses anyone
  still in the signed list (`departure_unconfirmed`). The removal changes the team key and takes their new membership with
  it, so they are invited again after it. Without it no list shows that they came back.
- **"Listed with other keys" is only cleared by a list that follows from the one that raised it,** each step signed
  (`ownEntryErrors[].list`): an older or made-up list was enough. *Residual:* a server that shows such a list from the start
  raises no warning; and a warning without that list (saved by an older version) goes only with a check.
- **Lists taken before a hand-over are checked for replaced keys too,** however the walk ends.
- **A team key someone else may know is replaced whatever the server says** (security review 2026-12-23). The hand-over
  and the re-confirm put the new encryption key in the signed list at once, so the list no longer showed that a key
  change was owed, and only the server's `rotationPending` was left. An admin's device now owes one while the team's key
  version is not above the newest one someone else may know: `team-rekey:<id>`, or `team-key-known:<id>` = `{ v, at }`
  in the space list. An admin writes the latter before sending a re-confirm that replaces a member's encryption key; a
  member writes it when a team key went to their replaced keys. After the re-confirm that member is still warned
  (TEAM_KEY_STILL_KNOWN) until the team is on a newer key.

## 7. Open questions

1. Should the change be refused while the user is the only admin of a team with members who can't check soon?
   Decided: no, the handover keeps the team usable for the admin; members wait for their check. (It is refused only
   when no hand-over can be signed: `HANDOVER_REFUSED`.)
2. Should the pending re-check also block the user's own writes to the team? Decided: no; their writes use the team
   key they hold, which the commit re-sealed to their new keypair, and the old key holder already knows that key.

## Changes after the security review of 2026-12-22

- **A team closed at a hand-over stays closed until the check** (§4.4), also when the member lists can't be fetched, the
  server names an older list again, or leaves the team out once, and after a reload (`CachedTeams.handovers`). It opens
  once a list at or past the hand-over is trusted, or the account made a newer check. Before, the next failed fetch
  opened it again under the key held.
- **A confirm that waited for the member's key change sees the new key**: the server reads it after it has the lock, so
  it answers `member_key_changed` instead of sealing the team key to the replaced one.
