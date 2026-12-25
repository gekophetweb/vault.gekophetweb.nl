# Security audit: login and teams

- **Date:** 2026-12-25 (eighth round)
- **Code:** `develop` at `830320c` (0.1.42)
- **Method:** six agents audited separate areas in parallel; the main session ran the reproduction of every finding again, reviewed every fix and tested them together
- **Status:** fixed on `feature/security-round-eight` on 2026-12-25, except finding 11, which is accepted and documented. **The live server and the released apps still have these problems until the fixes are deployed and new versions are built, and this repository is public.**

## Summary

| Severity | Count |
|---|---|
| Critical | 0 |
| High | 0 |
| Medium | 5 |
| Low | 18 |

No way was found to get around sign-in, 2FA, recovery or team roles, or to read a vault. Most findings are about damage: what
someone with a stolen session, or a hostile team member, could destroy or block. What was built is in the design
(`docs/superpowers/specs/2026-11-26-password-vault-design.md`, "eighth round: login and teams").

Finding 5 is a gap left by the fix of finding 6 of round seven.

## Medium

### 1. A stolen admin session can ruin a team for good

- **Where:** `apps/server/src/teams/rotate.ts`, `rosters.ts`, `members.ts`
- **Who:** someone with an admin's session, without the master password

One key change filled with junk replaced the team's key and every item. One junk member list, sent as a role change, blocked every
later change. The server can't tell junk from ciphertext.

**Fix:** the app signs these requests with the account's signing key, which a session doesn't have. Once an account has signed
once, unsigned ones are refused. The app does that by itself at its first sync. An admin's app replaces a junk list that was made
with their own session. **Found while merging:** emptying a team's trash needed neither password nor signature, so a session could
trash every item and then delete it for good. That is signed now too.

### 2. A stolen session can make extra vaults and teams close for good

- **Where:** `apps/server/src/account/routes.ts` (`PUT /space-list`), `packages/vault-client/src/space-list-sync.ts`

It could overwrite the encrypted list of teams and vaults with junk. When no device still held the real list, the user's extra
vaults never opened again.

**Fix:** the server keeps replaced lists for 35 days, chosen so that a burst of junk can't push out the real one. A device that has
none takes the newest version that opens, and says so. For a list that is already lost, the Teams page in the web app offers to
accept a vault only the user is in, after a warning.

### 3. A planted team blocks "Re-encrypt vault" and account deletion

- **Where:** `apps/server/src/teams/routes.ts`, `packages/vault-client/src/account-rekey.ts`, `apps/web/src/routes/teams.tsx`

A team made with a stolen session and a junk key never opens. No screen listed it, and the vault couldn't be re-encrypted while it
was there, even after a password change.

**Fix:** the Teams page lists teams whose key doesn't open, with Delete (password and 2FA code) or Leave, and the refusals point there.
Teams closed for another reason, such as a check, aren't in that list.

### 4. "Empty trash" deletes what its owner never saw

- **Where:** `apps/server/src/vault/purge.ts`, `apps/web/src/routes/trash.tsx`

A stolen session could move live items to the trash just before the owner emptied it. They were gone for good, with the owner's own
password.

**Fix:** only what the device had synced is deleted, in My vault and in teams. In My vault, the web app syncs first and asks again when
something came in.

### 5. A member can fill a team with junk no admin can remove

- **Where:** `apps/server/src/teams/routes.ts`, `apps/web/src/routes/team-settings.tsx`

Rows no key opens count towards the team's limits, aren't shown anywhere and stayed after the member was removed.

**Fix:** team settings show how many there are, and an admin can delete them with the password.

## Low: sign-in and sessions

| # | Problem | Fix |
|---|---|---|
| 6 | Requests for an account-key change waited for one row with a database connection each, which slowed the server for everybody. | Changes of one account wait in turn, without a connection. Password, 2FA, recovery and feedback routes too. |
| 7 | After a year without a sign-in, a sign-in from a new network sent no mail: the log it was looked up in is only kept for a year. | The account itself remembers that it was used. |
| 8 | A thief's network stayed a known one after the owner signed their device out or changed the password, so their next sign-in sent no mail. | The next sign-in from there is mailed again. |
| 9 | From more than nine addresses, all of them could go on guessing one password: 54 in the test. | A weekly total that a sign-in doesn't start over. At most nine go on. |
| 10 | Someone who knew the master password but not the 2FA code left no trace. | It is logged. The owner is mailed after 15 minutes, at most once a day, when it was from a network they don't use and no sign-in followed. |
| 11 | Asking for an account's salt now and then shows whether the account exists: a real salt changes with the password. | **Accepted.** The app needs the salt before it can prove anything. Documented. |

## Low: teams

| # | Problem | Fix |
|---|---|---|
| 12 | A member who saves every second kept every key change from landing, and so their own removal, without the admin hearing why. | An admin's app can hold the team for its key change, for about half a minute, with a gap before the next. |
| 13 | Removing an admin could leave another member on the old key for good, without a word. No attacker needed. | The removal builds on the removed admin's last list. A device whose list was replaced closes the team and asks for a new check. |
| 14 | A junk list after changing their own key made an admin impossible to remove. | An unreadable list no longer stops the removal. The server still refuses to replace a list of someone who stays. |
| 15 | The "Remove" button went away when that admin also made themselves a member. | It no longer depends on who to check with, and the page names both people. |
| 16 | A member who never checked was sent to an admin who had left. | One rule for who checks, for them too. |

## Low: items and apps

| # | Problem | Fix |
|---|---|---|
| 17 | A member could fill an item with a field no app shows, and nobody could save it any more, not even with a new password. | At most 8 KB of unknown fields is kept. An item that is too large is refused at once, with a clear message. |
| 18 | A few hundred full items could make the extension's list larger than a browser message may be, so no list came at all. | The list holds only what it shows, without passwords. An item is fetched when it is opened, edited or copied. |
| 19 | Android showed look-alike hosts in their own letters, such as one with a Cyrillic "a". | It shows and opens the `xn--` name, as a browser does. |
| 20 | Addresses that hide their host were still suggested, and filled, in the extension. | They never match a site. |
| 21 | A failed or cancelled sign-in left the account record behind, with which the master password can be guessed offline. | What it wrote goes, unless the device already held that account. |
| 22 | Android kept the token of the former server after a change of server, and sent it to the new one. | It is forgotten first, and that session is ended at its own server. |
| 23 | Web: a sign-out could remove the tokens of a newer session without ending it. | That session is ended too, or the page says it couldn't be confirmed. |

## What remains

- **Finding 1:** a team already hit by a junk key change can't be repaired. An account that only uses old apps isn't protected
  until a new app has synced once. Saving over items isn't signed: a member's session can still do that, as a member can.
- **Finding 1:** a copied signed request can be sent again until its access token ends, 15 minutes at most. That only matters for the
  team's name, notes and networks, for role changes without a member list, and for holding a team's writes, within its limits; the
  others can't be repeated. *(Corrected in round nine: holding was left out here.)*
- **Finding 1:** on an account that has no signing key yet, a stolen session can still store one of its own. The owner's devices refuse
  it. *(Corrected in round nine: re-encrypting did not replace it, and the owner was locked out. See finding 1 of that report.)*
- **Finding 2:** a team, or a vault with other people in it, can't be accepted by hand. An admin has to check with the user or invite
  them again.
- **Finding 9:** an owner who types five wrong passwords on a new network during such an attack waits 24 hours there, and each further
  try starts that over. Networks they use, and recovery, aren't affected.
- **Finding 13:** a device that was stuck and restarted before this update has to sign out, sign in and check again.
- **Finding 17:** an item can still be filled with visible fields. The message then says what to shorten.
- **Findings 2, 3 and 5:** accepting a vault, removing such a team and deleting junk rows are only in the web app.

## Before release

- **The server can go first,** with the web app it serves. It adds migration `0029`; what it adds to the API is optional for older apps.
- **After an account has opened a new app once, its older apps can't change teams any more.** They get "update the app" for key changes,
  confirming, roles, name, notes, networks and emptying the trash. Items still work. So release the extension and the Android app
  together with the server, or soon after.
- **Finding 2 protects from the moment the server is updated:** earlier lists weren't kept.
- **Findings 1, 2, 12 to 14, 16 to 18 and 20 to 22 also need the new extension and Android app,** and 19 the new Android app, where
  they apply. Findings 6 to 10 need only the server.

## Tested

Each fix has regression tests, 18 new test files in all. Everything was run on the merged code:

- 3,207 unit and integration tests: server 698, web 484, extension 376, Android 387, `vault-client` 748, `core` 459, `api-client` 55
- 214 tests of the Android screens
- type checks, lint, the React version check, and the Chrome, Firefox and web builds
- the 6 browser end-to-end tests (`docker/e2e.sh`), against the production images

## Not covered

The live site, Cloudflare, a real phone and an installed extension were not tested. No Android app was built. The limit of 64 MiB in
finding 18 comes from the browser's documentation; the test measures the size of the list instead.
