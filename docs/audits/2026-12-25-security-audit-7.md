# Security audit: login and teams

- **Date:** 2026-12-25 (seventh round)
- **Code:** `develop` at `f3e4faa` (0.1.41)
- **Method:** five agents audited separate areas in parallel; the main session then ran the reproduction of every finding again
- **Status:** fixed in the working tree on 2026-12-25, each with a regression test that failed before the fix. **The live server and the released apps still have these problems until the fixes are deployed and new versions are built, and this repository is public.**

## Summary

| Severity | Count |
|---|---|
| Critical | 0 |
| High | 0 |
| Medium | 3 |
| Low | 15 |

No way was found to get around sign-in, 2FA, recovery or team roles. What was built is in the design
(`docs/superpowers/specs/2026-11-26-password-vault-design.md`, "seventh round: login and teams").

Findings 8, 9, 10, 17 and 18 are gaps left by fixes of earlier rounds.

## Medium

### 1. A stolen session can keep the owner out

- **Where:** `apps/server/src/account/routes.ts` (`DELETE /sessions/:id`)

It could end each new session as soon as the owner signed in, so the owner couldn't sign it out or change the password for up
to 30 days. Only the recovery key helped.

**Fix:** a session ends itself and older ones; ending a newer one takes the password (and the 2FA code when on).

### 2. One team item can stop a team's sync

- **Where:** `packages/core/src/item.ts`, `packages/vault-client/src/vault.ts` (`judge`)
- **Who:** a member of a shared team

An item with extremely deep nesting made every device that already held it stop syncing the team. An admin on such a device
couldn't finish removing that member.

**Fix:** at most 32 levels, and a row that can't be compared no longer stops the others.

### 3. One account can slow the server for everyone

- **Where:** `apps/server/src/teams/members.ts`, `routes.ts`, `apps/server/src/account/routes.ts`

50 "remove member" requests on one's own team took a database connection each while they waited for the same row. Another user's
sync went from 24 ms to 902 ms.

**Fix:** these routes take the account's turn for writes, as saving items does.

## Low: sign-in and sessions

| # | Problem | Fix |
|---|---|---|
| 4 | A NUL character in the device name failed the sign-in after its network was remembered, so the real one after it sent no "New sign-in" mail. It takes the password. | The name is made plain text, and the network is only remembered together with the session. |
| 5 | A stolen session allowed about 90 guesses of the master password an hour from many networks, without a lock or a mail. | 10 wrong passwords or codes end the session, and the owner is mailed. |
| 6 | A stolen session could fill the personal vault with junk. The trash counts, so the owner couldn't add anything for 30 days. | The trash of My vault can be emptied, with the password, and the items the key doesn't open with it. |
| 7 | An extension that locked during a sync said "Your session ended", while the session stayed open and its token stayed in the browser. After a change of server that token could go to the new one. | A lock stays a lock. A change of server ends what is left at the old one and removes its tokens. A sign-in ends the session before it. |
| 8 | Web: a slow sign-out in one tab also signed out who signed in meanwhile in another. **Found while fixing:** for the same user it could end the new session at the server too. | A sign-out only touches its own session. |
| 9 | Web: a sign-out during a sign-in in another tab left the account record behind, with which the master password can be guessed offline. | The sign-in stops and what it wrote goes. |

## Low: teams

| # | Problem | Fix |
|---|---|---|
| 10 | A stolen session could block the owner's saves in a team for up to an hour, also after it was signed out. | The limit is per session, with three times as much for the account. |
| 11 | A closed account (signed out, or locked) still wrote its team record when an answer came late. A hostile server with a removed member could bring back an older one that way, so new items used a key that person still has. | A closed account writes nothing. Signing out waits for what was being written. |
| 12 | An admin could close a team for everyone with one crafted member list, and nobody could then remove them. | A list its signer isn't in is refused and the team stays open. An admin who changed their own key in the list can be removed by another one. |
| 13 | After an admin changed their account key, a member could be told to check with the wrong admin, so the codes never matched. No attacker needed. | One rule for who checks, used on both sides. |
| 14 | A hostile admin could leave someone as the last admin of a team they can't reach, with an address list of their own. That person couldn't leave the team or delete their account. | The last admin can delete the team from any network, with the password (and 2FA code). |
| 15 | A member being removed could delay the key change that removes them, by changing their own key each time. | That no longer raises the team's revision. |
| 16 | The nesting of finding 2 also emptied the extension's list and broke the web app's JSON and encrypted exports. | See 2. |
| 17 | "Open" in the extension and on Android accepted addresses that hide their host, such as `https:///evil.example`. | No button for those, and the host it opens is shown. |
| 18 | Android's folder menu left out the team label when every folder was one team's. | A team's folder always has it, also on the closed button and read aloud. |

## What remains

- **Finding 12:** when that admin also changed the team key, or another admin's list came after theirs, the removal can't be
  finished. Their access is stopped (suspended), but the team stays closed for the other admins, as a list may be only one key
  version past the one before.
- **Finding 10:** three stolen sessions together can still use up the account's share.

## Before release

- **The server can go first,** with the web app it serves. What it adds is optional for older apps. A page of the web app that was
  open already can't sign out a session newer than its own until it is reloaded.
- **Findings 2, 7, 11 to 13 and 16 to 18 also need the new extension and Android app,** where they apply.
- **Finding 13 needs the new app on both sides,** the member's and the admin's.

## Not covered

The live site, Cloudflare, a real phone and an installed extension were not tested.
