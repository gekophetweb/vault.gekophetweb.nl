# Security audit: Vault and Teams

- **Date:** 2026-12-28 (thirteenth round)
- **Code:** `develop` at `f739f69`, the same code as `main` and release 0.1.46, which the live server runs
- **Method:** eight agents audited separate areas in parallel; the main session ran the reproduction of every finding again, with a control, and read the code behind it
- **Status:** all findings are fixed on the branch `feature/security-round-thirteen`, which isn't released yet. The live server and the apps up to 0.1.46 still have them. This repository is public: anyone can read
  this file once it is pushed.

## Summary

| Severity | Count |
|---|---|
| Critical | 0 |
| High | 0 |
| Medium | 7 |
| Low | 17 |

No way was found to take over an account, to get a role in a team, or to get around two-factor. Reading someone else's items took a hostile server (findings 4, 5, 23 and 24), or a user who
moves a password into the wrong team (finding 6).

Findings 1 and 2 matter most: with them, someone with only a stolen session, or a team member, can make the last good copy of a password disappear for good. Both get around the repair of rounds
ten to twelve. Finding 3 lets one user hold up the whole server.

## Medium

### 1. Copies kept after a re-encrypt can't be opened anymore after a lock

- **Where:** `packages/vault-client/src/vault.ts` (`recoverFormer`), `team-space.ts` (`openKeys`)
- **Who:** someone with a stolen session

1. The attacker saves junk over items in an extra vault or a team the user manages, while the user's laptop is off.
2. The user chooses "Re-encrypt vault" in a browser.
3. The laptop signs in and offers its good copies as refused changes. So far this works as round twelve meant it.
4. The laptop locks or restarts.

The kept copies are still sealed under the team's old key, and that key was sealed to the account's old key pair, which is gone. After the lock the list shows the changes without a name and with only
"Discard". The items are gone. Without a lock in between, both items could be saved again. Real server code, for an extra vault and a team.

**Suggested fix:** seal the copy under the current key at once, while the old one is still open.

### 2. Junk in the place of a conflict copy makes the newest password disappear

- **Where:** `packages/vault-client/src/vault.ts` (`queueOverruled`, `forkCopies`)
- **Who:** a team member, someone with a stolen session, or a hostile server

When two devices change the same password, the version that loses stays as a conflict copy. The id of that copy follows from the encrypted item, so whoever can read the encrypted data can work it out. The
attacker puts junk under that id first, and then over the item itself. A phone that missed a few changes repairs the item, and the user changes the password there. The laptop, which has the newest
password, sees that something is stored under the id of its conflict copy and takes it for already kept.

The newest password is gone on every device and isn't in the history. There is no warning and no refused change. Without the junk under that id the copy is kept. Real server code.

**Suggested fix:** open what is there. If it isn't the copy, use another id nobody can guess, as `strayId` already does for items that were moved.

### 3. One user can hold up the whole server with a small request

- **Where:** `apps/server/src/http.ts` (`parseBody`), used by `POST /api/teams/:id/rotate` and `POST /api/account/key-rotation/:id/commit`
- **Who:** any signed-in user, or someone with a stolen session

The server limits the size of a key change, but reads the whole text before it checks how many items are in it or whether the request is signed. A text full of empty items is small and very slow to
read. While that happens nobody else gets an answer.

| Request | How long another user's sync took | Ordinary request |
|---|---|---|
| 3.4 MB, new and empty team | 0.3 to 0.5 s | 0.05 to 0.09 s |
| 3.9 MB, key change of an account | 0.2 to 0.3 s | 0.05 to 0.09 s |
| 20 MB, team with 14 MB of items | 4.4 s | 0.05 s |

A full team may send about 80 MB. Reading such a text took 44 to 48 seconds on its own; it wasn't sent through the server. Someone can do this 60 times an hour with one session and 180 times with an
account, two at once from each network.

**Suggested fix:** check the signature before the text is parsed. That stops a stolen session, but not someone with an own account, so also refuse a text with more items than a team can have before parsing it.

### 4. A new device can be shown an old version of a team after an invite

- **Where:** `packages/vault-client/src/space-list-sync.ts` (`endSelfVouch`), `account.ts` (`acceptInvite`)
- **Who:** a hostile or hacked server, together with a removed member

This gets around the fix for finding 5 of round twelve. That fix makes a new device stop trusting itself when a list turns up with an entry it doesn't know. The hostile server first shows an invite for a team
the user is already in. The user accepts it on the new device, so that entry is known from then on. Then the server sends the list and the team from before the removal.

The team opens as trusted, without a warning. What the user saves goes out under key version 1, which the removed member still has, while the team is at version 2. This worked in 4 of 4 cases.
In the four controls the team stayed closed: two without an invite, and two where the old list also names an extra vault, which the device doesn't know. Tested with the stand-in for the server.

**Suggested fix:** also stop when the list has a check or key from before that moment that the device doesn't have. Tried in the test: all four cases then stay closed.

### 5. A device that was fooled before the update stays trusted, and vouches for new devices

- **Where:** `packages/vault-client/src/space-list-sync.ts` (`load`, `answer`)
- **Who:** a hostile or hacked server, together with a removed member

This too is left over from finding 5 of round twelve. It only concerns devices that were fooled at their first sync with 0.1.45 or older. Updating to 0.1.46 doesn't end it: the device has no note of having vouched for
itself, so it counts as confirmed. It then also confirms the user's new devices, which would have asked otherwise. The team shows as trusted and the removed member can open what is saved in it. With only
0.1.46 the team stays closed. Tested with the stand-in for the server.

**Suggested fix:** ask once more for a device whose cache comes from an older app, and refuse confirmations from apps that don't do so.

### 6. Two teams with the same name look the same, so a password can go to the wrong one

- **Where:** `apps/web/src/components/MoveToTeam.tsx`, `packages/vault-client/src/unsynced.ts` (`vaultLabel`); the extension's popup uses the same label
- **Who:** an admin of any team the user is in

The admin renames their team to the name of another team of the user, such as "Family". In "Move to team…" the user then sees "Team: Family" twice. Nothing says that a team was renamed. The oldest team is
chosen beforehand; in the test that was the attacker's, whose app then read the password. A move can't be undone.

This is at the low end of Medium: it takes an admin, a name they know or guess, and a user who moves something.

**Suggested fix:** where two labels are the same, add something the admin can't choose, such as the date the user joined. Say it when a team is renamed. Choose no team beforehand.

### 7. A few item names freeze a team's list for everyone

- **Where:** `localeCompare` in `apps/extension/src/views.ts`, `apps/web/src/components/ItemList.tsx` and `packages/core/src/folder.ts`; `apps/mobile/src/views.ts` has the same code and wasn't measured
- **Who:** a team member, without a changed app

Sorting names with many combining signs after each other (such as U+0F71) takes four times as long when they are twice as long.

| Where | Names | Time | Ordinary names |
|---|---|---|---|
| Extension | 200 of 500 characters | 22 s | under 0.1 s |
| Extension | 5 of 8,000 characters | 45 s | under 0.1 s |
| Web app, team list | 10 of 2,000 characters | 33 to 47 s | 0.1 s |
| Folders | 30 | 7.8 s | 0.02 s |

It comes back each time the list is opened, until the items are gone, and they are deleted from that same list. The extension shows all vaults by default, so there it affects everything. My vault on the
web stays quick.

**Suggested fix:** compare only the first 200 characters, with at most 4 combining signs in a row. In the agent's trial 1,000 of these names then sort in 0.1 s.

## Low: junk, repair and lost changes

| # | Problem | Suggested fix |
|---|---|---|
| 8 | After a team's key change, a member, a stolen session of one, or a hostile server can put back the encrypted data from before it. Devices that hadn't synced yet see no difference with what they have. Once they lock, the items can't be opened, without a refused change or a notice (0 of 2 left). As soon as a device that synced after the key change comes online, it puts the items back for everyone, and the device that changed the key is always one of those. So they are only lost for good when no such device is left (`vault.ts`, `judgeAll`, `recoverFormer`). | Give rows that only an older key opens to `recoverFormer`, also when their content didn't change. |
| 9 | After four junk saves in an hour a device stops repairing an item and waits for the user. Until then it hides every later change: the laptop keeps showing the old password while the phone has the new one, and "Re-encrypt vault" is refused each time. "Save again" clears it and nothing is lost (`vault.ts`, `sendAgain`). | Drop the waiting copy once the server has a readable save that isn't older. |
| 10 | A team that is missing from the server's list once loses its unsent and refused changes on that device, without a word. An admin who suspends someone and undoes it causes this too, also in good faith (`account.ts`, `dropTeam`). | Keep them with what is remembered of the dropped team, and say so. |
| 11 | One answer from a hostile server with a wrong or missing key version, just after a key change, makes a device drop its newest password without a message. With the right version it stays as a refused change (`vault.ts`, `pull`). | Keep what was replaced until a sync under the same key. |
| 12 | Conflict copies count towards the storage of the member whose app makes them, also after leaving. A member with a changed app raised a colleague's use from 54 KB to 217 KB in four rounds, while that colleague only synced. Filling the whole 256 MB wasn't tried (`vault.ts`, `queueCopy`). | Limit the copies of one item in an hour. |
| 13 | After the trash is emptied its ids can be used again. Junk under an old id makes a device that hadn't synced yet send its own copy again, so passwords that were deleted for good are live again on every device. In a team they then count towards the storage of that member, which gets around fix 12 of round twelve. The attacker needs the old ids (`purge.ts`, `vault/routes.ts`). | Remember emptied ids for a while and refuse them. |
| 14 | A member can fill a large team without it showing, using the room that round twelve keeps for shrunk items. They make each item large and put the same content back. With 1,030 items, 0.7 MB counted as 67 MB: new items were refused, also after removing the member, changing the key and emptying the trash. A key change on day 29 starts the 30 days again. In a smaller team each item takes at most 64 KB. Nothing is lost (`size.ts`, `rotate.ts`, `purge.ts`). | Don't start the 30 days again at a key change, and free the room of a member who is removed. |
| 15 | After "Discard" on a refused change the item still shows the good password, without "Not synced", while the server has junk. Signing out then drops the last good copy without asking (`vault.ts`, `discardRejected`). | Show what the server really has, or keep counting the item as unsent. |
| 16 | A member can replace an item by a row that says it comes from a newer app. The good copy goes without a notice, while the list says it "stays in your vault unchanged". No page has a button to remove the row (`vault.ts`, `ItemList.tsx`, `item-editor.tsx`). | Give a notice, and offer "Move to trash". |
| 17 | Items that 0.1.44 kept after a thief moved them to another team are dropped without a word after the update, at the first full sync. From 0.1.45 they stay (`vault.ts`, loading the cache). | Keep live items that disappear without having been in the trash, and ask. |

## Low: server and sign-in

| # | Problem | Suggested fix |
|---|---|---|
| 18 | The server takes a session id in capitals and small letters, but counts each spelling as a session of its own. With one stolen session someone gets every limit per session again and again: 54 wrong master passwords were looked at, where the session should have ended after 10, and the owner got no mail. The limits for each account and network still hold, and signing the session out still works. This undoes findings 5 and 10 of round seven and the later limits for each session (`auth/routes.ts`, `/refresh`; `auth/middleware.ts`). | Turn the id into small letters in both places. |

## Low: apps

| # | Problem | Suggested fix |
|---|---|---|
| 19 | "Move to team…" doesn't say "Someone you removed from this team is a member now" when that team also has another error. Fix 15 of round twelve missed this dialog (`MoveToTeam.tsx`). The team's state was a stand-in. | Show `teamWarnings()` there too. |
| 20 | A hostile server can put its own text, with a link, in the extension's error message through the status line of its answer. In the answer itself the link is removed (`api-client/src/client.ts`, `handlers.ts`). | Show only the status number. |
| 21 | A KeePass file of 2.3 MB freezes the import page: 14 s, against 0.3 s for an ordinary one. The user has to import it (`keepass-xml.ts`). | Look up the folder once instead of for each item. |
| 22 | One address of 20,000 characters freezes the item's page on Android: 6.2 s, measured in Node and not on a phone (`web-url.ts`). | Refuse a host name of more than 253 characters first. |

## Low: teams

| # | Problem | Suggested fix |
|---|---|---|
| 23 | An admin with a changed app, together with a hostile server, still gets the new team key after being removed. This gets around fix 14 of round twelve: a check of the safety number with that same admin makes the device forget whose keys they had replaced. The check does say that this isn't the admin the user checked with before. The removal then succeeds without an error, in 3 of 3 orders; the three controls stop and ask for a new check (`account.ts`, `checkAgain`; `roster-trust.ts`, `rootAt`). Tested with the stand-in for the server. | Keep the lists read before the check. Tried in the test: every order then stops. |
| 24 | The app also stays silent when it knows whose keys a removed admin replaced, but another device or another admin did the removal. That admin keeps getting new keys (`account.ts`, `keysPutBy`). Also needs a hostile server, and was tested with the stand-in. | Check for this at every key change, on every device that has the note. |

## Noticed, not counted as findings

- **After "Save again" following a key change,** another device can turn it back. Both passwords stay, and one of the devices says so. Reproduced.
- **Signing out right after a key change,** before the first sync, doesn't ask about copies that still have to be compared. Reproduced with the stand-in.
- **The question at "Discard"** shows the item's whole name, and a team member can choose that. With line breaks it can push the real warning down. Reproduced; not looked at in a real dialog.
- **The list of refused changes in the popup** shows 20 rows. One team can fill them all, so those of another team only show as a number. Reproduced with stand-in teams.
- **"Delete what this device kept from before"** in the popup stays ticked, visibly, when the server address is changed. Reproduced.
- **A signed team request can be sent again** for as long as the session's token lasts, 15 minutes. Only the server sees the whole request. Reproduced.
- **The activity log** uses the time at which a change started, so one that had to wait can appear below newer ones. From code only.
- **Cleaned server messages** still show addresses such as `evil.co` and `evil.zip`, and invisible characters. Reproduced.
- **An item with 3,900 addresses** opens but can't be saved until about half are removed. 1,000 items with 500 addresses each take the extension 2.1 seconds to match. Reproduced.
- **`.dockerignore`** has no `*.dump`, so a database dump in the checkout ends up in the build cache. From reading only.
- **The daily cleanup of kept room** has no index, and moving an item to a team doesn't check the storage it takes on the personal side. From code only.

## The fixes

Each finding got a test that failed before the fix.

| # | Fix |
|---|---|
| 1 | A copy this device keeps is put under the newest key at once, so it still opens after a lock. |
| 2 | A conflict copy is only counted as saved when the server's row opens and holds the same password; with junk there, it gets another id. |
| 3 | The server refuses a request with far more values than any app sends, before it reads them, and checks the signature first. The worst request it still takes was read in 25 ms at most, usually under 10. |
| 4, 5 | A device stops trusting itself when the vault list knows something older than that device does. An answer from an app without this fix no longer counts. |
| 6 | Teams and vaults of the same name show since when you have them. A new name is told for 7 days. "Move to team…" has nothing chosen beforehand when there is more than one. |
| 7 | Names are compared by their first 200 characters, with at most four accents on one letter. |
| 8 | A row that only an older key opens goes through the same check as one that changed. An older save put back this way doesn't take the place of a newer one either. |
| 9 | The waiting copy goes once the server has a readable save that isn't older. |
| 10 | Unsent and refused changes of a team that drops off the list stay on the device, which says so. They are there again when the team is back. Leaving a team yourself still removes them. |
| 11 | What was replaced is kept until a sync under the same key. |
| 12 | After three copies of one item in an hour, further ones wait for the user. |
| 13 | The server remembers the ids of items that were deleted for good for 180 days, at most 50,000 for each vault or team, and refuses them. |
| 14 | The 30 days count from the moment the item got smaller. The room goes at once when the member who made the item big and small again is removed. |
| 15 | After "Discard" the item shows what the server has. |
| 16 | A notice says that the item was replaced. The web app has "Move to trash" and "Restore" for an item it can't open; the extension and Android don't list those items. |
| 17 | Live items that disappear without having been in the trash are kept, and the app asks. |
| 18 | The session id is turned into small letters. |
| 19 | "Move to team…" shows everything the team's page warns about. |
| 20 | Only the status number is shown. |
| 21 | The folder is looked up once. |
| 22 | Host names over 253 characters are refused first. |
| 23 | The lists read before a check are kept after it. |
| 24 | Every device that has the note checks at every key change, whoever does the removal, and the team shows a warning. |

**What the fixes don't do:** they work once the apps are updated too. A phone that already took an old team key before the update stays as it was. A new device is only confirmed by a device with the
updated app, or with "I have no other device".

**Checked after the fixes:** the reproductions of findings 1, 2, 3, 8, 9, 13 and 14 against the real server no longer work. In random runs with an attacker, 4,805 with a team and 2,169 with My vault, no
password was lost. A first series of the team runs still lost 10: an older save, put back after a key change, took the place of a newer one on a device that hadn't synced since. That is fixed too, with a test.
The tests in a real browser (`e2e`) weren't run.

## What to do until the fixes are out

- **After a stolen session:** first unlock Vault on every device that still has your items, and let it sync. Only then change the password or re-encrypt. If another device shows refused changes after that,
  save them **before** it locks or restarts.
- **After a team's key change:** keep using the device that changed the key. If items can't be opened elsewhere, let that device sync before anyone deletes them.
- **"Move to team…":** look at the team's name twice. If two teams have the same name, ask which one is which first.
- **An invite for a team you are already in:** don't accept it.
- **After removing an admin you don't trust, on a server you don't trust:** make a new team and check everyone's safety number there.

## Suggested order

1. Finding 18: a small change, and it restores the limits of several earlier rounds.
2. Findings 1 and 2, and 8 with them: they lose passwords.
3. Finding 3: one user can hold up everybody.
4. Findings 4 and 5, then 23 and 24: trust in teams.
5. Findings 6 and 7, and then the rest.

## Held up

- **Without an attacker nothing was lost:** 3,008 random runs with one vault and 381 with a whole account, and 109 more in the main session. With an attacker 26 of 14,161 runs failed; 25 of those are findings 1,
  2, 8 and 11, and one is documented behaviour.
- **Roles in teams:** 1,381 calls by people without the right to them, and 1,500 by a real member with ids of three vaults mixed together. Nothing changed or leaked, and the answers and their timing were the same as for a team
  that doesn't exist.
- **Many actions at once:** 350 batches of eight team actions, with 12 rules checked after each one, and 30 account deletions. No team without an admin. Only 17 key changes got through in these batches.
- **Signed team changes:** all 15 kinds refuse a request without a signature, or with the signature of another session, member or text.
- **Allowed networks:** 32 routes with 12 kinds of headers from outside: all refused. 60,000 ranges and 15,000 host names gave the right answer.
- **A hostile server against devices that know the team:** 216 random runs by the agent and 8 by the main session. No key leaked, and every wrong state gave a warning or a closed team. Joining and checking happened little in these runs.
- **Sign-in:** reused and guessed refresh tokens, changes of password, recovery key and account key at once, and forged proxy headers.
- **Encryption:** the same results as Node in about 2,500 cases, 8,464 wrong combinations of place refused, and 3,150 weak keys and signatures refused.
- **Website addresses:** 1.2 million pairs. None matched another site.
- **The extension:** the files in the repository and in the store zips are the same as a fresh build. 504 messages from the wrong sender refused. Nothing readable in its storage. In headless Chrome and Edge it filled in only
  the normal form out of 12 kinds of pages.
- **Old and new app versions together:** 18 random runs. Only what 0.1.45 already did wrong was lost.
- **Secrets in the repository's history:** none found in 797 commits, with 7 patterns.
- **The existing tests:** 785 on the server, 879, 470 and 61 in the packages, 396 in the extension, 509 in the web app, 628 in the Android app. All pass. Three failed at first while other programs kept the PC busy, and passed twice
  when it was quiet. `static.test.ts` can't run on Windows; its 12 tests ran in Linux with a small stand-in for Vitest.

## Not covered

- The live server, Cloudflare, real DNS, a real phone, the built APK and the real extension installed in a browser.
- Native Android code was only read. So were `update.sh`, the backup, restoring and the build of the image.
- Findings 4, 5, 6, 11, 15, 16, 19, 23 and 24 were reproduced with the tests' stand-in for the server, not with the real one. So was the part of finding 10 where the server leaves a team out.
- Known problems in dependencies: no outside service was asked.
- Several teams held for a key change at once, several tabs, and the browser's back button.
- All times were measured on this PC, often while other programs were using it.

## Accepted risks, not checked again

AR-1, the email-wide lock: see [accepted-risks.md](accepted-risks.md).
