# Vault — Team Key Anchors in the Space List — Design

Date: 2026-12-10. Status: draft, for review.

## 1. Why

A device that opens a team for the first time takes the first sealed team key the server offers
on trust (`TeamSpace.offer`, `packages/vault-client/src/team-space.ts`; teams spec §6.4). Every
later key is checked against the key chain, but that first one isn't. A hostile or compromised server
could hand a member's **new device** a team key of its own and read what that device then writes
to the team.

The synced space list (personal vaults spec §5.1) already records, under the account key, which
teams the user trusts. This change adds a **fingerprint of the team key** (an *anchor*) to each
entry. A new device then accepts a sealed key only if it matches the anchor, either directly or by
walking the key chain down to it. The server can't read or forge the list, so it can't fake the anchor.

## 2. Goals, non-goals, anti-goals

**Goals**
- A device that has an anchor for a team never takes that team's key on trust.
- Every team and personal vault the user already trusts gets an anchor without any user action.
- No change to the server, the API or the database.

**Non-goals**
- A newly confirmed member's very first device. No anchor exists yet, so that key is still taken
  on trust. That gap is the separate "signed seal + safety number" work.
- Storing team keys themselves in the list (option 2, rejected in §4).
- Protecting against a leaked account key. Whoever has it can already read everything.

**Anti-goals (failure even if it "works")**
- An anchor that the server can make a device drop, replace or ignore.
- The "I know this team" prompt silently overriding an anchor mismatch. That would hand the
  decision back to the server.
- Older apps losing their trust in teams, or erasing anchors, during the rollout.
- The list's size or shape revealing to the server which spaces are teams and which are personal vaults.

## 3. How it works today (what this builds on)

- `SpaceList` entries: `{ state: k|d, kind: t|p, highestVersion?, at }`, parsed with `.strict()`.
  An entry this version can't parse is kept as **opaque**: carried through merges and never used for trust.
- `TeamSpace.offer`: refuses older versions and swapped keys for a version it already holds. A
  newer version goes to `pending` and is checked in `verifyPending` by walking the backward key
  links (`unwrapTeamKeyLink`) down to the newest key held. **The first key (`sealed.size === 0`) is
  stored as it comes.**
- Key links (`team_key_links`) are never deleted, and `GET …/key-links?since=` returns them, so a
  device can walk down from any version to any earlier one that has back links.
- Only explicit user actions write trust into the list. Automatic per-device changes stay local.

## 4. Approaches

| | Approach | Trade-off |
|---|---|---|
| **1 (chosen)** | A **fingerprint** of one team key version per entry | No key material in a second place. Written once per team; rotations don't change it (the chain walk covers newer keys). |
| 2 | The **team key** itself per entry | A new device wouldn't need the sealed copy. But the team key also lives under the account key, and every member's list has to be rewritten on every rotation. |
| 3 | A device-to-device handover (QR or code when adding a device) | Also covers device change, but it needs an old device at hand and new UI on three clients. Out of proportion for this gap. |

Option 1 was picked by Jaap on 2026-12-10.

## 5. Design

### 5.1 The anchor (core)

```
anchor(teamKey, teamId, keyVersion) =
  HMAC-SHA256(key = teamKey, msg = utf8("team-key-anchor:<teamId>:<keyVersion>"))   // 32 bytes
```

- In `packages/core/src/team.ts`: `teamKeyAnchor(teamKey, ref): Promise<string>` (b64url, 43
  chars) and `checkTeamKeyAnchor(teamKey, ref, anchor): Promise<boolean>` (constant-time compare).
- HMAC keyed with the team key: the value says nothing about the key, and the label stops it being
  mixed up with any other HMAC or hash in the vault. *(my call; a domain-separated SHA-256 would be
  just as safe.)*
- New frozen test vectors in `packages/core/test-vectors/team.json`. They run on every platform,
  like the rest.

### 5.2 Space list entry (core)

- A new optional field on **both** states: `anchor: { v: <keyVersion, positive int>, h: <43-char b64url> }`.
  On a `dropped` entry it stays, so a re-join can be checked too (§5.4).
- The schema stays `.strict()`, with `anchor` added. An entry with any other unknown field is still opaque.
- Padding is unchanged (multiples of 512 bytes). Every entry the new app writes gets an anchor once
  it can, teams and personal vaults alike, so whether an anchor is present doesn't reveal the kind.
- **The anchor has its own time.** Wire form `anchor: { v, h, at }`, or after a reset (§5.5)
  `anchor: { r: 1, at }`. Writing an anchor does **not** change the entry's `at`: the entry's `at`
  decides known vs dropped, and an automatic anchor write must never beat a leave from another
  device. *(Amended 2026-12-10 while planning: the first draft merged by "higher `v` wins" and a
  separate `anchorReset` flag, which let an old forged anchor of the same version come back after
  a reset.)*
- **Merge** (`mergeEntry`): the anchor is merged on its own, independent of which entry wins: the
  later anchor `at` wins, and an anchor is never lost because the other side lacks one. Same `at`:
  a reset wins, then the larger `h` (deterministic). Two real anchors with the same `v` and a
  different `h` mean something is wrong (a correct client can't produce that): the device records
  a sync error (`team_anchor_conflict`). *(Amended 2026-12-10, final review: the conflict is kept
  on the device that merged it, cached across reloads, until that team's anchor `at` changes (a
  reset or a new anchor); it no longer clears on the next merge of two agreeing lists. It shows
  through `spaceListError()` behind a refused list or a failed upload. Only the merging device
  records it (no wire change); the other devices see the same problem through the held-key check
  below.)*
- New vectors in `space-list.json` for entries with an anchor (both states) and for the merge rules.

### 5.3 Taking a key (vault-client)

`TeamSpace` gets the anchor from `VaultAccount` (through `ActivateContext`, e.g. `anchorOf(teamId)`).

- **First key with an anchor:** `offer` no longer stores it. It goes to `pending`, like a newer key.
  In `activate` the device opens the offered key (version `N`) and then:
  - `N < anchor.v`: refused (`TEAM_KEY_UNTRUSTED`). The server is offering something older than
    the user ever trusted.
  - `N == anchor.v`: accepted only if `checkTeamKeyAnchor` passes.
  - `N > anchor.v`: fetch links `since = anchor.v`, walk down from `N` to `anchor.v`, and accept
    only if the key reached passes `checkTeamKeyAnchor`. The keys passed on the way are the older
    versions (the vault can use them as `previous`).
  - On failure the team stays closed and shows a clear error ("This team's key doesn't match the
    one your account trusts").
- **First key without an anchor:** as today (trust on first use). Afterwards the anchor is written
  (§5.4), if the team is `known` in the list.
- Later keys: unchanged (chain walk from the newest key held).
- Offline, or links can't be fetched: the key stays pending and the team stays closed until the
  next try, the same as `verifyPending` today.

*(Amended 2026-12-10, final review, controller Ruling 9.)* Checking only the first key let a device
take a key with no anchor in view (a server withholding the list or replaying a pre-anchor one, or
`invites()` refreshing the team list before the first personal sync) and then, with writing on,
anchor the forged key with a later `at`, which replaced the real anchor everywhere. So:

- **No first key before a list.** A first key on trust is only taken once this device has received
  a space list from a server that has lists (accepted one, or been told the user has none yet;
  cached as `spaceListReceived`). Until then it stays pending ("anchor unknown, wait"). A server
  without lists at all (no `spaceList` in the sync answer) keeps trust on first use, from its first
  personal sync on.
- **Held keys are checked.** Whenever the list holds a real anchor and this device holds the key at
  `anchor.v` (or a newer key it can walk down from to `anchor.v` through the links), the key is
  checked with `checkTeamKeyAnchor` (on activation, after every list merge, on unlock and load; a
  match is remembered per anchor, cached as `checkedAnchor`). A mismatch marks the team mismatched
  on this device: it is closed (vault closed, not in `teams()`, nothing synced), listed in
  `mismatchedTeams()` with the reset path, and no anchor is ever written for it. The list is not
  "repaired" automatically. The flag clears by itself once the anchor matches the held key again
  (for example after the bad device reset and anchored the genuine key). *(Amended 2026-12-10,
  release B final review: a conflict recorded for the team no longer closes it by itself, see
  §5.5b(1); and "can't tell" (the anchor is newer than every key held, or the links are missing or
  unreachable) keeps a key only if this device held it before the anchor was written or already
  verified it against that anchor, see §5.5b(3).)*
- **Mismatches survive a reload** (cached as `anchorMismatch`); no key is taken because of it.

### 5.4 Writing anchors (vault-client)

Anchors are only written for entries that are already `known` through an explicit user action. The
anchor adds no trust of its own; it pins the key this device already holds.

- **After a first key is taken** on a device (creating a team or vault, a confirmed invite, "I know
  this team"): write `anchor(current key, current version)` once the key is open.
- **Backfill:** on unlock and after each sync, every `known` entry without an anchor, for which
  this device has an opened key, gets one at that key's version. One upload for all of them, through
  the existing `uploadSpaceList` (merge on 409).
- Rotations don't move the anchor *(my call: the links are never deleted, so the walk always works;
  fewer writes)*.
- **Re-join:** a `dropped` entry keeps its anchor. After the user acknowledges the team, the
  offered key is checked against it (§5.3) instead of being taken on trust.
- **Over a reset** *(amended 2026-12-10, final review)*: only with a key this device took after the
  reset. Each team records when this device took its first key (the root of the keys it holds,
  cached as `trustedAt`; later keys verified through the chain keep it; absent in older caches:
  "before any reset"). A device holding a key taken before the reset `at` treats the reset as "the
  key held here is no longer trusted": the team is mismatched there (§5.3) and offered the reset,
  and nothing is written. `sync()` writes anchors for keys taken in that sync before it uploads the
  list. *(Since Ruling 9 a reset made here never goes up bare at all, §5.5; a reset anchor in the list
  comes only from an earlier build or a replay.)*

### 5.5 When it doesn't match

- The "I know this team" prompt does **not** override a mismatch.
- A separate action, **"Reset this team's trusted key"** (web and phone, in the team's settings,
  behind a warning and re-entering the master password), is the way out when the anchor was itself
  written from a forged key. *(Rewritten 2026-12-10 after the keep-key review, Ruling 9; the user
  decided that a device holding a key keeps it.)* The final rules:
  - **Who may reset.** Only a team in `mismatchedTeams()` that check again doesn't apply to. A key
    this device took after the anchor (`canCheckAgain`, §5.5b(2)) is the suspect one: the reset is
    refused (`VaultError` `unknown_team`) and the apps show only "Check again on this device" there.
    Otherwise web and phone show the reset.
  - **Why the new anchor is dated before the old one.** The new anchor is always a real anchor dated
    *before* the anchor it replaces. Under "the first real anchor wins" (§5.5b(1)), an anchor with a
    later `at` loses to the old one. A reset followed by a real anchor doesn't help either: the entry
    holds one anchor, so other devices only ever see the real anchor. Devices always merge a received
    list into their own and never adopt it (`receive`, and a 409 in `uploadOnce`), so every device
    that saw the old anchor keeps it in a cached or pending list. There, only an earlier real anchor
    beats it. The entry is set `known` at now (an explicit user action). No wire change.
  - **Held key** (`heldKeyMismatch` and not `canCheckAgain`: a key held from before the real anchor
    it fails, or of unknown age). The reset keeps that key and takes nothing the server offers (a
    hostile server would offer the forged key). It anchors `anchor(current key, current version)` at
    the time this device took its key (`trustedAt`), or 1ms before the replaced anchor if that is
    earlier or `trustedAt` is unknown. The team opens here at once. Dating it at `trustedAt` means a
    device that took a different key after this one fails the new anchor *and* is the late one, so it
    gets check again, not the reset. It also stops a future-dated replaced anchor from passing its
    skew on.
  - **No key** (a first-key mismatch, or a key from before a reset anchor). This device forgets its
    keys and local copy of the team, and the next key the server offers is taken on trust. *Nothing
    is uploaded until then.* The reset is kept on this device (`pendingResets`, with the replaced
    anchor, cached across reloads). Once the key is taken, the anchor is set with `lists.set` and
    uploaded: 1ms before a replaced real anchor (no later than `trustedAt`), or 1ms after a replaced
    reset. A bare reset never goes up. *(This fixes a regression of release B's Task 1: under
    0.1.18's "later wins", the old reset-then-anchor flow was durable; under "first wins", a device
    still holding the replaced anchor merged it back.)* *(Ruling 10.)* If a different real anchor
    arrives while the reset waits (another device's), the reset ends without writing: the key is
    judged by that anchor. If the key taken doesn't open, the team is listed as mismatched again with
    the reset (which drops that key and waits for the next one, for the same replaced anchor), so it
    is not a dead end.
  - An anchor time that can't be read (an older cache), with no `trustedAt` to fall back on, gives no
    bound to write before. The reset refuses (`team_key`) and changes nothing.
  - **Consequences and known limits.**
    - Devices whose key matches the new anchor open. Those that held the old one record a conflict
      (same version, different hash) and show the "Check that device" warning until the anchor
      changes again. The device with the other key fails the new anchor and is closed.
    - *The rules are symmetric, and the outcome is final* (corrected by Ruling 10; it is not "the
      last reset wins"). A device that holds the wrong key from before the new anchor's time, or
      whose `trustedAt` is unknown (a 0.1.17-or-older cache), is offered the reset too. A kept
      anchor is dated at the resetting device's `trustedAt`, so between two resets **the earliest
      `trustedAt` wins**, and the loss is final: the losing device took its key after the winning
      anchor, so it becomes `canCheckAgain`, its reset is refused, and check again installs whatever
      key matches the winning anchor. Scenario: after an honest no-key reset on device C (anchor G at
      `msBefore(F.at)`), the device f that wrote the forged anchor F took its key at Tf, usually just
      before F and so before G. f is offered keep-key. If the user resets there (against the warning,
      with the master password), F′ is dated at Tf, which is earlier than C's `trustedAt` (C took its
      key at the no-key reset, always later), and wins. C can't reset back, and C's check again would
      install the forged key. The server can arrange for the offer to appear, but the reset needs the
      user and the master password. Web, phone and extension therefore add under every "Check again
      on this device": "If you believe this device has the right key, don't check again here:
      checking again takes the key your account now trusts." The reset warning says "If you
      aren't sure, don't reset here. A key that's wrong can't open the items your team already had:
      if your other device shows them, that one has the right key." (Reworded from the review's
      suggestion "the device that shows this team's items": a mismatched device shows nothing, so
      the hint points at items the other device can open.)
    - 0.1.18 apps merge "later wins": one that holds the old anchor keeps it and re-uploads it, and
      release B devices merge it away again (re-upload churn, and a conflict recorded each time;
      0.1.18 apps don't check anchors). A brand-new device that receives such a list before a
      release B device answers it can take the forged key against the old anchor. It is flagged,
      with check again, once it sees the new anchor.
    - *Resets in lists.* A reset wins against a real anchor dated at or before it. The new anchor is
      dated before the replaced one, so a bare reset dated between the two still held somewhere wins
      against it. One case is an older reset dated exactly 1ms before the replaced anchor (written
      over it by a device whose clock was behind). Another is a bare reset uploaded by a build of
      this branch before Ruling 9, or replayed by the server. This client no longer uploads bare
      resets, so a server can only replay what earlier builds wrote; 0.1.18 never wrote anchors. The
      other way round, an anchor written over a reset in the list (dated after it) loses on a device
      that still holds the real anchor that reset had replaced.
- *(Amended 2026-12-10, final review.)* `VaultAccount.resetTeamAnchor` itself only acts on a team in
  `mismatchedTeams()` (first-key and held-key mismatches alike, except where check again applies);
  any other id throws `VaultError` `unknown_team`. The apps name a mismatched team when the key held here still opens its name, and
  otherwise show "A team (name hidden until its key is trusted)" with the role and member count
  the server lists (not encrypted), so nameless rows can be told apart.
- **Known limit (Ruling 4).** A server that withholds the list from a brand-new device (or says the
  user has none) still gets trust on first use there. It no longer spreads: with "the first real
  anchor wins" (§5.5b(1)) the anchor that device writes later loses the merge, and once the device
  sees the real list its own held-key check flags it (a different hash at the same version also
  records a conflict on the devices that merge both; they stay open with a warning, §5.5b(1)). A
  forged key labelled above or below the anchor's version, with its link withheld, gets no trust
  from "can't tell" either (§5.5b(3)).
- **Known limit: keys forged before release B** *(added 2026-12-10, release B final review)*. A
  device that took a forged key before anchors were written (0.1.18 or older, where nothing could
  check it) anchors it on its first unlock after the update, like every other device anchors its own
  key. The first anchor written wins, a race whose outcome the server can influence by delaying lists:
  - *Same version:* the merge records a conflict. The device whose key fails the winning anchor is
    closed. If that is the honest device, it held its key from before that anchor (`trustedAt`
    earlier, or unknown), so it is offered only the reset, with copy saying another device trusts a
    different key (§5.5b(2)); the forged device stays open with the "Check that device" warning. The
    user has to tell which device is right.
  - *Different version* (a forged key labelled with another version): no conflict, and the earlier
    anchor wins. A forged anchor below a genuine device's newest key is still caught there through
    the links (a mismatch, reset only), unless the server withholds them ("can't tell" keeps a key
    held from before the anchor, §5.5b(3)). A forged anchor above every key a genuine device holds
    can't be checked there at all: it wins with no flag on those devices, and new devices then take
    the forged key through the first-key check. The genuine devices see at most that a newer key the
    server offers "doesn't follow from the key held". This residual risk is accepted for keys forged
    before anchors existed.

### 5.5b Release B hardening (added 2026-12-10, before turning writing on)

Three weak points from the final review only matter once anchors are written. No wire change:
the entry and anchor shapes stay as in §5.2, so 0.1.18 apps keep reading everything.

1. **The first real anchor wins.** `mergeAnchors` changes from "later `at` wins" to:
   - two real anchors: the **earlier** `at` wins (ties: larger `h`, then larger `v`, as before);
   - a reset and a real anchor: the reset wins if its `at` is at or after the anchor's `at`; a real
     anchor written after the reset wins over it;
   - two resets: the later wins.
   So a device that took a forged key without seeing the anchor (withheld or replayed list) and
   anchors it later can no longer replace the real anchor: its own held-key check then flags
   *that* device, not the honest ones. Conflict detection is unchanged.

   *What a conflict does (amended 2026-12-10, release B final review):* it no longer closes every
   device that merged it. The held key is checked against the anchor that won (the first). A key
   that matches it stays open, with a `team_key_untrusted` warning: "Another of your devices trusts
   a different key for this team. Check that device." (kept, like the conflict, until the team's
   anchor changes, so a server can't hide it by sending agreeing lists). A key that fails it is a
   mismatch, offered "Check again on this device" under the rule in (2); check again or a reset on
   that device forgets the conflict recorded there (it no longer holds the key that failed the
   winner; a later merge that meets both anchors records it again).

   *Mixed fleet (corrected 2026-12-10, release B final review):* 0.1.18 apps still merge "later
   wins", so the two rules disagree whenever two different real anchors meet, not only in the
   conflict case. Two honest anchors of different versions can exist: at rollout a rotation can
   land between two devices' first anchor writes. Then there is no conflict (that needs the same
   `v`); new apps keep the earlier anchor and 0.1.18 apps the later one, and every sync between an
   old and a new app re-uploads the list. That is churn until the old apps update, not a trust
   change: 0.1.18 apps don't check anchors, and new apps keep the first one.
2. **"Check again on this device".** A team flagged on a device that holds a key not matching a
   real (non-reset) anchor gets a second, lighter action next to the reset: it wipes this device's
   keys and cached data for that team (unsynced changes there are discarded, as with a reset) and
   treats the next offered key as a first key checked against the anchor (§5.3). It writes nothing
   to the list and needs no master password (it never takes trust; it only drops it). The apps
   show it first; "Reset this team's trusted key" stays for when the anchor itself is wrong.
   *(Amended 2026-12-10, release B final review.)* It is offered (`canCheckAgain`) only when this
   device took its key after the anchor was written (`trustedAt` known and at or after the anchor's
   `at`): then this device is the late one and its key the suspect. A key held from before the
   anchor, or of unknown age (a cache from before 0.1.18), is not dropped for it, since the anchor
   itself may be the forged one: only the reset is offered, and web and phone add "Another of your
   devices trusts a different key for this team. If this device has the right key, reset the
   trusted key here." (The reset there keeps this device's key, §5.5.) Unknown age (`trustedAt`
   null) also covers a key taken by a 0.1.17-or-older app, which recorded no time, even after other
   devices anchored. It is also offered under a conflict (for a key that fails the winning anchor,
   (1)). `checkTeamAgain` refuses exactly when `canCheckAgain` is false (a first-key mismatch
   included); a conflict recorded for the team is forgotten only once its wipe succeeded. The
   extension offers it in its popup next to the teams to confirm. For a mismatch it can't check again
   with no key held there (or a key from before a reset anchor), it says that signing out of the
   extension drops the browser's copy of the team (sign-out wipes its team cache) and that the reset
   is done in the web app. For a key held there from before a real anchor it gives no sign-out advice
   (signing in again would take the server's offer, the forged key under a forged anchor): "Another of
   your devices trusts a different key for a team, so it stays closed here. If this browser has the
   right key, reset the team's trusted key in the web app or on your phone, on a device that has the
   right key too. The extension can't make its own key the trusted one, so if only this browser has
   the right key, it can't become the trusted key." A web reset keeps the key of the device it runs on,
   not the browser's. Where `canCheckAgain` holds, the reset is refused and web and phone show only
   check again (§5.5).
3. **A missing link is "can't tell", not a mismatch.** In the held-key check, a key links answer
   that lacks a link, or a link that doesn't open, no longer flags the team: the device keeps the
   key it holds, shows a `team_key_untrusted` error ("This team's key couldn't be checked yet"),
   writes no anchor, and checks again on the next sync. (The first-key check in §5.3 still refuses:
   there the device has nothing to fall back to.) *(Tightened 2026-12-10, release B final review.)*
   That holds only for a key this device held before the anchor was written (`trustedAt` unknown or
   earlier than the anchor's `at`), or one it already verified against this exact anchor
   (`checkedAnchor`, cached across reloads). Any other key, which the anchor should have vetted when
   it was taken, gets no trust from "can't tell": it is a mismatch (a forged key labelled
   `anchor.v + 1` whose link the server withholds closes the team). The same rule applies when the
   anchor's version is above every key held (no walk is possible) and when the links can't be
   fetched at all: a key held from before the anchor stays open (silently in the first case), any
   other key is a mismatch. "Held before" includes `trustedAt` null, which also covers a key that a
   0.1.17-or-older app took (it recorded no time) after other devices had anchored.
4. **Clocks (known limit).** With "first anchor wins", a device whose clock runs fast can't win
   with a later anchor. A device whose clock runs far behind could still back-date one; the server
   can't change device clocks, so this is accepted. The held-before tests (`heldBefore` in (3),
   `canCheckAgain` in (2)) compare this device's clock (`trustedAt`) with another device's (the
   anchor's `at`), so skew between them can tip either way: a key taken just after the anchor on a
   slow device counts as held before it (only the reset offered; "can't tell" keeps it), and one taken
   just before it on a fast device counts as taken after. A reset's anchor is dated before the anchor
   it replaces (§5.5), so a device that took the genuine key between the new anchor's `at` and now (for
   example through a 0.1.18 app, which recorded the time) counts as having taken it after the anchor:
   it loses the "can't tell" grace of (3) for that anchor (a missing link closes it, with check again)
   and is offered check again rather than the reset if its key ever fails.
5. **Reset and anchor times** *(added 2026-12-10, release B final review; superseded for resets by
   §5.5 after Ruling 9: a reset no longer writes a reset anchor, it writes a real anchor dated before the
   one it replaces)*. An anchor written over a reset anchor already in the list is at least 1ms after
   it, even when this device's clock is behind. An anchor time must be an ISO datetime
   with milliseconds, as `toISOString` writes it (core schema; anything else makes the entry
   opaque, no change for valid data or the vectors), and one that still can't be parsed (from an
   older cache) sets no lower bound instead of throwing inside sync or unlock.

### 5.6 Rollout *(my call)*

Older apps treat an entry with `anchor` as opaque. That doesn't remove trust they already cached,
but a fresh install of an old app would prompt, and an "I know this team" on an old app writes an
entry without the anchor (new apps then backfill it again). To avoid that:

1. **Release A:** core and all clients accept, keep and merge `anchor`, but never write it.
2. **Release B:** once the extension and Android builds with release A are out, writing,
   backfilling and checking go live.

**Status (2026-12-10): release B is on.** Release A (0.1.18) clients, which read, keep and merge
`anchor` without writing it, are out. `VaultAccount` writes anchors by default
(`writeTeamAnchors` defaults to `true`); web, extension and mobile pass no option, so all three
write and backfill. `writeTeamAnchors: false` remains only for tests of the off state.

*At rollout (added 2026-12-10, release B final review):* on its first unlock after the update every
device anchors the key it holds, at its own unlock time, from its cached list, before it receives
the server's. The first of those writes wins. A key forged before release B takes part in that race
like any other, and the server can influence its outcome by delaying lists; see the §5.5 known limit
for what follows (a conflict for the same version, nothing for a different one). Two honest anchors
of different versions only cause re-upload churn with 0.1.18 apps (§5.5b(1)).

## 6. Testing

- Core: anchor vectors; space-list encode/decode with anchors; merge (one side, both, conflict,
  reset); fails closed on a malformed anchor (entry becomes opaque).
- vault-client, against the fake server:
  - new device with an anchor: the right key is taken; a forged sealed key is refused; an older
    version is refused; a rotated team (N > anchor.v) is accepted through the walk;
  - a forged key plus forged links is refused;
  - backfill writes one upload for all missing anchors;
  - a re-join is checked against the anchor kept on the dropped entry;
  - reset trust, then a new key is taken and anchored;
  - reset on a device holding the genuine key under an earlier forged anchor: it keeps its key,
    takes no offer, its anchor (dated at its `trustedAt`) wins on the other devices (also against a
    cached or pending forged anchor, and on a 409), an honest device opens, and the forged device is
    flagged with check again and its reset refused; a forged key held under an earlier genuine anchor
    can't be reset into the anchor;
  - a no-key reset: nothing uploaded until a key is taken (also across a reload), no list ever carries
    a reset anchor, and its anchor survives a device holding the replaced one (receive and 409).
- e2e: sign in on a second browser context, open a team, check it works; then swap the sealed key
  on the server and check the team stays closed with the message.

## 7. Left to the builder

- The exact `ActivateContext` shape and where backfill hooks into the sync loop.
- The wording of the mismatch message and the reset warning (web, extension shows the message only, phone).
- Whether the extension gets the reset action (my suggestion: no; it links to the web app).
  *(2026-12-10, release B final review: still no reset; it does get "Check again on this device",
  §5.5b(2).)*
