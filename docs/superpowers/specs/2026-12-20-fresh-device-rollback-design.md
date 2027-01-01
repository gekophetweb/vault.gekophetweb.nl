# Vault — Fresh-Device Rollback — Design

Date: 2026-12-20. Status: implemented (vault-client, web, extension, phone).

## 1. The problem (security review 2026-12-20, finding 2, confirmed)

A device that is new to an account has nothing of its own to compare the server's data with. A hostile server can
serve it **an older space list of the account** (older `trust.s`/`h` and anchor), or none at all. It can also serve
the team at an older key version with the old sealed key, and withhold the signed lists after that point. The checks
that exist today only compare against state that is already on the device:

- `SpaceListSync.receive` refuses a list older than `accepted`, which is 0 on a new device.
- `RosterTrust.adopt` stops at a gap and still reports `trusted` when the walk reaches the account's `s`. With a
  replayed `s`, that is the old `s`.
- With no list at all, an admin's device roots itself on the earliest list it signed (`selfRoot`, R37) and walks up
  to the withheld tail.

The device then takes `K_v`, the key from before member X was removed, and writes new items under it. X can read
them. `test/fresh-device-rollback.test.ts` reproduces both paths against the real code: a member's new device given
an older space list, and an admin's new device with the space list withheld. Before this change both wrote a
`putItem` at key version 1.

If the newest space list is served, the attack already fails. Rooting needs the list at `trust.s`, which commits
to `v+1`, so `K_v` is not covered. `trust.s`/`h` therefore already works as the per-team head commitment of option
(a). The hole is that the space list itself can be rolled back.

## 2. Options weighed

- **(a) Per-team head commitment in the space list.** This already exists (`trust.s`/`h`, plus the anchor). It does
  not help on its own: the list's `version` is bound to nothing the server can't rewind. Account-key rotation
  re-encrypts the list (`rekeySpaceList`), but the server can serve the older wrapped account key too, as long as
  the password stayed the same. A signed sequence number would have to be signed by something the new device
  already trusts, and on a new device that is only the account key, which the replay already uses.
- **(b) Treat a withheld tail as untrusted for writes.** The device can't see that a tail is withheld: `rosterSeq`
  and the space list both come from the server.
- **(c) A new device takes no first team key until its view is vouched for.** This is the only sound option. It is
  made concrete below with a nonce that another device answers.

**A limit no design removes:** a server that controls an account can always show a new device a past state of it,
unless the device has something from outside the server to compare against. The aim is a bound: a new device's view
of the account is at least as new as the view another of the user's devices had after the new device asked, or the
user has said in so many words that there is no such device.

## 3. Design: device vouching

**State per device** (`SpaceListSync`, cached as `spaceListVouch` and `spaceListChallenge`):

- `unknown`: not decided yet. The device has had no list since this release, or the caller doesn't take part.
- `unvouched`: waiting for another device to answer.
- `vouched`.

**First contact** (`receive(dto, local, { witnessedAll })`):

- No list on the server, and every confirmed team the server lists was created or accepted on this device: this is
  the account's first device, and it vouches for itself.
- Otherwise the device is `unvouched`.
- A cache from before this release that already took a list counts as `vouched` (migration: that device has a
  history of its own).

**The question and the answer** are opaque space-list entries. Every client, old ones included, keeps opaque
entries as they are, carries them through merges and never reads them as trust, so `packages/core` needs no change.

- The question: `device-check:<nonce>` = `{"c":1,"at":…}`, with a 128-bit random nonce.
- The answer: `device-ack:<nonce>` = `{"a":1,"at":…}`. *(Thirteenth round: with `"v":2`. Fourteenth round, 2026-12-28: with `"v":3` and
  `"s":<since>` when the answering device goes back to one that vouched for itself; other answers are ignored.)*
- *(Fourteenth round)* What a device had when it vouched for itself: `device-since:<since>`, with `<since>` that moment. A device that is
  confirmed by an answer takes over its `s`.

**How a device handles them:**

- An unvouched device adds its question and uploads it.
- A vouched device answers every question it sees, in a list it accepts or in one it refuses as older. It writes
  the answer into its own newest list and uploads that.
- An unvouched device becomes vouched only when a list it accepts and merges holds the answer to its own nonce.

**Why this is sound:**

- The list is encrypted under the account key, so the server can't forge an answer.
- The server can't have an answer to the nonce from before the nonce existed.
- A list that holds the answer was written by the answering device after it merged its own newest state, and it is
  one ciphertext, so that state can't be stripped from it.
- An unvouched device never answers. *(Fourteenth round)* That alone doesn't stop two replayed devices from vouching for each other: a new
  device that saw nothing vouched for itself, and could then answer another one that was shown an old list. An answer now names the
  moment its trust goes back to, and the list holds what was known then. When the list names something older that wasn't, the answer counts
  for nothing, and a device that vouched for itself stops doing so.
- The server can still withhold the question or the answer. The device then stays closed: a denial of service,
  which the server can cause anyway.

**The gate** (`TeamSpace.activate`, through the optional `ActivateContext.unvouched()`):

- On an unvouched device, a team with no key held on the device takes no key. Its vault stays closed, and the team
  shows as `unverifiable` in `teamsAwaitingCheck()` with `lastError.code = "device_unvouched"`.
- `closedHere()` is true for such a team, so `currentKey` refuses renames, notes, confirms and rotations.
- A key already held on the device only moves forward, so a team created on the device while it waits opens
  normally.
- Once the device is vouched, it has merged the answering device's list, newer `trust.s` included, and the normal
  roster rules refuse the old key.

**When the user has no other device** (for example a reinstall), the user needs a way to vouch for the device:
`SpaceListSync.vouchSelf()`. The UI must say plainly what this means: "only confirm this if you have no other device
signed in; otherwise open the vault there".

## 4. Residual risks (documented)

- **The answering device may itself be behind.** The bound is the view of whichever vouched device answered. That is
  not necessarily the newest device: a server can route the question to a device it keeps on a stale view.
- **The first device of an account trusts on first use.** A server that hides the list and every team from a new
  device of an established account makes it vouch for itself. *(Changed 2026-12-27, twelfth round: it could then send an
  old list, and the team opened as trusted.)* The device keeps when it did so (`spaceListSelfVouchedAt`). A list with an
  entry from before that moment that it doesn't have ends it (`endSelfVouch`), also one in the answer to a refused
  upload: the device is unvouched again and asks. Without a list, teams appearing later show as "unverified" until
  acknowledged. Items in the account are no sign, as an account without teams has no list. *Residual:* a new device whose
  clock is behind the old list doesn't notice. *(Fourteenth round)* When a device stops trusting itself, the keys of teams it took
  since then go as well, unless the team was made on it or its invite was accepted there. They stayed open on the old key.
  *(Fifteenth round, 2026-12-29)* Whether a key was taken in that time is noted with the key itself, as the clock can be put back meanwhile. An
  account-key change is refused on a device that is still unvouched: it would mark only the vault keys the server showed it.
- **Devices from before this release keep any rolled-back view they already took.**
- **`vouchSelf` is the user's word.** It is only as good as the user's knowledge that no other device exists.
- **Forked views of rosters across members stay as before** (signed rosters spec §8).

## 5. Compatibility

- The space list format is unchanged. The new entries are opaque, and older clients keep them.
- Each new device adds about 60 bytes to the list, inside the 512-byte padding blocks. Entries are never removed
  (the merge is a union).
- A caller that doesn't pass `witnessedAll` (today's account.ts) leaves the device `unknown`: nothing is asked or
  answered, and nothing is gated.

## 6. Wiring (done)

1. **`VaultAccount`**
   - `witnessed`: the teams created on this device, or whose invite was accepted on it. Persisted as
     `CachedTeams.witnessed`. It is never filled from the synced list or from an acknowledgement.
   - `onPersonalSync` passes `{ witnessedAll }` to `lists.receive`. It is true when every confirmed team in the
     answer is in `witnessed`.
   - `activateContext()` gives `unvouched: () => lists.unvouched()`.
   - An answer with teams but without `spaceList` is reported (`SPACE_LIST_MISSING`) and changes nothing: a device that
     never received a list takes no first team key. It used to count as an older server, which switched the gate off for
     the whole session, so a server could get around it by leaving the field out (security review 2026-12-21, finding 2).
   - `deviceUnvouched()` and `vouchThisDevice()` are public. `vouchThisDevice()` only acts while the device is
     unvouched. It saves the cache, reactivates the teams, uploads the list and syncs the teams.
2. **`index.ts`** exports `DEVICE_UNVOUCHED` and `VouchState`. **`storage.ts`** types `spaceListVouch`,
   `spaceListChallenge` and `witnessed`.
3. **Apps.** Each app shows a banner on an unvouched device:
   - web: `components/DeviceVouch.tsx`, on the Teams page, with a sidebar pointer;
   - extension: `DeviceVouchNotice` and the `vouchDevice` request;
   - phone: `DeviceVouchBanner` on the vault list.

   "I have no other device" always shows a warning first, and Cancel backs out. While the device waits, its closed
   teams are left out of the "can't be verified" lists.
4. **Tests.** The vault-client test fake (`test/fake-api.ts`) treats new devices as vouched at once, unless a test
   file turns that off with `autoVouchNewDevices(false)`. `test/fresh-device-rollback.test.ts` turns it off.

No server change is needed.

## Earlier lists (security review 2026-12-25, eighth round)

A stolen session can overwrite the list with anything. The server therefore keeps lists that were replaced
(`GET /api/account/space-lists`, thinned per day in `account/space-lists.ts`). A device without a list of its own takes
the one with the highest version that opens, and says so (`SPACE_LIST_RESTORED`). This gives the server nothing new, as
it could always send an old list as the newest: the device is just as unvouched afterwards, and its teams open only once
another device or the user confirms it. A device that has a list never asks for earlier ones.

*(Ninth round, 2026-12-25)* The places of a day are counted for each session that wrote a list (`written_by`). They were shared, so
one stolen session could take them all and push the user's own lists out. One session keeps at most 8 MiB, an account 64 MiB.
*Accepted:* a list replaced more than 35 days ago is gone, also when only junk followed it.

*(Sixteenth round, 2026-12-31)* A device that trusts itself doesn't open a team it joined by invite on a list the user signed themselves
(`team-invited:`): the server could name the founder's own old team in an invite.
