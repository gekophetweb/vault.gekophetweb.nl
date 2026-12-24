# Security audit: login and teams

- **Date:** 2026-12-24 (fifth round)
- **Code:** `develop` at `e255fb7`
- **Method:** five agents audited separate areas in parallel; the main session then checked every finding against the code
- **Status:** fixed in the working tree on 2026-12-24, each with a regression test. **The live server and the released apps still have these problems until the fixes are deployed and new versions are built, and this repository is public.**

## Summary

| Severity | Count |
|---|---|
| Critical | 0 |
| High | 0 |
| Medium | 0 |
| Low | 9 |

No way was found to get around sign-in, 2FA, recovery or team roles, or to read another user's vault without the help of
the server.

What was built is in the design (`docs/superpowers/specs/2026-11-26-password-vault-design.md`, "fifth round: login and teams").

**Evidence** is one of:

- **Reproduced twice:** by an agent and again by the main session.
- **Reproduced:** by an agent; the main session confirmed the code path by reading, and its own test failed before the fix.
- **Code reading:** not run before the fix.

## Findings

### 1. Signing out of a locked extension leaves the session open at the server

- **Where:** `apps/extension/src/session.ts` (`doSignOut`)
- **Evidence:** reproduced

A lock seals the refresh token under the account key, so the sign-out had nothing to send. The error was swallowed and the
extension said it had signed out. The session stayed valid for up to 30 days.

**Fix:** a sign-out token that can only end its own session, and a notice when the server didn't confirm the sign-out.

### 2. A removed member can read new passwords through an unbound check code

- **Where:** `packages/vault-client/src/account.ts` (`checkWithAdmin`, `checkAgain`, `checkMember`)
- **Who:** a removed member who works with whoever controls the server, and a member who signs in on a new device
- **Evidence:** reproduced twice

The code of a confirmation says how new the team's list is, but only if the server names the list. Left out, the member's
device fell back to a code without it. The admin's "Check with" shows exactly that code, so an honest check between two
honest people passed while the server showed the member the team from before the removal. What the member then saved was
encrypted with the key the removed person still has.

**Found while fixing:** refusing the missing number wasn't enough. A server that shows the member as confirmed already gets
the same result by another path, as that check had no list in it at all. Both are closed.

**Fix:** no check without a list number, and "Check with" is tied to the newest list on both sides.

### 3. The extension hides team labels when the chosen team is gone

- **Where:** `apps/extension/entrypoints/popup/screens/Main.tsx`
- **Evidence:** reproduced twice

It lists all vaults then, without saying whose each row is, so an item planted by a team member looks like your own.

**Fix:** labels whenever the chosen vault isn't there.

### 4. "Open website" can open another site than the row shows

- **Where:** `apps/web/src/components/ItemList.tsx` (`webHref`)
- **Who:** a member of a shared team
- **Evidence:** reproduced twice

`https:///evil.example` shows no host in the row and opens evil.example.

**Fix:** no link unless the row shows its host, and the menu names the host.

### 5. A stolen session can keep the owner from re-encrypting

- **Where:** `apps/server/src/account/key-rotation.ts`, `apps/server/src/teams/routes.ts` and `members.ts`
- **Evidence:** reproduced twice for re-encrypting; the team limits by code reading

These limits were per account, so requests of one stolen session used them up, also for an hour after it was signed out. It is
what the owner needs most after a theft.

**Fix:** a limit per session, and three times that per account. *What remains:* three stolen sessions together can still use up
the account's.

### 6. A malformed 2FA label stops a CSV export and Android's edit screen

- **Where:** `packages/core/src/totp/otpauth.ts` (`toOtpauthUri`)
- **Who:** a member of a shared team
- **Evidence:** reproduced twice

Half a surrogate pair in the label or issuer made `encodeURIComponent` throw. One such item stopped the export of the whole team.

**Fix:** it is written as U+FFFD.

### 7. A sign-out in another tab can leave the account record behind

- **Where:** `apps/web/src/session.ts` (the `storage` listener, `rotateNow`)
- **Evidence:** reproduced

A re-encryption running in one tab wrote the account record back after a sign-out in another. With that record the master
password can be guessed offline. A save under way did the same with a vault, without the record.

**Fix:** the tab waits for what it was writing and clears it, unless someone signed in again.

### 8. A new team key can go to someone who isn't in the new member list

- **Where:** `packages/vault-client/src/rotation.ts`
- **Who:** a former admin who planted an entry in a list from before 0.1.32
- **Evidence:** reproduced twice

An entry that only differs from an id in capitals counted as a confirmed member for the key, and was left out of the list.

**Fix:** such an entry stops the key change, and recipients and list are compared before anything is sent.

### 9. A team's key links have no limits

- **Where:** `apps/server/src/teams/routes.ts` (`GET /:id/key-links`)
- **Evidence:** code reading

Every key change adds a link for good, and each request read all of them, without a turn or a budget.

**Fix:** pages, a sync turn and an hourly share, as the member lists have.

## Before release

- **Finding 2 needs the new app on both sides.** With an older app on one side, the digits of "Check with" never match.
  Confirming a new member works as long as the admin's app is 0.1.36 or newer; with an older one the member is told so.
- **Finding 1 needs the new server first.** On an older server the extension says that it isn't sure.
- The server can go live before the apps: everything it adds is optional for older apps.
