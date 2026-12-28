# Security audit: Vault and Teams

- **Date:** 2026-12-27 (twelfth round)
- **Code:** `feature/security-round-eleven` at `ec9fc9a`, compared with `main` at `06ec34e`
- **Method:** eight agents audited separate areas in parallel; the main session ran the reproduction of every finding again and read the code behind it
- **Status:** all findings are fixed in release 0.1.46, which the live server runs since 2026-12-28. For finding 19 that is only a text in the apps. Apps up to 0.1.45 still have most of these problems until they are updated: the column "In `main`" says which were in `main` at the time of the audit.

## Summary

| Severity | Count |
|---|---|
| Critical | 0 |
| High | 0 |
| Medium | 6 |
| Low | 14 |

No way was found to read or change another account's vault without a hostile server, to take over an account, or to get around team roles or two-factor.

Three of the six Medium findings (2, 3 and 4) are ways in which someone with only a stolen session, or a team member, makes the owner's own devices throw
away the newest password. They are what the repair of rounds ten and eleven leaves open. Finding 1 needs no attacker: it is a bug that everybody runs into.

Findings 4 to 10 of [round eleven](2026-12-26-security-audit-11.md) are still open and aren't repeated here.

## Medium

### 1. Nobody can leave a team

- **Where:** `packages/api-client/src/client.ts` (`send`)
- **Who:** no attacker needed
- **In `main`:** yes, same result there

Since round nine the server only takes these requests with a signature. The app only signs requests that have content, and these have none. The server
answers "Update the app to change this team. If it is up to date, lock and unlock it and try again", which doesn't help. It affects:

- leaving a team, confirmed or not;
- removing someone who isn't confirmed yet;
- giving a suspended member their access back. The team's key can't change either while someone is suspended.

Removing a confirmed member works. So someone who wants to leave can ask an admin to remove them.

**Fixed:** a request without content is signed over an empty text, which the server already accepted. It needs new apps, not a new server.

### 2. Junk and a key change bring an old password back

- **Where:** `packages/vault-client/src/vault.ts` (`judge`, `recoverFormer`)
- **Who:** a team member, or someone with a stolen session
- **In `main`:** My vault: yes. In a team, removing the member fails there instead (round eleven, finding 1)

1. Someone changes a password.
2. The attacker saves junk over it, before another device has seen the change.
3. That other device sends its older copy again, as repair.
4. The key changes: an admin removes a member, or the user re-encrypts the vault.

Every device then takes the old password, also the one that still had the new one. The new one isn't in the history either. In a team the device that
lost it shows no warning. Without the junk, or without the key change, the new password stays.

**Fixed:** after a key change a device compares its own copy with the server's. When its own is newer, another save with the same count, or has a password the server's never had, it
stays as a refused save: the user checks it and saves it again. It is never sent on its own, as someone who was removed had the older key too.

### 3. After junk, an edit can disappear without a conflict copy

- **Where:** `packages/vault-client/src/vault.ts` (`sendAgain`, `judge`)
- **Who:** a team member, or someone with a stolen session
- **In `main`:** yes, same result there

A phone that missed a few changes repairs junk with its older copy. The user then changes the password on that phone, and the server accepts it. The laptop
has saved the item more often, so it takes its own copy for the newer one and puts it back. The change made on the phone is gone on both devices and isn't in the history.
Without the junk it is kept as a conflict copy. The only notice is that "an older or damaged copy" was replaced.

**Fixed:** when the password of the copy that loses isn't in the history of the one that wins, it stays as a conflict copy, whichever of the two loses. The other direction wasn't
described here at first: the newest password also disappeared when the phone was used often enough to count past it. The same 1,750 random runs as under "Held up" now lose no edit and bring
back no old password; what is still gone are conflict copies that the simulated user put in the trash and emptied. Two limits: only passwords count, so a change of just the notes made this
way can still be lost; and a history holds ten passwords, so when it is full a device takes the later save without making a copy. A hostile server that sends a save the user discarded now gets it shown as a conflict copy; the item itself keeps its password.

### 4. A new password together with a new key still loses the last good copies

- **Where:** `packages/vault-client/src/key-change.ts` (`followKeyChange`, `moveCacheToNewKey`)
- **Who:** someone with a stolen session
- **In `main`:** yes, there also with only a new key

Round eleven keeps a device's own copies after a key change. That only works when the password typed at sign-in still opens the old key. After a theft people are likely to
change both. A laptop that was off then drops its good copies at sign-in: 2 of 2 items lost, 0 kept. It only asks for the old password when it has unsent changes. The notice
says that items "couldn't be opened to compare them", not that they are gone.

**Fixed:** the sign-in asks for the old password as well when the device holds items it can't open, and changes nothing until it gets an answer. So everyone who changes both now gets
that question on each other device, also without an attack. "I don't have it" goes on without the copies.

### 5. A hostile server can show a new device an old version of a team

- **Where:** `packages/vault-client/src/account.ts` (`onPersonalSync`, `witnessedAll`), `space-list-sync.ts` (`vouchStep`)
- **Who:** a hostile or hacked server, together with a removed member
- **In `main`:** yes, same result there

At the first sync on a new device the server says there are no teams and no vault list. The device takes itself for the account's first one and trusts itself for good. At the next sync
the server shows the team as it was before the removal. It opens as trusted, without a warning, and the removed member could read a password saved after that.

The fresh-device design accepts part of this, for two reasons that turn out to be wrong: the user "would see an empty account" (My vault showed its item), and teams that appear later "show as
unverified" (they didn't, as the old list says they are known). When the server shows the old version from the start, the team stays closed, as intended.

**Fixed:** a device that trusted itself because there was no list stops doing so when a list turns up with an entry from before that moment that it doesn't know. Another device or the
user then has to confirm it, as for any new device. Items in the account don't count as a sign, against what was suggested here first: an account without teams has no list either, so every new
device of it would have to wait. This relies on the new device's clock: one that is far behind doesn't notice.

### 6. Any user with a domain name can keep stalling the server

- **Where:** `apps/server/src/teams/ip-allowlist.ts` (`lookUp`, `known`)
- **Who:** any signed-in user who controls a domain
- **In `main`:** yes, the file is the same

A team can allow networks by host name. There is no limit on how many addresses a name may give. With 20 teams of 10 names each, and about 4,080 addresses for each name, one request a
minute blocked the whole server for 4.6 to 6.4 seconds each time. Another user's sync waited along (at rest: 53 to 102 ms). 200 such names also kept 78 MB of memory.

The answers came from a stand-in. Node takes answers of this size from a local DNS server; whether a real resolver passes them on wasn't tested.

**Fixed:** a name with more than 64 addresses of one kind lets nobody in, and its addresses aren't read. Names nobody asked for in an hour are forgotten. In the same test the server is now
blocked for 9 to 17 ms instead of about 5 seconds.

## Low: junk and its repair

| # | Problem | In `main` | Suggested fix |
|---|---|---|---|
| 7 | The trash page offers to delete items that can't be opened as "damaged, or put there by someone who had one of your sessions". It doesn't say that another device may still have the good copies. If the user deletes them first, that device drops its copies at its next sync, after a key change without any message (`trash.tsx`, `recoverFormer`). | yes | **Fixed:** the trash page and the team's settings say that they may be your own items, and to sync the other devices first. In My vault, after a key change, a live item that the server no longer has is kept as a refused change, unless a team has it now. Without a key change the device still drops its copies and says so: it can't tell them from items the user deleted elsewhere. |
| 8 | The copies that round eleven keeps after a key change can't be found outside the web app. Android and the extension name no item, and show only a count after the second sync. Items that are also in the trash aren't shown at all. On the web, "Discard" drops such a copy without asking (`handlers.ts`, `vault-data.ts`, `vault.tsx`). | no, new | **Fixed:** all three apps list them by name, with the reason and whether the item is in the trash; the extension and Android for all vaults at once, the web app for the open one. "Save again" puts one back, in the trash too. "Discard" asks first. |
| 9 | Locking the vault during the first sync after a team's key change drops the kept copies without a word. An attacker can't time this (`recoverFormer`). | worse: always lost | **Fixed:** what such a sync replaced is kept with the cache until the check has run, also through a restart. |
| 10 | Junk that is also in the trash of a full vault makes devices repair it for ever. For 3 items the list of refused saves grew from 6 to 33 in four rounds, with 36 writes to the server each round. It stops when there is room (`sendAgain`). | no, new | **Fixed:** a copy the server refused isn't sent again. It waits for the user, who can save it again once there is room. In the same test the list stays as long as it was after the first sync, without further writes. |
| 11 | A team member can use the repair to use up a colleague's hourly write limit: after 69 junk saves My vault couldn't save for about an hour, and the removal of that member had to wait too. Tested at 1/256 of the real size (`sendAgain`, `sync-gate.ts`). | no, new | **Fixed:** My vault has its own share of the hourly limit. A device puts junk right three times an hour for each item (twice in the trash), and an older save ten times; then its copy waits for the user. In the same test My vault keeps saving and the member is removed at once. What is left: the teams and extra vaults still share one limit, so junk in several large teams can hold up the others for an hour. |
| 12 | Repaired items count towards the storage of whoever repairs them, also after leaving the team. The owner of four full teams can use up someone's 256 MiB for good. New items in other teams and extra vaults are then refused, and key changes can be too (`vault/routes.ts`, `rotate.ts`). | partly | **Fixed:** a team item that gets smaller keeps the room it had for 30 days, for whoever it is charged to. A good copy put back within that room costs nobody anything. What someone really added still counts after they leave: otherwise leaving would be a way round the limit. |
| 13 | Junk over other people's items, and then filling the room that frees up, still blocks the key change that removes a member: 3 of 3 tries. They do lose access at once. Round eleven's fix 1 doesn't cover this (`rotate.ts`). | yes | **Fixed:** the room of an item with junk over it can't be taken by others, so the good copy still fits, also in the key change that removes the member. That goes for junk saved after the update. |

## Low: teams

| # | Problem | In `main` | Suggested fix |
|---|---|---|---|
| 14 | An admin with a changed app, together with a hostile server, can put their own keys under another admin's name. After being removed they still read new items, and can take another admin out of the list. Only the admin whose name was used gets a warning, and the server can hold that back. With an honest server the removal stops and asks for a new check (`signed-roster.ts`, `rotation.ts`). | yes | **Fixed:** a device remembers who put another key in whose entry of the list. Removing that admin stops their access at once, names the people whose key they changed, and waits until the safety number is checked again with them, or they are removed too. The person shows their code on the team's page in the web app. A device that wasn't there reads it from the older lists, which a hostile server can leave out. Someone the admin added themselves isn't named. |
| 15 | "Someone you removed from this team is a member now" is hidden by any sync error in the extension, and by the code on Android too. The design says no app does that (`team-warning.ts`). Tested with a stand-in for the team. | yes | **Fixed:** all three apps show it with the other warnings, with the team's name, next to whatever else the team reports. |

## Low: server and sign-in

| # | Problem | In `main` | Suggested fix |
|---|---|---|---|
| 16 | One write with a stolen session can push the newest vault list out of the history, on a day with 3 or 5 other changes. A vault made that day then stays closed on a new device, until it is accepted by hand in the web app. No item is lost (`space-lists.ts`). | yes | **Fixed:** the last list each session wrote on a day is always kept, however short it stood. |
| 17 | The hourly write limit misses the vault list, moves to a team, team notes and key changes. With the limit used up, 300 of 300 vault lists were still taken. The attacker has to send at least half of what is written, and no full disk was shown (`account/routes.ts`, `vault/routes.ts`, `teams/routes.ts`). | yes | **Fixed:** vault lists have an hourly limit of their own (64 MiB a session, each counted twice), so junk in a team never keeps a list from being saved. Moves and team notes count like a save in that team. Key changes of teams have their own limit (1 GiB a session). One that removes a member goes over it: 60 key changes an hour stay the limit there. An account's own key change already had an upload limit. |
| 18 | Each sync carries the vault list without counting it: 400 syncs sent 105 MB with the limit used up (`vault/routes.ts`). | yes | **Fixed:** the vault list counts towards what a session may fetch, in a sync and in the answer to a refused save. |
| 19 | Someone with the same address and master password on two servers can lose the account on one of them to the other, if that one is hostile. It passes on the honest server's sign-in settings and gets a login key that works there. In the test it replaced the password and the recovery key, so the owner was locked out. It can't open the vault without guessing the password (`core/src/account.ts`). | yes | **Fixed with a text only:** the apps say to use a master password that isn't used for another server or region, where a new one is chosen (web) and where people sign in (extension, Android). The login key still isn't tied to the server: that changes how every account signs in. |
| 20 | One long error message from a hostile server freezes the app: 20,000 characters took 3.3 seconds, against 0.02 for ordinary text, and twice the length takes four times as long. Measured in Node (`server-message.ts`). | yes | **Fixed:** only the first 800 characters of a message are looked at. |

Finding 17 is what is left of round eleven's finding 3, which was Medium. It is Low here because a few small requests can no longer cause large writes.

## Noticed, not counted as findings

- **Imports leave things out without saying so:** attachments and history from KeePass, passkeys and earlier passwords from Bitwarden, files and SSH keys from 1Password. A field named `PASSWORD` in
  KeePass replaces the real password. The export file still has everything. Reproduced.
- **An own team as "lost vault":** a hostile server can get a team that waits for its check offered as your own lost vault. Accepting it takes a click past a red warning. Reproduced.
- **The backup's health check** says healthy for 26 hours after each restart, also when the newest backup is days old. Reproduced with a stand-in.
- **`docs/deploy.md`** puts a database dump in the checkout, and `*.dump` isn't in `.gitignore`. From reading only.
- **Sign-up** is about 10 ms faster for an address that has an account. Each try mails that address, and a real mail server may hide the difference.
- **After sign-out** the extension keeps the email address, user id and last chosen vault. The web app doesn't. Reproduced.
- **Team names** can hold characters that turn the reading direction around, which garbles warnings that name the team. Reproduced.
- **Holding a team** for a key change isn't in the activity log. From code only.
- **The export page** says items that can't be opened were "created by a newer app version". Reproduced.

## What to do until the fixes are out

- **To leave a team:** ask an admin to remove you.
- **After a stolen session:** first unlock Vault on every device that still has your items, and let it sync. Only then change the password or re-encrypt, and do it on the device with the newest items.
- **Items that can't be opened:** don't delete them before all your devices have synced.
- **More than one server or region:** use a different master password on each.

## Suggested order

All findings are done. Left for later: tie the login key to the server (finding 19).

## Held up

- **1,040 team calls by people without the right to them,** such as suspended, removed and demoted ones: all refused, nothing changed. The same for 192 calls with ids of other accounts.
- **428 batches of six team actions at once:** there was always an admin left, no mixed keys, no gap in the member lists.
- **A hostile server against devices that know the team:** 1,950 random runs with old and forged keys and lists. Nothing leaked.
- **Changes of password, recovery key and account key at once:** 40 batches. No session outlived a change it shouldn't have.
- **Two-factor codes and wrong passwords at once:** a code worked once, and the lock held.
- **Encryption:** 17,292 wrong combinations of place, role and version refused.
- **Website addresses:** 1.5 million pairs. None matched another real site.
- **The extension:** 60 of 60 messages from the wrong sender refused, and no login filled on another site or after the page had changed.
- **Delta syncs:** 365 rounds of random changes at once. Always the same as a full sync.
- **Random sync runs:** 1,500 with junk and 250 without. All devices ended the same. With junk, 25 password versions were lost: all had junk saved over that same item, and
  they fit finding 2 or 3. 19 more were conflict copies that the simulated user deleted by emptying the trash. Eight logs were read in full, the others sorted by pattern. Without junk nothing was lost.
- **The existing tests:** 745 on the server, 812, 462 and 55 in the packages, 388 in the extension, 495 in the web app, 394 in the Android app. All pass. `static.test.ts`, which can't run on Windows, passes in Linux (12).

## Not covered

- The live server, Cloudflare, a real phone, and the real extension installed in a browser.
- Android screens and native code were only read. Its data layer, auto-lock and address checks were run.
- Findings 3, 5, 7, 8, 9, 14, 15 and 20 were reproduced with the tests' stand-in for the server, not with the real one. For 12 and 13 most of the storage was filled directly in the database.
- Known problems in dependencies: no outside service was asked.
- Disk use and speed on a real server. All measurements were on a busy PC with a database in memory.
- Old and new app versions next to each other.

## Accepted risks, not checked again

AR-1, the email-wide lock: see [accepted-risks.md](accepted-risks.md).
