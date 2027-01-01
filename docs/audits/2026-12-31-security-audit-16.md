# Security audit: Vault and Teams

- **Date:** 2026-12-31 and 2027-01-01 (sixteenth round)
- **Code:** `develop` at `2afc2ed`, with all fixes of round fifteen (not released yet)
- **Method:** eight agents audited separate areas in parallel; the main session ran the reproduction of every finding again, with a control, and read the code behind it
- **Status:** all findings are fixed in `develop`, which isn't released yet, except one half of finding 13, which the owner accepted on 2027-01-01 ([AR-2](accepted-risks.md)). A server or app that runs 0.1.48 or older has these problems until it is updated. This repository is public: anyone can read this file once it is pushed.

## Summary

| Severity | Count |
|---|---|
| Critical | 0 |
| High | 0 |
| Medium | 5 |
| Low | 16 |

No way was found to take over an account, to get a role in a team, to get around two-factor, or to read a vault with only a stolen session. Reading someone else's items took a hostile server together with a removed member or someone who has the old account key (findings 3 and 10).

Finding 1 matters most on your own server: restoring a backup after an attack can lose the passwords the attacker put in the trash. Finding 2 lets one account stop a small server.

## Medium

### 1. After a restore from a backup, what was in the trash is gone from every device, also when a thief put it there

- **Where:** `packages/vault-client/src/vault.ts` (`requeueAfterRollback`)
- **Who:** someone with a stolen session, when the server is restored afterwards. That is a natural answer to such an attack.
- **Gets around:** the repair of trashed junk of round eleven, which a restore doesn't use

1. A password is changed during the day. Last night's backup has the old one.
2. A thief puts the item in the trash. That takes no password.
3. The server is restored from last night's backup, as `docs/deploy.md` describes.
4. The devices sync. They send back what the backup lost, but skip everything in the trash.

| | New password on laptop, phone and a new device |
|---|---|
| Trashed by the thief, restored | **no, no, no** |
| Not trashed, restored (control) | yes, yes, yes |
| Trashed, not restored (control) | yes, yes, yes (in the trash) |

- The devices do say that an older version is back. An item that is newer than the backup disappears without any message.
- `docs/deploy.md` promises that devices send back what the backup lost, and doesn't name the trash as an exception.
- Real server code and the real client. The restore was done in SQL, not with `pg_restore`.

**Suggested fix:** send items in the trash again too, and then put them back in the trash. Until then, name the exception in `docs/deploy.md`.

### 2. One key change takes a team past its 64 MiB, and then it is stuck

- **Where:** `apps/server/src/teams/rotate.ts` (`rotateTeamIn`)
- **Who:** an admin of a team with a changed app. Anyone can make a team and be its admin.
- **Gets around:** the limit per team, and fix 12 of round fifteen

A save counts the room that smaller items keep for a good copy. A key change only counts what it sends. So one key change can make the big items small and the small ones big, and then the big ones come back for free.

| | Honest full team (control) | After the attack |
|---|---|---|
| Counted in the team | 62.4 MiB | 124.6 MiB |
| Small new items | 25 more fit, then "quota exceeded" | **refused** at once, "quota exceeded" |
| The other admin changes the key, which removing someone needs | works | **refused**, "Request body too large" |

- **With real clients** (found separately by a second agent): a team with 34 MiB is enough. Removing the attacker failed 3 of 3 times, and worked at once in the control. They do lose access at once, but the team keeps the key they know.
- **Way out:** delete the attacker's items and empty the trash. The trash alone isn't enough. Tried on the server only, not with the real client.
- **The server:** after three such key changes a team reached 249 MiB. Four syncs of it at once stopped a server with a 1 GB heap ("heap out of memory"), which is what Node takes on a server with 2 GB of memory. Four full teams of 62 MiB didn't (control). With a 2 GB heap it kept running, and its health check took up to 3.4 s.
- Real server code. The first 62 MiB were put in the database directly, and for the memory test the whole team.

**Suggested fix:** refuse a key change that takes the counted size of the team over the limit, as a save does. Good copies that come back within the room they kept must stay allowed.

### 3. After "Re-encrypt vault" on a new device, another device still saves under a vault key the thief has

- **Where:** `packages/vault-client/src/account.ts` (`forgetHeldKeys`), `packages/vault-client/src/space-list-sync.ts` (`noteHeldBefore`)
- **Who:** a hostile or hacked server, together with someone who has the old account key
- **Gets around:** fix 2 of round fifteen. That one marks the vault keys a device *held* as known to someone else, not the ones it only knows from its own list.

1. An extra vault gets a new key. The laptop's list names that key, but the laptop never got it: the answer was lost, or the server showed it the old vault.
2. The user re-encrypts on a new phone, which the server shows no list or an older one.
3. The laptop signs in again, and only marks the keys it held.
4. The server shows the vault under the newer key. The laptop knows it from its list, takes it, and saves under it.

The thief read the new item in 4 of 4 variants, and the laptop gave no warning. In 3 of 3 controls it stayed closed to them: the laptop held the key, the phone was shown everything, or the laptop made the change itself. Tested with the stand-in for the server.

**Suggested fix:** also mark each vault in the list up to the newest key recorded for it, and teams up to their anchor. An agent tried this: all four variants were closed.

### 4. An admin can freeze the team settings of the other admins, where they would remove them

- **Where:** `apps/web/src/components/TeamAdmin.tsx` (`PasswordsToChange`), `packages/core/src/team.ts` (`TeamNotesSchema`)
- **Who:** an admin of the team with a changed app

The list "Passwords to change" has no limit on its entries, and the page compares every entry with every other one each time it is drawn. Only the web app can remove a member.

| Size of the list | | Until the page is done, with one more save in the team | Longest freeze |
|---|---|---|---|
| 10% of the maximum | honest list (control) | 0.8 s | 0.1 s |
| | attack | 3.5 s | 0.9 s |
| 30% of the maximum | honest list (control) | 0.9 s | 0.1 s |
| | attack | 26.9 s | 8.7 s |

The time grows with the square of the size. At full size an agent stopped the page after about 15 minutes; the honest list of that size took 6.5 s. The page never shows the attacker's list, so nothing explains why it is slow. The real server accepts that list and gives it to the other admin. The times are from the real page in a test environment, not in a browser.

This is at the low end of Medium: it takes an admin, and nothing is lost.

**Suggested fix:** use a `Set`, compute it once, and refuse entries that aren't ids when the list is read.

### 5. Two runs of `pg-upgrade.sh` at the same time can destroy the database

- **Where:** `docker/pg-upgrade.sh`
- **Who:** nobody. `docs/deploy.md` says to run it again after a dropped connection, and the first run may still be going.

The script checks only once whether something uses the volume, before it downloads the images. A second run in that time passes the check too. Then two servers run on the old data, and each run clears what the other one made.

| 200 users, from 17 to 19 | Upgrade | Old data afterwards | The vault |
|---|---|---|---|
| One run after the other (control) | done | starts, 200 users | healthy, 200 users |
| Second run 0.5 s later | one failed | **doesn't start** | healthy, 200 users |
| Second run 0.7 s later | both failed | starts, 200 users | doesn't start |
| Second run 1.2 s later | both failed | **doesn't start** | **doesn't start** |

In the last row only a backup or a repair by hand is left. An agent ran 11 more rounds: both runs failed in 3. Real script and real PostgreSQL 17 and 19; only the download was replaced by a wait of 2 s.

This is at the low end of Medium: it only happens at a new major version, and only with two runs at once.

**Suggested fix:** hold a lock for the whole run, and check again right before the old database starts. Make a backup the first step in `docs/deploy.md`.

## Low: lost or wrong passwords

| # | Problem | Suggested fix |
|---|---|---|
| 6 | An item that was moved to a team after the backup, and changed there, can't go back to the server after a restore. The devices keep the new password as a refused save, but "Save again" keeps failing. They say that you may have been removed from the team, which isn't true. An item made in the team comes back by itself (control). No attacker needed (`vault.ts`, answer `not_found`). | When the id is in the user's own vault, save the team item under a new id. |
| 7 | When a save is refused for lack of room, and a newer one goes through at that moment, the app goes on showing the older password. The other devices show the new one. Nothing is lost, and the notice only says "quota exceeded". Needs a full vault and narrow timing (`vault.ts`, `computeView`, `ackItem`). | Drop the older refused save when a later one is accepted, or keep it as a conflict copy. |
| 8 | A new item that the server refused, and that the user then puts in the trash, comes back after the next sync. Nothing is said (`vault.ts`, `pushItemState`). | Keep it in the trash, or offer to discard it. |
| 9 | A team member with a changed app can make a colleague's device keep every version they save. After 50 saves it held 2,648 KB with 35 refused changes, against 267 KB and none. They can only be discarded one by one. Filling a device wasn't tried (`vault.ts`, `queueCopy`). | Keep the user's own version and the last few. |

All four ran on the real server code with the real client. For 7 and 8 the full vault was set in the database.

## Low: trust in teams and names

| # | Problem | Suggested fix |
|---|---|---|
| 10 | Accepting an invite on a new device takes the "unverified" mark off an old version of the founder's own team, when the server says the invite is for that team. Moving items into it then works, and a removed member reads them. Without the invite the mark stays and the move is refused (control), but new items saved in the team itself can be read there too. Needs a hostile server and a removed member. Gets around fix 4 of round thirteen. Stand-in (`account.ts`, `acceptInvite`). | Never open a team joined by invite on a list the user signed themselves. |
| 11 | A team member can change what the "Discard" question says, with the name of an item. A direction sign makes the warning read backwards. A closing quote adds a sentence such as "The server has this version too, so nothing is lost". The button still says "Discard for good". The question that deletes a folder has the same problem, and so have the name under "Vaults to confirm" and, on Android, the team name when the admin's email address is missing. Fix 10 of round fifteen did this for other team names (`refused.ts`, `FolderTree.tsx`, `ClosedTeams.tsx`, `apps/mobile/src/vault-data.ts`). | Use `quotedName` and `shownName` there too. |
| 12 | One large vault list (131,100 characters) uses up the 128 KB a day of fix 14 of round fifteen. After that, three junk lists push the newest list of the owner out of the history, where that round says about 60. A vault made that day stays closed on a new device until it is accepted by hand. No item is lost (`space-lists.ts`). | Don't count lists that are much larger than the owner's, or limit the size of one list. |

## Low: sign-in

| # | Problem | Suggested fix |
|---|---|---|
| 13 | Someone on a network the owner uses can still see that an address has an account and signed in there. **By time:** a wrong try takes 32 ms, against 44 ms for any other address, because the server writes one counter instead of four. Four tries were enough to tell them apart in 98% of the comparisons (41% in the control, where 50% is a guess). Not tried over a real network. **By the lock of an IPv6 site:** after 15 wrong tries from three other subnets, one try on the owner's subnet gives 401 instead of 423. This is close to AR-1, which takes at least 50 tries from about ten networks, but takes clearly less. Gets around fix 16 of round fifteen (`lockout.ts`, `reserveAttempts`). | Do the same writes for a network the owner uses. The lock itself protects the owner: accept that part with AR-1. |

## Low: slow apps

| # | Problem | Suggested fix |
|---|---|---|
| 14 | A full team still freezes the list, now that names are cut at 150 characters. With 10,000 items whose names mix several scripts the web app took 41 s to open the list, against 3 s with ordinary names, and the extension's popup 30 s against 4 s. Real Chrome and real components, without a server. Gets around fix 4 of round fifteen (`ItemList.tsx`, `FolderTree.tsx` of the extension). | `content-visibility: auto` on the rows. An agent measured 2.5 s and 2.2 s with it. |
| 15 | Items with very long names, or thousands of short addresses, slow down the import from Google Authenticator and the search. With 1,000 items and 10 accounts the import took 9 s to start and 9 s for each choice, against 0.02 s. One letter in the search took 0.9 s against 0.001 s. Gets around fix 12 of round fourteen (`totp-link.ts`, `vault.ts`, `filterItems`). | Compare only the start of a name and the first 500 addresses, and work them out once. |

## Low: imports and exports

None of these needs an attacker, except 19, where the user has to import the file.

| # | Problem | Suggested fix |
|---|---|---|
| 16 | A CSV that isn't UTF-8 changes passwords without a warning. Excel's "CSV (Comma delimited)" is such a file: `Café€2024!x` became `Caf�2024!x`. The importer would refuse the file, but the page already replaced the letters (`import-flow.ts`, `readImportFile`). | Give the importer the bytes, and say that the file must be saved as UTF-8. |
| 17 | A CSV with two kinds of line ends loses logins without a warning. Of 100 rows, 60 with one kind and 40 with the other, 61 came over, and the last password was wrong. It takes an unusual file, such as two exports put together (`import/csv.ts`). | Split on both kinds, and refuse rows with more cells than the header. |
| 18 | An encrypted export over 50 MB is made without a warning, and can never be opened again. A vault with 1,100 items and long notes is enough, at 79% of its room. A team member can cause it for an admin's export with less (`export/vault-export.ts`). | Accept our own export up to the size of a full vault, and never write one that can't be opened. |
| 19 | Two import files still freeze the import page. A 1Password file of 0.09 MB took 41 s against 2.4 s, and an encrypted export of 4.8 MB took 8.5 s and 2 GB of memory against 1.2 s. Gets around fixes 17 and 20 of round fifteen (`onepassword-1pux.ts`, `vault-export.ts`). | Count the entries in the text before it is parsed, and use the early check of fix 17. |

## Low: updating and backup

| # | Problem | Suggested fix |
|---|---|---|
| 20 | When the weekly backup copy doesn't fit on the disk, the next update is rolled back, and the log blames the new release. When that update also renews the backup container, the failure is forgotten: the container says healthy, and that week's copy is never made. Without the update it was made the next day (control). Gets around fix 22 of round fifteen (`update.sh`, `backup.sh`). | Let `update.sh` wait for the app, the database and the tunnel only, and report the backup separately. Keep the note on the backup volume. |
| 21 | Someone who goes back to the old PostgreSQL version, and runs `pg-upgrade.sh` again later, gets "nothing to do". The vault then starts with the data of the first upgrade: 200 users instead of 250. The newer data is still on the volume, until the command the script printed removes it (`pg-upgrade.sh`). | Stop when the old data changed since the upgrade, and describe going back in `docs/deploy.md`. |

Both with the real scripts and real databases. For 20 the app, the tunnel and the clock were stand-ins.

## Noticed, not counted as findings

Reproduced by an agent, unless it says otherwise.

- **Made-up members** that an admin puts in 60 signed lists make the next sync of each colleague take about 30 s, once, against 1.1 s.
- **A "New sign-in" mail** that is being sent when the server stops is lost, and later sign-ins from that network don't send one.
- **Someone with the password** can send the owner 40 "New sign-in" mails a minute from one IPv6 site.
- **26 of 143 common passwords** are still accepted as a master password, such as `Hallo123!!` and `vakantie2024`. Round fifteen names the short list as a limit.
- **Imports drop or change some things without a warning:** web form fields and card numbers of 1Password, the rule "never fill" of Bitwarden, and letters written as `&#233;` in KeePass files (main session too).
- **A name or note of a team** that changes inside a key change is only logged as a key change.
- **When `pg-upgrade.sh` is killed in its last seconds,** a full dump with password hashes stays on the volume.
- **After a reboot, updates can be skipped** without an error, when another program has the process number in `.git/vault-update.lock`.

**Suspected, not proven:**

- A hostile server can hide a lost save in a team without a notice, in one random run.
- "Check this team again" may not stop a key change under way, as in finding 3 of round fifteen. From reading.
- An admin can keep adding signed lists, which are never removed. By calculation it takes about 96 hours of role changes before members reach their download limit.
- Email addresses from a hostile server aren't cleaned in the warnings of the safety check. From reading.
- Someone who can push to GitHub may hold back an update by running its tests again each day.

## Held up

The numbers are the agents' own.

- **Roles in teams:** 133 calls by people who were suspended, removed, or back but not confirmed. None got through. 171 calls from outside the allowed networks, also with forged headers, were all refused.
- **Leaving and rejoining a team,** which earlier rounds didn't cover: 3 full rounds with the real client and server, and 33 times in the random runs with a hostile server. No fault.
- **Signed team changes:** signatures used for another team, member, action or user were all refused.
- **Random actions by four real clients:** 734 batches with 48 key changes. 140 saved items, none lost.
- **Lost passwords:** 145 random runs with 1,297 new passwords, a thief, restores, moves and rejoined teams. Two were lost as in finding 1, and one is under "Suspected". Taking out fix 6 of round fifteen went unnoticed in 39 runs, so these runs say nothing about that fix.
- **A hostile server:** 41 random runs with 1,797 saves and 58 changes of the account key. Nothing was saved under a removed member's key. These runs didn't find findings 3 and 10 by themselves.
- **Fix 3 of round fifteen** with 11 other actions, and 88 answers held back: the team stayed closed each time.
- **Syncing while others write:** 263 syncs next to random changes. No row missed, repeated or from elsewhere.
- **Storage room:** 300,000 random histories against a simple model, no fault. Three mistakes put in on purpose were all found.
- **Sign-in counters:** 1,350 wrong tries in 30 random runs on IPv4, with the same answers with and without an account. No extra guess was gained.
- **Website addresses:** 1.2 million comparisons, and none matched another site. On Android 2.2 million addresses, and none opened another host than shown.
- **The early check of lists** (fix 17 of round fifteen): 65,200 random values, always the same answer as the full check.
- **The existing tests (main session):** 835 on the server, 1,054, 543 and 63 in the packages, 401 in the extension, 529 in the web app and 641 in the Android app. All pass. The 12 tests of `static.test.ts` need Linux and didn't run; the code they test hasn't changed since round fifteen, when they passed.

## Not covered

- The live server, Cloudflare, a real mail server, a real phone and real exports of other password managers.
- The tests in a real browser (`e2e`) and a build of the images.
- Findings 3 and 10 were only reproduced with the stand-in for the server.
- Firefox, and fonts on other systems, for findings 11 and 14.
- Deleting a team or an account during a key change or a move.
- Known problems in dependencies: no outside service was asked.

## The fixes

Each finding got a test that fails without the fix. The ones for the scripts are in `docker/*-test.sh`, the rest in files named `sixteenth-round-*`.

| # | Fix |
|---|---|
| 1 | After a restore the devices send back what was in the trash too, and it goes back into the trash. |
| 2 | A key change counts the room that items keep, as a save does. It is refused when it makes the team bigger and takes it over the limit. |
| 3 | A device also marks the keys it only knows from its own list, and the vaults it never got a key of. |
| 4 | The list is read up to its first wrong entry, each item is kept once, and the page works it out once. |
| 5 | One run at a time for each volume, held by a container named `pgup-lock-<volume>`. The script looks again whether something uses the volume right before it moves the old data and before it starts the old database. |
| 6 | When the server no longer knows the item in the team, and the user is still in the team, it is saved there under a new id. |
| 7 | A newer save that goes through clears the older refused one, or keeps it as a conflict copy if it has something the newer one doesn't. |
| 8 | The app notes that the user put it in the trash, and keeps it there. |
| 9 | A device keeps at most five waiting copies of one item made by others: the first and the newest ones. The user's own version always stays. |
| 10 | The device notes which teams it joined by invite, and never opens those on a list the user signed themselves. |
| 11 | The names are cleaned and cut in all the places the finding names, and in two messages of the Google Authenticator import. |
| 12 | Lists are counted by size class, so a large list only takes room from other large ones. |
| 13 | On a network the owner uses the server now does the same writes, on counters that nothing reads. **Accepted, not changed:** the part about the lock of an IPv6 site (AR-2). |
| 14 | Rows further down are only laid out once they come near (`content-visibility`), in the web app and the extension. |
| 15 | What is searched or compared of an item is worked out once. Of the addresses only the first 500 count, and for the import from Google Authenticator only the first 200 signs of a name. |
| 16 | The importer gets the bytes. UTF-8 and UTF-16 are read, anything else is refused with what to do. |
| 17 | Every kind of line end splits a row. A row with more values than the header has names is refused. |
| 18 | An export can be up to 256 MB, more than a full vault needs. A larger one isn't made, with a message. |
| 19 | The entries are counted before or right after the file is parsed, and too many are refused. |
| 20 | `update.sh` waits for the app, the database and the tunnel. Something wrong with the backups doesn't undo the release, but ends the run with an error that says so. The note of a failed weekly copy is kept with the backups. |
| 21 | The script notes the state of the old data. If the old version ran again since, it stops and says which data to remove in which case. |

**What the fixes don't do:**

- Those in the apps work once the apps are updated too.
- **1 and 6:** something only comes back if a device still has it. After a restore a moved item can be there twice, with the old password in your own vault and the new one in the team. The app says so.
- **2:** a team that is over its limit already stays over it, but can change its key again.
- **3 and 10:** tested with the stand-in for the server only, as before.
- **9:** older versions in between are dropped. They were saved by someone else, and aren't the user's own.
- **10:** on a new device, a founder who accepts an invite for their own old team has to be checked by an admin before it opens.
- **12:** lists over about 8 KB keep fewer places a day, 4 to 32 by size. An ordinary list is far smaller.
- **13, the lock of an IPv6 site:** someone who locks the owner's whole site first can still see that the owner's own network isn't locked. Changing that would lock the owner out of their own network. The owner accepted this on 2027-01-01, as AR-2 in [accepted-risks.md](accepted-risks.md).
- **13, by time:** a difference of about half a millisecond is left between addresses with and without an account. On a quiet test machine, four tries picked the right one of two in 56 to 68% of the comparisons (98% before the fix, 50% is a guess). Over the internet it is much harder to see.
- **15:** a search doesn't find an item by its 501st address or a later one.
- **21:** it only knows this for upgrades made with the new script. Starting the old version and stopping it again counts as used, also when nothing was saved.

**Checked after the fixes:**

- The attacks of all 21 findings were run again on the fixed code. Apart from that half of 13, they no longer work.
- **In real Chrome,** 10,000 rows with names in several scripts: the web app's list went from 20.5 s to 0.8 s, and the extension's popup from 14.4 s to 1.0 s. All rows can still be reached with the Tab key, and the menu of a row isn't cut off.
- **Sign-in:** the server writes four times in every case. In two runs a wrong try took 27.7 and 28.3 ms on a network the owner uses, against 26.9 and 27.5 ms for an address without an account. It was 32 against 44 ms.
- **`update.sh` and `backup.sh`** ran with real Docker Compose, a real full disk and a real database.
- **Also gone,** from the points under "Noticed": the dump with password hashes is removed before the new data gets its name.
- **Found on the way,** and solved: the first version of fix 15 broke searching for the end of a long name, and the first version of fix 13 left counters behind after a good sign-in. Existing tests caught both.
- **The audit's other tests,** such as random joins, moves, thieves and hostile servers, ran again on the fixed code. Five random runs with four people ended with one or two items that not everyone had, one of them on the code without the fixes. In the run that was looked at closely, the server had refused the item of someone who may have been out of the team at that moment. The app said so, and "Save again" worked.
- **The steps in `docs/deploy.md`** for the backup, for going back to the old PostgreSQL version and for upgrading again were tried with real databases.
- **All tests:** 846 on the server, 1,069, 555 and 63 in the packages, 401 in the extension, 550 in the web app and 644 in the Android app. All pass. So do the 12 of `static.test.ts`, in Linux. The scripts' tests pass on Windows and in Linux.
- **In a real browser** (`e2e`, with the production image): 6 of 6 pass.
- **Not tried:** Firefox, a real phone, and a screen reader on the long lists.

## What to do until everything is updated

- **Before you restore a backup** after a stolen session: first take the items you want to keep out of the trash, on a device that still has them, and let it sync. Write down passwords you changed since the backup.
- **A team that says "quota exceeded"** when you remove an admin: put that admin's large items in the trash, empty the trash, and remove them again.
- **Upgrading PostgreSQL to a new major version:** make a backup first, and run the script in `tmux` or `screen`. Before you run it again, check with `docker ps` that no `pgup-` container is left.
- **Importing a CSV:** save it as UTF-8 and compare the number of logins. Check a password with a special letter before you delete the old password manager's data.
- **An encrypted export over 50 MB** can't be opened. Check the size of your export files now.
- **When an update fails on the backup container:** look at its log (`docker compose logs backup`) and free some disk space.

## Suggested order

1. Findings 1 and 18: backups that don't bring back what they should.
2. Finding 2: a small change on the server, and one account can use it to stop a small server.
3. Findings 5, 20 and 21: the scripts around the database.
4. Finding 3, with 10: trust on a hostile server.
5. Findings 16 and 17, then 6 to 9: passwords that are lost or wrong without an attacker.
6. Findings 4, 11, 14, 15 and 19, then 12 and 13.

## Accepted risks, not checked again

AR-1, the email-wide lock: see [accepted-risks.md](accepted-risks.md). Finding 13 is close to it, and says why it is counted. Its part about the lock of an IPv6 site was accepted after this round, as AR-2.
