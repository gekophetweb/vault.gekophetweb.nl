# Vault — A New Encryption Keypair on Every Account-Key Change — Design

Date: 2026-12-15
Status: Approved by Jaap on 2026-12-15 (open question 1: yes)
Builds on: `2026-11-26-password-vault-design.md` (§ Account-key rotation), `2026-11-27-teams-design.md`,
`2026-12-09-personal-vaults-design.md`, `2026-12-11-signed-team-rosters-design.md`.
Found by: the tenth security review (personal vault, finding 1).

## 1. The problem

"Re-encrypt vault" (Settings > Security) is for when someone may have had the vault open or held the recovery key.
It moves My vault under a new account key, but keeps the user's **X25519 keypair**: the private key is only
re-wrapped. Whoever had the old account key already decrypted that private key, so they still:

- open every **extra personal vault** (a one-member team whose key is sealed to that X25519 key), its old items and
  every item added later;
- open every **team key sealed to the user later**, including the new key an admin makes to cut someone off.

The settings text was corrected in the tenth review; this design closes the gap.

## 2. Goals, non-goals

Goals
- After the change, the old account key (and the old X25519 private key) opens nothing new: no extra personal vault
  item saved or re-encrypted afterwards, and no team key made afterwards.
- Safety numbers and signed member lists stay valid: the **Ed25519 signing key does not change**.
- The user's own devices don't mistake their own key change for an attack ("listed with other keys").
- Other members' devices accept the new key only because the user's own signing key vouches for it, never on the
  server's word.

Non-goals (accepted limits)
- What the old key holder already read or copied stays read.
- **Known gap (security review 2026-12-21):** the old key holder also holds the unchanged signing key, so together
  with the server they can vouch for an X25519 key of their own as this user and receive new team keys. Fixed by
  `2026-12-21-signing-key-rotation-design.md`: the gap is closed when `rotateSignKey` is on (off by default until
  web, extension and mobile ship it together, `docs/deploy.md`).
- A **real team's current key** stays known to them until an admin of that team changes it: they opened it before.
  The change asks for that key change; it can't make it happen in teams where the user isn't an admin.
- Accounts without a signing key yet (before signed lists) can't change the account key: their next unlock makes
  one, and the change after that gets the new keypair. Until then the change is refused (SIGN_KEYS_UNAVAILABLE),
  never done by only re-wrapping the old keypair: a server could make that happen by failing the signing key's
  upload at unlock (security review 2026-12-21). A sign-in whose answer leaves out a signing key this device
  already had is refused too (SIGN_KEY_MISMATCH): the server never removes one.
- Teams without a signed member list yet (v1) have nothing to vouch for the new key with. Access keeps working (the
  commit sealed the team key to the new key), but an admin's key change there stops with MEMBER_KEY_MISMATCH (on the
  user's own device: SELF_NOT_IN_ROTATION) instead of taking the server's word, and the team's error shows until an
  admin signs its first member list. Signed lists are on by default, so this is only for teams not switched over.
- A membership confirmed between the upload and the commit isn't in the commit's team keys: the commit answers 409
  and the client starts again (its three tries), so the race only costs a retry.

## 3. Design

### 3.1 The commit swaps the keypair (core, api-client, server)

- The client makes a **new X25519 keypair** and `keySig = signEncryptionKey(signKey, userId, newPublicKey)` with the
  unchanged signing key, and wraps the new private key under the new account key (AAD `"private-key"`, as now).
- For **every team where the user is a confirmed member**, it opens that team's current key with the old private key
  and seals it again to the new public key (`sealTeamKey`, same AAD). Older key versions need nothing: key links
  point backwards from the current key.
- `POST /api/account/key-rotation/:id/commit` gets three optional fields (all or none):
  `publicKey`, `keySig`, `teamKeys: { teamId, keyVersion, wrappedTeamKey }[]`. In the commit transaction the server
  checks that `teamKeys` names exactly the user's confirmed memberships at their teams' current key versions (else
  409, and the client starts again: a team key change landed meanwhile), then writes `user_keys.public_key`,
  `key_sig`, `private_key_enc` and each `team_members.wrapped_team_key` together with everything it swaps today.
  Each of those teams gets `rotation_pending = true`, so its admins' apps offer a key change.
- Without the new fields the commit works as today (older clients).

### 3.2 This device, right after (vault-client)

After the commit the device reopens the account (as today), then, for each team:

- **Extra personal vault** (sole admin): a team key change at once; every item gets a fresh item key. The old key
  holder can't open the new team key. A personal vault has no signed list, so it follows its own rules (§3.6).
- **Real team where the user is an admin:** the same key change, automatically (decided: open question 1).
- **Real team where the user is a plain member:** nothing this device can do; the team shows "waiting for an admin to
  change the team key" until a list with the new key arrives.

Anything left undone (offline, an error) is found again at each sync: a list that names this user with **their own
signing key and a different encryption key that key vouched for** is an outdated entry of theirs, owed a key change.

### 3.3 Telling "my old key" from "a swapped key" (vault-client)

Three checks compare the user's list entry with the device's own keys and today treat any difference as an attack:
`warnIfListedWithOtherKeys` (LISTED_WITH_OTHER_KEYS), `verifyStartingList` (`not_me`) and the self check in
`rotateWith` (SELF_NOT_IN_ROTATION). They change to:

- same `signPublicKey`, different `publicKey`, `keySig` valid under that signing key → **my own former key**:
  not an attack; the team is used as before and a key change is owed (§3.2);
- different `signPublicKey`, or a `keySig` that doesn't verify → unchanged: a swapped key, refused.

Only the holder of the user's Ed25519 private key can make such an entry, and that key never left the account key.

### 3.4 Other admins' key changes (vault-client)

`rotateWith` today stops with MEMBER_KEY_MISMATCH when the server's key for a member differs from the listed one.
It changes to: when the server's `publicKey` differs but the server's `keySig` for it verifies under the member's
**listed** `signPublicKey`, the new key is used: sealed to, and written into the next signed list with its `keySig`.
Anything else still stops the key change.

### 3.5 Web

- Settings > Security text: the change now also covers extra personal vaults and the teams where the user is an
  admin; teams where they aren't show what is left to an admin.
- The result screen lists teams still waiting for an admin's key change.

### 3.6 Extra personal vaults (security review 2026-12-21, finding 1)

A personal vault keeps an unsigned member list. After the change that list still named the user's former key, so the key
change stopped on every sync (MEMBER_KEY_MISMATCH) and the vault stayed on the key the old key holder had. That holder
could also write the list themselves, and link a key of their own to the vault's key. So for a vault the account's space
list calls personal, neither the list, the server's members view nor the key links are trusted. The account's encrypted
space list says which keys count, in two opaque entries (older clients keep them as they are):

- `vault-rekey:<id>` = `{ v, at }`: keys up to version `v` may be known to someone else. The account-key change writes it
  into the re-encrypted list, so it lands in the same commit. While the vault is on such a key it owes a key change,
  whatever the server says. `v` is never below the newest version with a `vault-key:` entry, so a server that shows
  the device making the change an older key gains nothing (security review 2026-12-22, fourth round).
- `vault-key:<id>:<version>:<anchor>` = `{ at }`: a key one of the account's devices made. It is on the server before
  the key itself is, so an accepted key is always recorded; a refused one leaves an unused entry.

The key change seals the new key to this user's own public key only. Another confirmed member in the server's view stops
it (PERSONAL_VAULT_SHARED). A device takes a key above `v` only when it is recorded. The vault's settings page shows why a
key change failed.

Accepted limits: a server can refuse the key change, and the vault then stays on the old key with the error shown. For an
account key changed before this release there is no `vault-rekey` entry, so the first key change there still depends on the
server's `rotation_pending`.

**A vault the server hides (security review 2026-12-22).** The commit can only mark a vault whose key version it knows.
A personal vault the space list knows but the server doesn't list as confirmed, with a key version, stops the
account-key change (PERSONAL_VAULT_MISSING, nothing changed): it would otherwise stay on the old key with no record of
it. When the vault was really deleted, the user takes it off the list first (`forgetMissingVaults`, with exactly the
vaults the screen showed: one hidden since stays on the list); listed again later, it opens only after an
acknowledgement. The change marks a personal vault taken off the list as well, at the highest version the account knows
of (at least 1): if the server only hid it and shows it again, it still gets a new key.

**A vault put back on its old key (security review 2026-12-22, second round).** A server could show the user's other
devices the vault as it was before the change and refuse the new key change, and those devices then saved under the key
the old key holder has. Now a device that knows the vault owes a key (`vault-rekey`) sends no items, folders, name or notes
to it, and moves nothing into it, until its key is changed (`vault_key_change_needed`); edits wait on the device and
pulling goes on. A device from before the change keeps its old space list but treats it as outdated: it uploads nothing
from it and opens no personal vault it holds no key for until it has read the list from after the change. So the first
accepted limit above costs availability only: a server that refuses the key change keeps the vault from being used.

**Invites.** `acceptInvite` refuses an invite that names one of the user's own personal vaults (INVITE_REFUSED),
before anything is sent: accepted, the vault would count as a team and the two entries above would no longer apply.

## 4. Tests

- core: keypair + keySig round trip; former-key entry classified as own, other signing key as swapped.
- server: commit with and without the new fields; a `teamKeys` set that misses a team, names a team they're not
  confirmed in, or a stale key version → 409 and nothing changed; `rotation_pending` set.
- vault-client (FakeServer): after the change a personal vault's key version goes up, the old private key opens
  neither the new team key nor a new item; a member's team keeps working on their devices (no
  LISTED_WITH_OTHER_KEYS) and an admin's next key change takes the new key; a server-made key without a valid
  `keySig` still stops the key change.

## 5. Open questions

1. Real teams where the user is an **admin**: change their key automatically as part of the re-encryption?
   **Decided: yes** (Jaap, 2026-12-15).
