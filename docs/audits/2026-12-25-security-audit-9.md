# Security audit: login and teams

- **Date:** 2026-12-25 (ninth round)
- **Code:** `develop` at `34b9d86` (0.1.43)
- **Method:** six agents audited separate areas in parallel; the main session ran the reproduction of every finding again and wrote the fixes
- **Status:** fixed on `feature/security-round-nine`, except finding 5, which is accepted and documented. **The live server and the released apps still have these problems until the fixes are deployed and new versions are built, and this repository is public.**

## Summary

| Severity | Count |
|---|---|
| Critical | 0 |
| High | 0 |
| Medium | 1 |
| Low | 14 |

No way was found to get around sign-in, 2FA, recovery or team roles, or to read a vault. Most findings are about damage by someone with
a stolen session, or gaps left by the fixes of round eight. What was built is in the design
(`docs/superpowers/specs/2026-11-26-password-vault-design.md`, "ninth round: login and teams").

## Medium

### 1. A stolen session can lock the owner out for good

- **Where:** `apps/server/src/account/routes.ts` (`PUT /sign-key`), `packages/vault-client/src/account.ts`
- **Who:** someone with a session, without the master password, on an account that has no signing key yet

Accounts made before signing keys existed, or never opened since, have none. The first one stored was never replaced, and every app
refused the whole vault when it wasn't the owner's. Re-encrypting the vault needed the signing key as well, so there was no way back.

**Fix:** the vault opens, without the ability to change teams, and the apps say why. The owner replaces the key in the web app under
Settings > Security, with the password and the 2FA code. A device that had a signing key before still refuses another one.

## Low: sign-in and sessions

| # | Problem | Fix |
|---|---|---|
| 2 | Sign-ups for an address with an account, and first signed team changes, each held a database connection while they waited for that account. Ten were enough to make everybody wait. | They wait in turn, without a connection. |
| 3 | A thief's network became a known one again once their session was cleaned up, a day after they signed out. The owner's password change then didn't bring the mails back. | Networks belong to the account, and all but the current one are marked. |
| 4 | The right recovery key, or the right master password behind a stolen session, left no trace when the 2FA code was missing or wrong. | Both are logged and mailed, at most once a day. |
| 5 | The email-wide lock shows whether an address has an account, or that its owner just signed in. | **Accepted.** Without the exemptions behind it, an outsider could keep the owner out. Documented. |
| 6 | A sign-out waited for a running sync without a limit. A server that didn't answer kept the tokens and the encrypted vault on the device, also when the app said "signed out". | It clears the device without waiting for the server. |
| 7 | Web: unlocking during such a sign-out left the vault open in memory behind the sign-in page. | Nothing can be unlocked during a sign-out. |
| 8 | API answers could be kept in the browser's disk cache, with the addresses of team members in them. | `Cache-Control: no-store`. |

## Low: teams and items

| # | Problem | Fix |
|---|---|---|
| 9 | One slow key change upload with a stolen session kept the owner from changing any team's key, and so from removing someone. | One at a time per session, three per account. |
| 10 | A key change under a hold could still be stopped, by a request that changed nothing or by a member changing their own account key. | The first no longer counts as a change. The second waits. |
| 11 | Stopping someone's access, giving it back, removing someone and leaving weren't signed, so an admin's session could shut everybody else out. | They are signed, like the other team changes. |
| 12 | One stolen session could push the user's real list of teams and vaults out of the history that round eight added. | The history is kept per session that wrote the list. |
| 13 | A team closed because its history was replaced opened again after the server left it out of one list. | The mark is kept until a new check. |
| 14 | A vault taken back by hand after an account-key change stayed on a key the old account key opens. | It gets a new key right away. |
| 15 | An address with a percent-encoded host was still suggested and filled on the site it hides. | It never matches a site and gets no link. |

## What remains

- **Finding 1:** the owner can replace the key only in the web app. Until then the extension and Android open the vault, but can't change teams.
- **Finding 4:** someone who uses a stolen session from the owner's own network is logged, not mailed.
- **Finding 6:** changes that weren't sent yet are lost at a sign-out, as before. The app asks first.
- **Finding 9:** someone who copied the owner's own session, not another one, can still take its place for an upload.
- **Finding 12:** a list replaced more than 35 days ago is gone, also when only junk came after it.

## Before release

- **The server can go first,** with the web app it serves. It adds migration `0030`. For networks the owner signed in from without a session
  there today, the next sign-in may be mailed once more.
- **Finding 11 affects apps that are out now.** Version 0.1.43 signs its other team changes but not these four, so after the server
  update it gets "update the app" when removing someone or leaving a team. Release the extension and the Android app together with
  the server, or soon after.
- **Findings 1, 6 and 13 to 15 also need the new extension and Android app,** where they apply. Finding 7 is only in the web app. The rest
  need only the server.

## Tested

Each fix has regression tests, 19 new test files in all. Every one of these passed on the final code:

- 3,259 unit and integration tests: server 722, web 493, extension 381, Android 390, `vault-client` 756, `core` 462, `api-client` 55
- 214 tests of the Android screens
- type checks, lint, the React version check, and the Chrome, Firefox, web and server builds

Not all in one run: with everything running at once, slow tests of the server, `vault-client` and the web app ran out of time. They passed when
run again with less at the same time. The 12 tests of `static.test.ts` need symlinks, which this Windows account may not make, and ran in
a Linux container.

## Not covered

The live site, Cloudflare, a real phone and an installed extension were not tested. No Android app was built. The browser end-to-end
tests (`docker/e2e.sh`) were not run in this round.
