# Security audit: Vault and Teams

- **Date:** 2026-12-29 (fifteenth round)
- **Code:** `develop` at `44495d8`, release 0.1.48
- **Method:** eight agents audited separate areas in parallel; the main session ran the reproduction of every finding again, with a control, and read the code behind it
- **Status:** all findings are fixed on the branch `feature/security-round-fifteen`, which isn't released yet. A server or app that runs 0.1.48 or older has these problems until it is updated. This repository is public: anyone can read this file once it is pushed, so push it together with the fixes.

## Summary

| Severity | Count |
|---|---|
| Critical | 0 |
| High | 0 |
| Medium | 5 |
| Low | 17 |

No way was found to take over an account, to get a role in a team, to get around two-factor, or to read a vault with only a stolen session. Reading someone else's items took a hostile server together with a removed
member or someone who has the old account key (findings 2, 3 and 8).

Finding 1 matters most on your own server: it loses a password you just changed. Finding 5 matters at the next major version of PostgreSQL. Most of the others are ways around fixes of rounds twelve to fourteen.

## Medium

### 1. Junk hides a new password that was refused, and "Save again" destroys it

- **Where:** `packages/vault-client/src/vault.ts` (`sendAgain`, `refused`, `clearRejected`)
- **Who:** someone with a stolen session
- **Gets around:** fixes 8 and 10 of round twelve

1. The thief fills My vault.
2. The user changes a password. The server refuses it ("quota exceeded"), and it stays on the device.
3. The thief saves junk over that item once, and fills the room that frees up.
4. The laptop syncs. It sends its old copy to repair the item, and that is refused as well.

The item now has two refused saves, but the app shows them as one: the old password, under the same message.

| | Shown after the sync | After "Save again" | After "Discard" |
|---|---|---|---|
| No junk (control) | new password | new password stays | old password |
| One junk save | **old password** | **new one is gone** | nothing is left |

Real server code and the real client; most of the filling was done directly in the database. In a team four junk saves in an hour do the same (stand-in for the server).

**Suggested fix:** never put a held copy over the user's own refused save of that item, but keep it as a conflict copy. Show, save and discard each refused save separately.

### 2. "Re-encrypt vault" on a new device leaves an extra vault on a key the thief has

- **Where:** `packages/vault-client/src/account.ts` (`forgetHeldKeys`), `packages/core/src/space-list.ts` (`markVaultRekeys`)
- **Who:** a hostile or hacked server, together with someone who has the old account key
- **Gets around:** the fix of 2026-12-22 for a newer vault key that the server hides (fourth round)

1. The server shows the new phone an older vault list, or no list and no vault at all.
2. The user re-encrypts there. The new list only marks the vault keys the phone was shown as known to someone else.
3. The server answers each upload of the list with "changed meanwhile", until its version is higher than the laptop's.
4. The laptop signs in, accepts that list, and saves in the extra vault under the old vault key.

The thief read the new item in 4 of 4 variants. The laptop showed no warning, and counted as confirmed.

**Controls:** 4 of 4 stayed closed to the thief: three with the newest list, and one with the change made on the laptop itself. Tested with the stand-in for the server.

**Suggested fix:** let every device mark the vault keys it held before the change as known. With that added in the test, the variant with the older list no longer leaked. Also refuse the change on a device that isn't confirmed.

### 3. A key change under way opens a team again that was just closed

- **Where:** `packages/vault-client/src/account.ts` (`applyRotation`)
- **Who:** a hostile or hacked server, together with a removed member. The victim is the founder of the team, on one new device.
- **Gets around:** fix 1 of round fourteen

1. The new device is shown nothing and trusts itself.
2. It is shown the team from before the removal, which asks for a key change, and starts one. The removed member gets the new key too.
3. The server holds back its answer and first sends the old list. The team closes.
4. The server sends the answer. The key goes back in, and the team opens.

The removed member read what was saved after that, also after a restart. The team doesn't show the "unverified" mark. The device does still say that it isn't confirmed.

**Control:** with the answers in order the team stays closed: nothing written, nothing read. The old list was also sent in the middle of every request of six actions; only the key change was affected. Tested with the stand-in for the server.

**Suggested fix:** drop the result of a key change when the team's keys were forgotten since it started.

### 4. Long names freeze a team's list in the browser

- **Where:** `apps/web/src/components/ItemList.tsx`, `apps/web/src/components/FolderTree.tsx`, `apps/extension/entrypoints/popup/components/FolderTree.tsx`
- **Who:** any team member who can save
- **Gets around:** finding 7 of round thirteen and finding 12 of round fourteen. Those made comparing names and reading addresses fast, not drawing them.

The member saves items with names of 41,600 bytes that mix several scripts, or folders with names of 2,880 bytes. The browser's text layout is the slow part.

| | Ordinary names | Attack |
|---|---|---|
| Open a team with 100 items | 0.14 s | 14 s |
| Back to the list after a search, 100 items | 0.05 s | 13 s |
| "Move to team…" with 1,000 folders | 0.14 s | 7.4 s |
| Open the extension's popup with 1,000 folders | 0.5 s | 8.7 s |

Measured in real headless Chrome with the real components and the stand-in for the server. With 300 items an agent measured 39 s, once. Names of about 480 characters take 0.4 s.

**Suggested fix:** cut item, user and folder names at about 150 characters wherever they are drawn. The popup already does that for items.

### 5. A PostgreSQL upgrade that was cut off counts as done, and the vault starts empty

- **Where:** `docker/pg-upgrade.sh`
- **Who:** nobody. The server restarts, or the connection drops, during the upgrade.

1. The upgrade is cut off while it restores the data.
2. `docs/deploy.md` says to run it again. The script says "already has PostgreSQL 19 data; nothing to do" and ends without an error.
3. The stack starts and is healthy.

| 200 users, 60,000 items, from 17 to 19 | Users and items after it | The server |
|---|---|---|
| Nothing goes wrong (control) | 200 and 60,000 | healthy |
| Cut off half a second into the restore | **0 and 0** | **healthy** |

When it is cut off later, all rows are there but keys and indexes are missing (43 of 60 keys, measured by an agent). The old data isn't lost: it stays on the volume in `17/docker`. What users save after the restart is
lost once the upgrade is done again. A full dump also stays on the volume. Real PostgreSQL 17 and 19, and this commit's server.

This is at the low end of Medium: it only happens at a new major version, and only when that is cut off.

**Suggested fix:** build the new cluster in a folder with another name, and rename it only after the counts match. Clear what an earlier run left at the start.

## Low: lost changes

| # | Problem | Suggested fix |
|---|---|---|
| 6 | An edit that still waits can wipe a later save the device already had. A browser saves P2 and signs out; the laptop gets P2 just as the user saves P1, and then loses the network; a thief with a stolen session saves junk over the item. After that only P1 is left, and the notice doesn't say that a password was lost. Without junk both stay. Real server code. Without an attacker it also happens when the server is restored from a backup (stand-in). Gets around fixes 2 and 3 of round twelve and fix 8 of round fourteen (`vault.ts`, `sendAgain`, `recoverFormer`). | Compare the edit with the copy the device holds before moving it to another revision, and keep that copy as a conflict copy. |
| 7 | After "Re-encrypt vault" twice the last good copy can disappear without a message. Junk is saved while the laptop is off, and the laptop locks during its first sync between the two changes. Nobody can time that. 0 items and no warning, against a refused change in both controls. Real server code. Gets around fix 9 of round twelve and fix 8 of round fourteen (`key-change.ts`, `formerItems`). | Keep both copies, or the later one that opens. |

## Low: trust in teams

| # | Problem | Suggested fix |
|---|---|---|
| 8 | A new device whose clock is put back between its first sync and the moment a team appears keeps an old version of that team open. It needs a hostile server and a removed member, who then reads new items; they can't cause the clock change. 3 of 3, and both controls stay closed. Gets around fix 1 of round fourteen. Stand-in (`account.ts`, `forgetTakenOnTrust`). | Don't compare times: drop every team that wasn't made or joined on the device. |
| 9 | An admin can write a date into a team's name. The real date comes last, so in a narrow window the closed box shows `Team: Family (since 2026-03-01)····` and cuts the real one off. The opened list and the wide dialog show both. The sidebar and the extension's switcher also cut the date of honest names. Gets around fix 4 of round fourteen (`shown-name.ts`). | Put the date before the name. |
| 10 | An admin can change what the "This team was called …" notice says. An old name with a closing quote adds a sentence such as "It is the same team, so there is nothing to check". One that starts with a direction sign makes the rest read backwards. One made only of signs that don't show gives no notice. For a user with one team, a name of 2,700 characters pushes the warning far below the screen. Gets around finding 6 of round thirteen and fix 5 of round fourteen (`team-warning.ts`, `shown-name.ts`). | Clean and cut every team name that is shown, also without a date, and take quotes out of the old name. |

## Low: storage of a team

| # | Problem | Suggested fix |
|---|---|---|
| 11 | What someone who left had made bigger keeps no room for a good copy, however long ago they saved it. The 30 days count from a date that the trash, a restore and every key change set again. A member can put each item in the trash and back, save junk over it and fill the room: 0 of 10 good copies could go back, against 10 of 10. In a full team the key change that removes this member is then refused too, if it puts the good copies back. Two agents found this separately. Gets around fix 9 of round fourteen (`vault/routes.ts`, `rotate.ts`, `size.ts`). | Keep a date of the last change of the content, and use only that. |
| 12 | An admin with a changed app can use up someone's storage for good, also after that person left. Each key change may make an item 64 characters longer at the cost of whoever saved it. 50 key changes took 40 items from 20 KB to 148 KB; with 65 characters the admin pays. By calculation 64 MiB takes about 6 hours (`rotate.ts`, `ROTATE_ITEM_SLACK`). | Allow no growth, or charge all of it to the admin. |
| 13 | Junk of a removed member still keeps a team full for 30 days when that member had made the items, also when colleagues saved them since. 10 items of together 5 KB counted as 653 KB; 1,028 of them fill a team. Gets around fix 11 of round fourteen (`size.ts`, `roomAfter`). | Also note the size when someone else saves an item that has no note yet. |
| 14 | A thief who copied the session of the owner's own device can push the newest vault list out of the history, on a day with at least four other changes. A vault made that day stays closed on a new device until it is accepted by hand. No item is lost. Gets around fix 16 of round twelve (`space-lists.ts`). | Keep more lists a day; they are small. |

All four ran on the real server code. Large teams were partly filled directly in the database.

## Low: sign-in

| # | Problem | Suggested fix |
|---|---|---|
| 15 | Someone who signs in with a stolen master password chooses the device name, and that goes into the "New sign-in" mail. They can put a link in the real mail, or a text that the mail server refuses. Then no mail arrives, and as the network now counts as known, later sign-ins there don't send one either. The activity log and the list of devices still show it. The mail server that refused was a stand-in; a real one wasn't tried (`auth/routes.ts`, `notifyNewSignIn`). | Leave the client's text out of the mail, and send the mail again when it failed. |
| 16 | Someone on the owner's own network can see with six tries that an address has an account and that its owner just signed in: four wrong tries, the owner signs in, two more. It says nothing about the password or the vault. This is close to AR-1, which takes at least 50 tries from about ten networks, but takes clearly less (`lockout.ts`, `clearAttempts`). | Don't start the shared counters over at a sign-in, or accept it with AR-1. |

## Low: apps and imports

| # | Problem | Suggested fix |
|---|---|---|
| 17 | A team member with a changed app can make each unlock slow for the whole team, with items that hold 16,000 invalid fields. 100 items took 4.9 s against 0.45 s, and 300 took 13.6 s against 1.4 s. By calculation a team with 1,000 takes about 45 s. A hostile server can do the same with one answer: 1 MB took 7 s and 1 GB of memory (`item.ts`, `decodePayload`; `api-client/src/client.ts`). | Check the length of lists before the schema does. |
| 18 | A CSV of more than 10,001 rows can lose its last logins without an error, when some of its rows are skipped. 99 of 9,999 logins were missing, in all four formats. No attacker needed (`import/csv.ts`). | Refuse the file when it has more rows than were read. |
| 19 | The check of a new master password accepts passwords that are tried first: 8 of 8, such as `password1` and `qwertyuiop`. `password1234` counts as "strong". It matters when someone has the database (`strength.ts`). | Refuse common passwords, repeats and keyboard rows with a small list. |
| 20 | An import file of 4.9 MB with only empty entries freezes the import page: 35 s for Aegis and 31 s for 2FAS, against about half a second. The user has to import it. An agent saw the same with a small 1Password file (`import/util.ts`). | Count every entry, and stop after a number of warnings. |

## Low: updating and backup

| # | Problem | Suggested fix |
|---|---|---|
| 21 | Someone who can push to GitHub, without the release key, can still hold back updates without a trace: they delete the newest release tag before the daily run. With an unsigned tag such as `1.0.4`, an invisible character and `9` on the old release, a weekly rebuild also passes on "1.0.49" as the version to show, while 1.0.48 runs. Gets around fix 13 of round fourteen, and its advice to look at the version in the web app (`docker/update.sh`). | Only show the name of a tag whose signature was checked, and give an error when a signed tag that was seen before is gone. |
| 22 | On a full disk the weekly backup is cut short, is called "kept", and pushes out a good one. After two such Sundays both weekly copies couldn't be read, while the health check said healthy (the test keeps 2; with the default of 8 it takes eight Sundays). The daily dumps stay good. The restore steps in `docs/deploy.md` drop the database before they notice: 4,500 rows became 0 (`backup.sh`). | Stop when the copy fails, and read the whole dump before the database is dropped. |

## Noticed, not counted as findings

- **An operator whose role is taken away** can still finish a request that is under way. The next one is refused. Reproduced.
- **After a key change, a new device** that signs in with only the password can be served the account from before it, and then saves in My vault under the old key. Reproduced with the stand-in. The design says that no app can rule out an old state on a new device, but doesn't name this effect.
- **Answers to refused saves** don't count towards what a session may fetch: 400 of them returned 26 MB with the limit used up. Reproduced.
- **A deleted id** can be used again after 50,000 newer ones. Reproduced, with ids put directly in the database.
- **With three refused restores over two key changes,** a team keeps the older copy of an item. Reproduced by an agent with the stand-in.
- **A folder name** that is lost to junk and a key change gives no notice. Reproduced by an agent with the stand-in.
- **An address of 9,000 characters** at sign-up gives an error 500, and one of 2,000 is accepted. Reproduced.
- **Some CSV passwords with a comma** outside quotes are cut without a warning. Reproduced by an agent.
- **An unsigned tag on new code** also stops a weekly rebuild. `docs/deploy.md` says it doesn't. It does give an error. Reproduced by an agent.
- **Two updates started at the same moment** both ran in 1 of 20 tries. Reproduced by an agent.
- **Starting the stack during `pg-upgrade.sh`** runs two PostgreSQL servers on one folder. One run, no damage seen. Reproduced by an agent.
- **Still open from round twelve:** the extension keeps the email address and user id after sign-out. Reproduced by an agent.

## The fixes

Each finding got a test that failed before the fix.

| # | Fix |
|---|---|
| 1 | A copy that a device puts back never goes over a password the user changed and the server refused. The app shows the new password, and "Save again" sends it. "Discard" only drops what was shown. |
| 2 | Each device marks the vault keys it held before a change of the account key as known to someone else, whatever the list says. "Re-encrypt vault" is refused on a device that neither another device nor the user has confirmed. |
| 3 | The result of a key change is dropped when the team's keys were dropped since it started. |
| 4 | Names of items, users and folders are cut at 150 characters in lists, menus and pickers, in all apps. |
| 5 | The new cluster is made under another name. It gets its real one after the counts match and it was shut down properly. The next run clears what a run that was cut off left. When an older version of the script left new data next to the old, it stops and says what to check. |
| 6 | An edit is compared with the copy the device holds. If it wasn't made on that copy, the copy stays as an item next to it. |
| 7 | The two kept copies are compared. The first one stays, unless the later one was made on it. |
| 8 | With each team key the device notes whether it took it on trust, so the clock no longer matters. |
| 9 | The date comes before the name. |
| 10 | Every team name that is shown is cleaned and cut, also without a date. Quotes in the old name become single ones. A name that shows nothing gets a sentence of its own. |
| 11 | Each item keeps the date its content last changed. The trash, a restore and a key change don't touch it. What stood for 30 days belongs to the team, whoever made it. |
| 12 | A key change may make nothing bigger for free: all of it counts for the admin. |
| 13 | The size is noted the first time someone else saves the item. |
| 14 | A session keeps up to 60 lists a day instead of 4, together at most 128 KB. |
| 15 | The mail names the kind of app, and nothing the device wrote itself. A mail that couldn't be sent goes out at the next sign-in from that network. |
| 16 | A sign-in no longer starts the counts over that the owner shares with others on the same network. |
| 17 | Lists are read up to the first wrong entry, before the full check. |
| 18 | A file with more rows than an import can hold is refused. Blank lines don't count as rows. |
| 19 | Common words, keyboard rows, repeats and years count for very little, and the app says why a password is weak. |
| 20 | An import stops with an error after 20,000 entries it can't use. |
| 21 | The version shown is a tag with a valid signature, and otherwise the commit. A signed release that was seen before and is gone is an error (`.git/vault-release`). |
| 22 | The weekly copy is compared with the dump. If it fails, the older ones stay, the health check says so, and the next day's dump is tried. The restore steps read the whole dump before the database is dropped. |

`pg-upgrade.sh` and `backup.sh` had no tests. They have them now, `docker/pg-upgrade-test.sh` and `docker/backup-test.sh`, and CI runs them from the next push on.

**What the fixes don't do:**

- Those in the apps work once the apps are updated too.
- **2:** on a new device that is the user's only one, they have to confirm it themselves ("I have no other device") before they can re-encrypt.
- **8:** a new device whose clock runs behind when it first trusts itself doesn't notice an older list. The design names this limit.
- **11:** the server doesn't know when the content of existing items last changed, and takes the last change of any kind. So the old problem can go on for up to 30 days after the update.
- **13:** big items that someone made before a colleague first saved them keep their room. Deleting them and emptying the trash frees it.
- **14:** a thief with a copy of the session now has to write about 60 lists on that day.
- **16:** the owner's own mistakes now count for 24 hours, also after a sign-in. The fifth one in that time, and each one after it, locks that network for a minute or longer. AR-1 is as it was.
- **18:** a file with about three times as many blank lines as rows is refused.
- **19:** it is a short list, and existing master passwords aren't checked again.
- **21:** a release that is removed before the server ever saw it goes unnoticed.

**Checked after the fixes:**

- The attacks of all 22 findings were run again on the fixed code, and no longer work.
- **Found on the way:** with a mail server that doesn't answer, a sign-in from a new network took 30 s. With fix 15 that would have been every sign-in there. It is 3 s at most now, and the mail goes out later.
- **Also gone,** from the points under "Noticed": the stack can no longer start on the volume while `pg-upgrade.sh` runs. The upgrade may then stop with an error, with the old data as it was.
- **Lost passwords:** 20,512 random runs with a thief. Nothing was lost. In 5,969 more, a team device could get new items before the new key, and 2 of those lost one. From reading, the apps fetch the key first.
- **A hostile server:** 784 random runs, and 2,129 with changes of the account key. Nothing was saved under a key of a removed member without a warning.
- **Storage room:** 16 random runs against a simple model. Nine mistakes put in on purpose were all found, three of them only after tests were added.
- **Migration 0035** ran on 100,000 items in 6 s, and kept every date.
- **`pg-upgrade.sh` and `backup.sh`:** the new tests pass on Windows and on Linux, with real databases that were cut off halfway and a real full disk. **`update.sh`:** all its tests on both, with a stand-in for Docker.
- **All tests:** 835 on the server, 1,054, 543 and 63 in the packages, 401 in the extension, 529 in the web app and 641 in the Android app. All pass. So do the 12 of `static.test.ts`, in Linux. In the last run 13 tests in `vault-client` went over their time limit of 5 s while other tests ran next to them, and passed when run alone.
- **In a real browser** (`e2e`, with the production image): 6 of 6 pass.

## What to do until everything is updated

- **"Quota exceeded" on a password you just changed:** copy the new password somewhere safe before you choose "Save again" or "Discard".
- **After a stolen session:** first let every device that has your items sync. Then re-encrypt once, and leave each device open until it has synced.
- **On a server you don't trust:** re-encrypt only on a device you have used for a long time, not on a new one.
- **Upgrading PostgreSQL to a new major version:** make a backup first, and run the script in `tmux` or `screen`. If it was cut off, don't start the stack. Look on the volume for a folder of the new version, and remove it only when you are sure the old one is there.
- **Before restoring a backup:** check the dump with `pg_restore -f /dev/null <file>`.
- **After each release:** compare the commit in `.git/vault-deployed` on the server with the release you made, and don't only look at the version in the web app.
- **Importing a large CSV:** compare the number of logins before you delete the old password manager's data.

## Suggested order

1. Finding 1, with 6 and 7: they lose passwords.
2. Finding 5, with 22: small changes, and they protect the whole database.
3. Findings 2, 3 and 8: trust on a hostile server.
4. Findings 4, 9, 10 and 17: what a team member or admin can do to colleagues.
5. Findings 11 to 14 together, then 21, 15, 18 and the rest.

## Held up

The numbers are the agents' own, except where it says that the main session ran it too.

- **Sign-in and accounts:** 480 requests with wrong tokens, none let in. 124 random batches of actions at once broke no rule; with a guard taken out they did. A two-factor code sent to five places at once worked once, in 12 of 12 rounds (main session too).
- **Roles in teams:** about 700 calls on 35 routes by people without the right to them, and 36 with ids of two teams mixed. All refused, nothing changed.
- **Signed team changes:** 240 wrong signatures on 15 kinds of change, all refused.
- **Allowed networks:** 135 calls from outside with forged headers, all refused.
- **Many team actions at once:** 93 batches with 107 key changes. No rule broken; two guards taken out were both noticed.
- **A hostile server:** 1,126 random runs, and 558 with changes of the account key. Nothing saved under a removed member's key. These runs didn't find findings 2 and 3 by
  themselves. With clocks that jump, 3 of 26 runs failed: one is finding 8, one is a limit the design names, and one wasn't read.
- **Lost passwords:** 3,628 random runs with a thief. Eight failed: three are finding 1, one is finding 7, one wasn't traced, and three
  are a device that gets a team's new items before its new key. From reading, the apps fetch the key first.
- **Storage room:** 9 random runs of 110 steps against a simple model. Nothing outside findings 12 and 13.
- **Syncing while others write:** about 3,050 syncs next to 1,000 other writes. No row missed, repeated or from elsewhere.
- **Encryption:** the same results as Node in 12 kinds of operation, 300 cases each. 2,652 wrong combinations of place refused.
- **Website addresses:** 19 million comparisons. None matched another site.
- **The extension:** a fresh build is the same as the committed one, byte for byte. In a real browser it filled nothing on another site, in a frame, or on a page that had changed. Nothing readable in storage after a lock.
- **The web app:** no trace of an item in memory, page or storage after a lock. 16 odd addresses on 13 pages: no code ran.
- **Two teams on a real screen:** in a wide window both dates can be read. Round fourteen hadn't looked at this.
- **The Android app:** no findings. 900 random runs of locks, clock changes and restarts, 30 links from outside, and all 15 APKs have the same signature.
- **`update.sh`:** cut off at 86 places, and the next run finished every time. 7 forged tags and 24 odd tag names installed nothing.
- **Secrets in the repository's history:** none found in 825 commits, with 12 patterns.
- **The existing tests (main session):** 821 on the server, 996, 487 and 62 in the packages, 400 in the extension, 523 in the web app and 638 in the Android app. All pass. Eleven on the server failed at first: the test database stopped, most likely because it had been
  given too little room, and some ran out of time on the busy PC. They all passed when run again. The 12 tests of `static.test.ts` ran in Linux with a small stand-in for Vitest.

## Not covered

- The live server, Cloudflare, real DNS, a real mail server and a real phone.
- The tests in a real browser (`e2e`) and a real build of the images weren't run during the audit. They were after the fixes.
- Findings 2, 3 and 8 were only reproduced with the stand-in for the server. So were part of 1 and 6.
- Rejoined teams, and moves between vaults and teams, in the random runs.
- Firefox, and fonts on macOS, Linux and Android, for finding 4.
- Known problems in dependencies: no outside service was asked.

## Accepted risks, not checked again

AR-1, the email-wide lock: see [accepted-risks.md](accepted-risks.md). Finding 16 is close to it, and says why it is counted.
