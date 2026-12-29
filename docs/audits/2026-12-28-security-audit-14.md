# Security audit: Vault and Teams

- **Date:** 2026-12-28 (fourteenth round)
- **Code:** `develop` at `bdc1669`, release 0.1.47
- **Method:** eight agents audited separate areas in parallel; the main session ran the reproduction of every finding again, with a control, and read the code behind it
- **Status:** all findings are fixed on the branch `feature/security-round-fourteen`, which isn't released yet. A server or app that runs 0.1.47 or older has these problems until it is updated. This repository is public: anyone
  can read this file once it is pushed.

## Summary

| Severity | Count |
|---|---|
| Critical | 0 |
| High | 0 |
| Medium | 4 |
| Low | 10 |

No way was found to take over an account, to get a role in a team, to get around two-factor, or to do more with a stolen session than the design allows. Reading someone else's items took a hostile server together with a
removed member or admin (findings 1, 2 and 6), or a user who moves a password into the wrong team (findings 4 and 5).

Most findings are ways around fixes of rounds twelve and thirteen. Findings 1 and 2 matter most on a server you don't trust. Finding 3 matters most on your own: it loses passwords without a word.

## Medium

### 1. A new device keeps an old version of a team open

- **Where:** `packages/vault-client/src/team-space.ts` (`activate`), `space-list-sync.ts` (`endSelfVouch`)
- **Who:** a hostile or hacked server, together with a removed member. The victim is the founder of the team, on one new device.
- **Gets around:** fix 4 of round thirteen

1. The server says there is no vault list and no team, so the device takes itself for the account's first one.
2. It shows the team from before the removal, still without a list. The team opens, marked as "unverified".
3. It sends the old list. The device now asks to be confirmed, but the team stays open and the "unverified" mark disappears.

What the user saved went out under key version 1, and the removed member read it. The check for an unconfirmed device only looks at teams it has no key of yet; one taken a moment earlier stays.

**Controls:** the list together with the team, the team at the first contact, and the device of an ordinary member all stay closed. Tested with the stand-in for the server.

**Suggested fix:** when a device stops trusting itself, drop the keys of teams that weren't made or joined on it.

### 2. Two new devices of one user confirm each other

- **Where:** `packages/vault-client/src/space-list-sync.ts` (`vouchStep`, `answer`, `vouchSelf`)
- **Who:** a hostile or hacked server, together with a removed member. The victim is any member who signs in on two new devices.
- **Gets around:** fixes 4 and 5 of round thirteen. The design says "two replayed devices can't vouch for each other".

1. The phone is shown nothing and trusts itself.
2. The laptop is shown the old team without a list, and asks to be confirmed.
3. The server passes the question to the phone, which answers although it knows nothing.
4. Then the laptop gets the old list.

The team opens as trusted, without a warning or a question, and the removed member read the new item. This worked for a member and for an admin. Without the answer, or when the phone had seen the old list itself, it stays closed.
Tested with the stand-in for the server.

**Suggested fix:** put in the answer since when the answering device trusts itself, and let the asking device take that over.

### 3. After "Re-encrypt vault", one failed sync and a lock lose the last good copies

- **Where:** `packages/vault-client/src/account.ts` (`forgetHeldKeys`), `team-space.ts` (`openKeys`, `lock`), `vault.ts` (`recoverFormer`)
- **Who:** someone with a stolen session
- **Gets around:** fixes 1 and 11 of round thirteen

1. The thief saves junk over items in a team or an extra vault while the user's laptop is off.
2. The user chooses "Re-encrypt vault" in a browser.
3. The laptop signs in. It keeps the new key; the old one is only in memory. The good items still show.
4. The first sync of that team fails.
5. The laptop locks or restarts, and then syncs normally.

The items are gone: no refused change, no notice, no error. This happened in 4 of 4 cases, for a vault and a team, with a lock and a restart. When the sync is answered, or the app stays open, both passwords come back as
refused changes. Real server code.

This is at the low end of Medium: it takes several conditions, and no other device may have the good copy.

**Suggested fix:** put the held items under the new key as soon as it is taken, or keep the older keys, sealed to the new account key, until the first sync is complete.

### 4. A team whose name only looks the same shows no date

- **Where:** `packages/vault-client/src/shown-name.ts` (`looksLike`), `account.ts` (`toldApart`)
- **Who:** an admin of any team the user is in, without a changed app
- **Gets around:** fix 6 of round thirteen

That fix adds since when the user has a team when two show the same name. It ignores case, spaces and invisible characters, but not letters that only look the same.

| Second team next to "Family" | Date shown |
|---|---|
| the exact same name | yes |
| a Cyrillic "а" | no |
| a capital "I" for the "l" | no |
| a blank braille sign (U+2800) at the end | no |
| written backwards, with a sign that turns it around | no |

One agent compared the braille version in Chrome on Windows: the same picture, dot for dot. A team that had such a name from the start gives no warning either, and after a rename the warning ends after 7 days. In "Move to team…" the user then sees
"Team: Family" twice; the attacker's app read the password that was moved. Real server code and the real dialog.

This is at the low end of Medium, as in round thirteen: the user has to choose the wrong one of the two.

**Suggested fix:** don't depend on comparing names. Always show the date when there is more than one team to choose from.

## Low: trust in teams

| # | Problem | Suggested fix |
|---|---|---|
| 5 | An admin can rename a team without the "was called …" notice, in three ways: by an empty name first and the real one 8 days later; by a name nobody can open, once the user's app has restarted; or by stopping the user's access, renaming, and giving it back. The first two take a changed app. With finding 4 nothing ever tells the two teams apart (`team-space.ts`, `openName`). | Keep the last name that could be read, also for a team that was dropped, and compare with that. |
| 6 | A removed admin with a changed app, together with a hostile server, still gets the new team key when the user's app restarted before the safety number was checked again. The member lists it had read are only in memory. 3 of 3 orders; without the restart the removal stops. It also works without a restart, when a list takes the place of one with the same number. The check does say that this isn't the admin the user checked with before. This gets around fix 23 of round thirteen (`roster-trust.ts`, `rootAt`). Stand-in for the server. | Save the lists as soon as they are read, and compare their hashes, not only their numbers. |

## Low: lost changes

| # | Problem | Suggested fix |
|---|---|---|
| 7 | A team member can replace an item by a row "from a newer app" without the notice of round thirteen's fix 16, when the team's key changes before the other device syncs. Only an entry without a name is left (`vault.ts`, `recoverFormer`). Real server code; the row was made with the user's own team key. | Treat a row that opens but can't be read as one that doesn't open. |
| 8 | A copy that waits for the user is dropped without a word when a "Restore" of that same item couldn't be sent yet. It takes a stolen session, a re-encrypt, a restore made offline, and one refusal by the server (`vault.ts`, `recoverFormer`). Stand-in for the server. | Only skip an item with an unsent save, and only drop copies that were compared. |

## Low: storage of a team

All three come from the code that round thirteen added to free room, and one change can fix them: remember the last size that someone other than the attacker saved.

| # | Problem | Suggested fix |
|---|---|---|
| 9 | Leaving a team frees the room that other people's good copies need. A member who saves junk over large items and then leaves has a colleague's app put them back at that colleague's cost: 321,690 bytes for 6 items, against 0 when the member stays. In a full team, two members can block the key change that removes one of them; an admin can still stop their access (`size.ts`, `freeRoomOf`). | Only free the room above the last size someone else saved. |
| 10 | The 30 days that room is kept can run out within a day of the junk: a member makes items a little bigger and puts them back, waits a month, and only then saves junk. In a full team 0 of 10 good copies could come back and the member couldn't be removed completely; without the first step 10 of 10, and they could (`vault/routes.ts`, `reservedAt`). | Set the date again whenever an item gets smaller. |
| 11 | Junk of a removed member still keeps a team full for 30 days when somebody else's app repaired it. With 1,024 items, 0.5 MiB counted as 64 MiB and new items were refused until day 31 (`size.ts`, `vault/routes.ts`, `reservedBy`). | Note who made the item big, not who made it small. |

For 9 and 10 the rest of the team was filled directly in the database, and for 11 most of it.

## Low: apps

| # | Problem | Suggested fix |
|---|---|---|
| 12 | A team member can make a team's lists slow with one long address in each item, such as 48,000 question marks. With 1,000 of these items every letter typed in the extension's search took 6 to 13 s, against 0.15 s; in the web app about 3 s, against 0.06 s. An import from Google Authenticator into that team took 5 s for one account and 11 s for three. The functions were measured, not a real screen (`url-match.ts`, `vault.ts` `urlHost`, `totp-link.ts`, Android's `views.ts` and `web-url.ts`). | Look for the first separator instead of cutting up the whole address: 1,000 of them then took less than 1 ms instead of 2.2 s. |

## Low: updating the server

| # | Problem | Suggested fix |
|---|---|---|
| 13 | Someone who can push to GitHub, without the release key, can stop all updates without a trace. They tag the version the server already runs as `999999.0.0`. From then on `update.sh` finds nothing to do and exits without an error or any output. Removing the tag on GitHub doesn't help, as the server keeps its own copy, and newer signed releases aren't installed either. `docs/deploy.md` says that removing the tag or a newer signed one is enough (`docker/update.sh`). | Remove tags that are gone on GitHub, and check the signature of the newest tag before saying there is nothing to do. |
| 14 | An update that failed or was cut off counts as done. This happens when Docker fails once for a release with a database migration, or when the server restarts during the build. The old version goes on running and the daily run says nothing. Only the weekly `--rebuild` installs it. No attacker needed (`docker/update.sh`). | Note the installed version only after it came up healthy, and compare with that. |

Both were tested with real Git and real signatures, and a stand-in for Docker.

## Noticed, not counted as findings

- **A key change of a full team** holds up the server for about 0.3 s, also an honest one. One made to be slow, with 76 MB of escaped characters, takes about 0.5 s. That is too little difference for a finding, but round thirteen's note that
  the worst request is read in 25 ms doesn't hold for a team this large. Refusing a text with a backslash in it would end the difference. Reproduced.
- **A phone that was fooled before the update** also confirms new laptops afterwards. Round thirteen only says that such a phone stays as it was. Reproduced with the stand-in.
- **The web app says "Synced"** under My vault while the key change after a removal failed. The team's page does say it. Reproduced.
- **Junk inside a key change** by an admin keeps no room for the good copy. Reproduced. Fixed together with findings 9 to 11.
- **A few odd requests get "500" instead of "400":** a NUL character in feedback, and an impossible date in the operator's feedback list. Nothing else happens. Reproduced.
- **Sorting 10,000 names** with accents that differ only at the end takes 9.7 s, against 2.9 s for ordinary names. Reproduced by an agent.
- **`tenth-round-connections.test.ts`** can fail on a database that was used a lot, as Postgres then picks another index. It passed 4 of 5 times. No security problem.
- **Still open from rounds twelve and thirteen:** `*.dump` isn't in `.dockerignore` or `.gitignore`, and the backup counts as healthy for 26 hours after each restart. From reading only.

## The fixes

Each finding got a test that failed before the fix.

| # | Fix |
|---|---|
| 1 | When a device stops trusting itself, the keys of the teams it took on trust go too. A team made or joined on that device stays, unless the account had it before. |
| 2 | A device that confirms another one says since when it is trusted itself, and the vault list holds what it knew then. When the list names something older, the answer counts for nothing. Answers from apps without this fix are ignored. |
| 3 | Kept copies are put under the new key before that key is saved, also when the app is locked in the middle of the re-encrypt. |
| 4 | With two or more teams, every team shows since when you have it. A name next to a date shows no unseen or direction signs, and at most 40 characters. The extension and Android do the same in their notices. |
| 5 | The last name that could be read is kept, also after a restart and for a team that was dropped. A new name is compared with that one. |
| 6 | The last member list is saved as soon as it is read, and lists are compared by their hash. |
| 7 | A row that opens but can't be read is treated like one that doesn't open, so the notice is there. |
| 8 | A waiting copy only goes after it was compared with what the server has. Only the item with the unsent save is skipped. |
| 9 | When a member leaves, only the room above what someone else had in the item is freed. Items that only this member ever saved keep their room, so putting the good copy back costs nobody anything. |
| 10 | Each time an item gets smaller, what it held keeps its room for 30 days from then. An older, bigger size keeps its own date. |
| 11 | The server notes what an item was before a member made it big. That is all that stays when they are gone, whoever made it small again. |
| 12 | The end of the host name is searched for, and a host over 253 characters is skipped in the import. |
| 13 | Tags that are gone on GitHub are removed on the server. The signature of the newest tag is checked on every run, and a bad one is an error. A weekly `--rebuild` still rebuilds first. |
| 14 | The installed version is noted after it came up healthy (`.git/vault-deployed`). The next run finishes an update that failed or was cut off. |

`update.sh` had no test. It has one now, `docker/update-test.sh`, which also runs in CI.

**What the fixes don't do:**

- They work once the apps are updated too. A new device can only be confirmed by a device with the updated app, or with "I have no other device". A phone that was fooled before round thirteen still confirms new devices.
- A new row "from a newer app" still takes the place of an item, as before. The user is told.
- Two members who work together can still keep room taken after both are gone, until 30 days after the items were made small again: one makes them big, the other saves them once more at that size.
- Items that only the member who left ever saved keep their room for 30 days. Deleting them and emptying the trash frees it at once.
- If a member leaves within 30 days after making an item bigger, that extra part keeps no room when someone saves junk over it, unless a colleague saved the item in between.
- After the update the server deploys once more, as it has no note yet of what runs.

**Checked after the fixes:**

- The attacks of all 14 findings were run again on the fixed code and no longer work. Of the points under "Noticed", only the phone that was fooled earlier still confirms new devices.
- **Lost passwords:** 2,500 random runs with and without an attacker. Nothing was lost. In 1,380 more, where the attacker also wrote rows "from a newer app", 267 passwords were replaced, each with a notice.
- **A hostile server:** 265 random runs. Nothing was saved under a removed member's key.
- **Storage room:** 28 random runs of saves, key changes, leaving and waiting, compared with a simple model. Three mistakes put in on purpose were all found, one of them only after a test was added.
- **Migration 0034** ran on 100,000 items in 5 s.
- **`update.sh`:** 13 cases with real Git and signatures and a stand-in for Docker, on Windows and on Linux. Ten of them failed with the old script.
- **All tests:** 821 on the server, 996, 487 and 62 in the packages, 400 in the extension, 523 in the web app and 638 in the Android app. All pass. One test in `vault-client` was 27 ms over its time limit while the PC was busy, and passed when run again.
- **In a real browser** (`e2e`, with the production image): 6 of 6 pass. They use one team at a time, so nobody has looked at two teams with their dates on a screen yet.

## What to do until everything is updated

- **After "Re-encrypt vault":** on each other device, stay online and wait until every team and vault has synced before you lock or close the app.
- **A new device that asks to be confirmed:** save nothing in a team on it until another device confirmed it. On a server you don't trust, don't set up two new devices at the same time.
- **"Move to team…":** if two teams look the same, look at the members of each first.
- **After removing an admin you don't trust, on a server you don't trust:** make a new team and check everyone's safety number there.
- **After each release:** look in the web app whether it shows the new version. If it doesn't, run `git tag --sort=-v:refname | head` on the server and look for a tag you didn't make. This goes for the release with these fixes
  too, as the old `update.sh` installs it.

## Suggested order

1. Finding 3: it loses passwords.
2. Findings 13 and 14: small changes, and without them a fix may never reach the server.
3. Findings 1, 2 and 6: trust in teams.
4. Findings 4 and 5: names.
5. Findings 9, 10 and 11 together, then 7, 8 and 12.

## Held up

The numbers are the agents' own, except where it says that the main session ran it too.

- **Sign-in and accounts:** no findings. 30 calls with only a stolen session changed nothing they shouldn't, 24 forged or mixed tokens were refused, and 14 requests that were under way when the session ended were stopped. 120 batches of eight account
  actions at once broke no rule; with a guard taken out they did. Main session: the tests for tokens, two-factor, key changes and requests under way, and the control with the guard taken out.
- **Roles in teams:** 224 calls on 31 routes by people without the right to them, and 29 with ids of two teams mixed. All refused, nothing changed or leaked. Main session too, with a mistake in the test corrected.
- **Signed team changes:** 13 routes with 15 kinds of wrong signature each: 195 of 195 refused. Main session too.
- **Many team actions at once:** 978 batches with 354 key changes. No rule broken. Main session: 242 batches with 91 key changes.
- **Lost passwords:** 4,570 random runs of devices with and without an attacker. Nothing lost outside findings 3 and 7. The model does find finding 3 when that is forced.
- **A hostile server:** 900 random runs, with findings 1 and 2 left out. Nothing saved under a removed member's key.
- **Encryption:** the same results as Node in about 1,300 cases, and 5,304 wrong combinations of place refused.
- **Website addresses:** 1.1 million pairs. None matched another site.
- **The extension:** 168 of 168 messages from the wrong sender refused, nothing readable in storage after a lock, and no login filled on another site without asking. The committed build has round thirteen's changes.
- **The Android app:** no findings. All 14 APKs have the owner's signature. 23,691 opened addresses all went to the host that was shown.
- **The database:** migration 0033 ran on 180,600 items, and the server's limited user was refused in 25 of 25 tries to get further.
- **Secrets in the repository's history:** none found in 810 commits, with 13 patterns.
- **The existing tests:** 800 on the server, 931, 475 and 62 in the packages, 399 in the extension, 515 in the web app and 634 in the Android app. All pass. A first run was thrown away: the PC was too busy and the test database had stopped. The 12 tests of
  `static.test.ts` ran in Linux.

## Not covered

- The live server, Cloudflare, real DNS, a real mail server, a real phone, and the real extension installed in a browser.
- The tests in a real browser (`e2e`) weren't run during the audit. They were after the fixes.
- Findings 1, 2, 6 and 8 were only reproduced with the tests' stand-in for the server.
- Recovery and a change of the account key against a hostile server were only read.
- `pg-upgrade.sh` and the build of the images.
- Known problems in dependencies: no outside service was asked.

## Accepted risks, not checked again

AR-1, the email-wide lock: see [accepted-risks.md](accepted-risks.md).
