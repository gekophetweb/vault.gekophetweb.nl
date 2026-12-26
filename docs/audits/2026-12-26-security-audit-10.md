# Security audit: Vault and Teams

- **Date:** 2026-12-26 (tenth round)
- **Code:** `main` at `a78e3e3` (0.1.44), the release that is live
- **Method:** seven agents audited separate areas in parallel; the main session ran the reproduction of every finding again and read the code behind it
- **Status:** all 12 findings are fixed on `feature/security-round-ten`, with one part of finding 2 left open (see "What was fixed"). **The live server and the released apps (0.1.44) still have these problems until the fixes are deployed and new versions are built, and this repository is public.**

## Summary

| Severity | Count |
|---|---|
| Critical | 0 |
| High | 0 |
| Medium | 3 |
| Low | 9 |

No way was found to read or change another account's vault, to get around team roles, or to get back into a team after being removed.
The most serious finding, 1, is a side effect of a fix from round nine.

The findings below describe the code as it was. What changed is under "What was fixed", and in the design
(`docs/superpowers/specs/2026-11-26-password-vault-design.md`, "tenth round: Vault and Teams").

## Medium

### 1. A hostile server can make a team look checked

- **Where:** `packages/vault-client/src/account.ts` (`ensureSignKeys`, and `me.signPublicKey` in the team context), `team-space.ts` (`selfRoot`), `assertSignKeyKept` at sign-in in all three apps
- **Who:** a hostile or hacked server. In a smaller way someone with a stolen session, on an account that has no signing key yet

Since round nine the vault opens when the signing key on the account isn't the owner's. The app then can't sign with it, but still counts it as
the account's own when it checks a member list. Whoever planted the key can sign such a list, and the team opens as trusted, without the
check of the safety number.

The server can read what the user saves in that team from then on. It gets no access to My vault. It works at a sign-in, for a team whose
invite was accepted but not checked yet. A team made by a thief with a stolen session keeps one warning: it was added without an invite.

Only the web app says that the key isn't the user's, and it adds "Your items are safe". The extension and Android say nothing. Also, a
device that had its own signing key takes another one at its next sign-in: only a missing key is refused there. **Report nine says such a
device still refuses another one. That is only true for unlocking.**

**Suggested fix:** use only the key this device opened itself as its own, and none while the key is foreign. Compare the key with the stored
one at sign-in. Warn in all three apps, and drop "Your items are safe".

### 2. A stolen session can make My vault disappear

- **Where:** `apps/server/src/vault/routes.ts` (`POST /items/:id/move-to-team`), `packages/vault-client/src/vault.ts` (`moved_unconfirmed`)
- **Who:** someone with a session, without the master password

They make a team with junk keys and move every item into it, with junk as the new content. Neither takes a password or a signature. The
activity log only shows that a team was made.

Devices that hold the items keep them and say so, but never send them again. They are dropped at the next full sync, which follows after emptying
the trash, or after the sync that a refused "Re-encrypt vault" asks for. A sign-out removes them too, without the usual question about
unsent changes. After that only a database backup brings them back.

The daily clean-up of old trash doesn't cause this on a device that is up to date. Junk *saved over* items is repaired by any device that still has
them, but when none has, it is lost as well: the server keeps no earlier version.

**Suggested fix:** sign this move, like the other team changes. Let the app send such items again under a new id, and never drop them at a full
sync. Consider keeping replaced items for 35 days, as is done for the space list.

### 3. One account can fill the server's disk

- **Where:** `apps/server/src/vault/routes.ts` (`DELETE /folders/:id`)
- **Who:** any signed-in user

Deleting a folder writes every item in it again. Restoring it and moving the items back takes a few small requests. Teams have an hourly limit
for this, My vault has none.

Measured with 10,000 items (18 MB): 20 deletes in 9 seconds made the table grow from 21 to 436 MB. Cleaning up 435 MB at the database's normal
pace took 15 seconds, in which 34 more deletes added 682 MB. In a team the same requests were refused after 12. This was with a database in memory; a real
disk may be slower. How fast it fills the live server wasn't tested.

**Suggested fix:** the same hourly limit for My vault, checked before the work.

## Low: a hostile server

| # | Problem | Suggested fix |
|---|---|---|
| 4 | An answer that names an item twice, the older save first, brings an old password back without the warning. A folder's old name too. Also without a repeat, with a broken item key (`vault.ts`, `pull`). | Refuse an answer that names an id twice. Compare the item key as well. |
| 5 | The same trick gets an older save through a change of the account key. The device that made the change warns afterwards, a new device doesn't (`account-rekey.ts`, `checkHeld`). | The same refusal, before anything is sent. |

## Low: teams

| # | Problem | Suggested fix |
|---|---|---|
| 6 | An admin with a changed app can put made-up members in the signed list that no key change can take out: an id that is no UUID, or more than 50. The team key can then never change, and nobody can be removed completely. Only a new team helps (`signed-roster.ts`, `schemas.ts`). | Refuse such lists. Only name members the server knows when removing: that repairs teams already hit. |
| 7 | A member with a changed app can change to an encryption key nobody can encrypt to. Once re-confirmed, every key change fails, without saying who causes it. Removing that member helps (`sign-keys.ts`, `key-rotation.ts`). | Refuse such keys in the app and on the server, and name the member. |
| 8 | Holding a team for a key change doesn't stop a stolen session of that same admin, nor someone who joins or leaves. Both kept every key change from landing: 10 of 10 and 6 of 6 (`hold.ts`, `members.ts`). | Hold for the session, not the account. Let joining and leaving wait. |

## Low: server and extension

| # | Problem | Suggested fix |
|---|---|---|
| 9 | Emptying a large trash takes about 3 seconds, because two indexes are missing. Reporting an export, opening a member's key check, or saves by five members of that team wait for it with a database connection each. Another user's sync went from 26 to 2,481 ms, and in the other two cases from 52 to 2,896 and from 24 to 2,771 ms. | Indexes on `items.folder_id` and `folders.parent_id`. Give the first two routes a turn, like the others. |
| 10 | The list of items moved to teams is kept for as long as nothing is purged, has no index for the account, and isn't counted in the sync limit. With 200,000 moves, 20 syncs sent 156 MB, counted as 0. It takes about 400,000 small requests first (`vault/space.ts`). | Count it, cap it, and add an index. |
| 11 | The list of signed-in devices has no limit and isn't counted. 14,400 sessions gave answers of 4 MB, and another user's sync went from 22 to 344 ms. | Pages, and count it like a sync. |
| 12 | The extension fills a login into a page someone uploaded to a trusted site, when the site isolates such pages only with a sandbox header. The user has to click Fill there. Tried in real Edge: the page read the password (`fill.ts`). | Also refuse when `self.origin` isn't the site. The same test showed that this tells them apart. |

Finding 9 was reported as Medium by one agent and as Low by another. It is Low here, like the same kind of problem in rounds eight and nine: the delay lasts
seconds, and the trash has to be filled again with thousands of requests each time.

## Noticed, not counted as findings

Not proven, or without a clear attack:

- **Android, vault picker:** a team is listed by its bare name, without "Team:". From code only.
- **Android, search:** once you type, nothing on the screen says which vault is being searched. From code only.
- **Two slow uploads can block key changes from one network.** The design accepts this, but since round nine one account with two sessions is enough. A
  removed colleague kept it up for 76 seconds in the test, 74 tries out of 74.
- **30 refused invites** by any signed-in user use up that network address's invites for an hour. Reproduced.
- **A planted encryption keypair** locks an account that has none. Sign-up has stored one since 2026-11-27, so hardly any account can be in that state. Reproduced.
- **An invalid date from the server** can stop a device's sync until its data is removed. A hostile server can stop syncing anyway. Reproduced.
- **Emptying a team's trash:** items that a member trashes while the admin types the password go too. My vault asks again in that case. From code only.
- **CSV export of a team:** cells that start with a full-width `＝`, `＋`, `－` or `＠` aren't made harmless. Not tried in a spreadsheet program.

## What to do until the fixes are out

- **"The signing key on your account isn't yours"** in the web app: don't save anything in a team before replacing the key, under Settings > Security.
- **"The server said some items moved to a team"** while you moved nothing: don't sign out, empty the trash or re-encrypt. Export My vault first.

## What was fixed

Every fix has a test that failed before it (`tenth-round-*` in `packages/vault-client/test` and `apps/server/test`, `session-tenth-round` in the
apps, `apps/extension/src/tenth-round-fill`).

| # | Fix |
|---|---|
| 1 | A signing key this device didn't open itself never counts as the user's own. A device that had one refuses another one at sign-in too. All three apps warn. |
| 2 | Moving an item to a team is signed. Items the server calls moved, while no team has them, count as unsent and are saved again under a new id. |
| 3 | My vault has the same hourly limit on writes as a team, checked before the work. |
| 4, 5 | An answer that names an id twice is refused. An item's key counts as part of its content. |
| 6 | A removal only names members the server can remove. That also repairs teams that already have made-up members. Such lists aren't refused: that would close the team for everybody else. |
| 7 | The server and the apps refuse a key nobody can encrypt to, and a key change that meets one names the member. |
| 8 | A hold belongs to one session. Joining and leaving wait for it. |
| 9 | Two indexes. Reporting an export and opening a key check take a turn. |
| 10 | Moves are counted, and kept for 30 days and 10,000 for each account at most. An index was added. |
| 11 | Devices come 100 at a time, this one first, and are counted like a sync. |
| 12 | The extension also refuses when the page's own origin isn't the site. |

**Left open, from finding 2:** the server keeps no earlier version of an item. Junk saved over an item is repaired by any device that still has the
item, but when none has, only a database backup helps.

**Before the release:** the server only takes a signed move once an account signs its team changes. Apps up to 0.1.44 don't sign it, so moving an
item to a team fails in them until they are updated. Release the server and the apps together. Migration `0031` builds three indexes; writes wait while it runs.

## Suggested order

This was the order suggested before the fixes were made.

1. **Findings 2, 3 and 9:** the server parts can go live without new apps, except the signature of finding 2. Older apps don't sign that move and would
   have to be updated first, so release those together.
2. **Finding 1:** needs a new web app, extension and Android app.
3. **Findings 4 to 7 and 12,** with the same apps.
4. **Findings 8, 10 and 11.**

## Held up

Tested, and run again by the main session:

- **Ids of other accounts, teams and vaults:** on every item, folder, move, key change and trash route. Nothing opened, nothing changed.
- **31 team calls by 9 kinds of people without the right to them,** such as suspended, removed and demoted ones: the same answer as for an unknown team.
- **Signed team changes:** a signature for another method, address, member, team, content, session or user is refused, and so is the old key.
- **Races:** saves, moves, restores, purges, key changes and removals at once. No mixed keys, no lost rows. There was always an admin left, also with two admins acting
  at the same moment.
- **The account-key change** against eight other actions at the same moment: everything under the new key, or nothing changed. The same when it is cut off at any step.
- **Allowed networks:** 40,000 random pairs of addresses and ranges, and every team route from outside.
- **Encryption:** items swapped between places, weak key settings, repeated nonces, the password generator, `__proto__` in items.
- **Website addresses:** 300,000 odd ones. None matched a site it doesn't open.
- **Three accounts flooding the server with saves:** another user's save wasn't blocked.

## Not covered

- The live server, Cloudflare, a real phone, and the real extension installed in a browser. Finding 12 was tried in Edge with the extension's own fill code in a small test extension; Chrome
  wouldn't load that, and Firefox wasn't tried.
- The Android app was only read, not run.
- Disk use and speed on a real server. All measurements were on a PC with a database in memory.
- That teams already checked with another admin aren't affected by finding 1 comes from reading the code, not from a test.
- Migrations on a database with old data.

## Accepted risks, not checked again

AR-1, the email-wide lock: see [accepted-risks.md](accepted-risks.md).
