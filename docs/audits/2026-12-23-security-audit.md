# Security audit: personal and team vaults

- **Date:** 2026-12-23 (third round that day)
- **Code:** `develop` at `556eb54`
- **Method:** six agents audited separate areas in parallel; the main session then checked every finding against the code
- **Status:** fixed in the working tree on 2026-12-23, each with a regression test. L3 is fixed in part: see "What the fixes leave open". **The live server and the released apps still have these problems until the fixes are deployed and new versions are built, and this repository is public.**

## Summary

| Severity | Count |
|---|---|
| Critical | 0 |
| High | 0 |
| Medium | 7 |
| Low | 19 |

No way was found to read another user's vault, to get around sign-in, 2FA, recovery or team roles, or to break the
encryption.

The findings and suggested fixes below are as written before the fixes. What was built is in the design
(`docs/superpowers/specs/2026-11-26-password-vault-design.md`, "third round").

**Evidence** is one of:

- **Reproduced twice:** by an agent and again by the main session.
- **Reproduced:** by an agent's test; the main session confirmed the code path by reading.
- **Code reading:** not run.

## Medium

Listed in the order in which I would fix them.

### M1. Restoring or trashing an item on a device that is behind can destroy a newer password

- **Where:** `packages/vault-client/src/vault.ts:1474` (`pushItemState`), `:1173` (`asSent`), `:1628` (`pull`)
- **Who:** nobody hostile; this happens with an honest server
- **Evidence:** reproduced twice, in a personal vault. Team vaults use the same code.

Steps:

1. An item is in the trash. Device B restores it and saves a new password.
2. Device A hasn't synced since. It restores the same item and edits it twice.
3. Device A syncs. The new password is gone from the server and both devices, without a warning or a conflict copy.

With no edits on A, A keeps showing the old password after every sync, and a later edit there overwrites the new one.
The account-key change is also refused in that state, and syncing doesn't help.

**Cause:** a trash or restore request names no revision. When the answer holds newer content, the device keeps its own old
content but files it under the server's new revision. Later edits then look up to date.

**Suggested fix:**

- When the answer's content differs from the held copy, keep the held row at its old revision, don't move queued edits to
  the new one, and do a full pull. Queued edits then get their normal conflict and become conflict copies.
- Let `pull` also take an item at an equal revision when its content was judged acceptable, so affected devices recover.

### M2. A former admin can keep a hidden admin entry in the member list

- **Where:** `packages/core/src/signed-roster.ts:87` and `:107`; compare `packages/vault-client/src/account.ts:1888` and
  `:1913`, and `rotation.ts:409`
- **Who:** someone who was an admin once. Planting works on an honest server; using it later needs a hostile server. After
  a full removal it also needs a current member who passes on the newest list and key.
- **Evidence:** reproduced twice (the list checks by the main session, the whole attack by an agent)

Steps:

1. While admin, B signs a list that holds B a second time, with the user id in capitals and role `admin`.
2. The list check compares ids exactly and accepts both. The checks for hidden members compare in lower case and see one.
3. A demotes B. Only the normal entry changes.
4. B, now a member, signs valid lists as the second entry, including one that removes A.

**Suggested fix:**

- Accept only lower-case UUIDs in `membersCanonical`, and require the same when a list is signed.
- Decide what happens to a team that already has such an entry: name it to the admin and allow one list that removes it.
  Otherwise that team can't move on.

### M3. A check on a second device can lock a re-invited member out, or skip this morning's protection

- **Where:** `packages/vault-client/src/account.ts:1692` (added in `556eb54`)
- **Who:** case a: no attacker; case b: a hostile server
- **Evidence:** reproduced, both cases

The code decides by comparing clock times whether another device already finished the check.

- **a. Lock-out:** B is removed and invited again, and passes the check on a laptop. B's phone, not synced yet, opens the
  same check a minute later and finishes it after the admin confirmed B. The phone then demands a list that adds B *after*
  the one that did. That list never comes, on any device. Only removing and inviting B again helps.
- **b. Old key accepted:** if B's earlier check was made with the clock ahead, the protection is skipped. The server can
  put B back on an old team key that a removed member knows.

**Suggested fix:** don't use the clock. Another device finished the check only if the stored check changed since this one
started and names a newer list. Add tests for a *removed* member; the existing one covers a member who left.

### M4. A member can make later password changes to a team item undo themselves

- **Where:** `packages/core/src/item.ts:76` (`nextCount`), `olderSave`; `vault.ts` `keepNewer` and `sendAgain`
- **Who:** a team member with a modified app, with one write
- **Evidence:** reproduced twice. That it survives a team key change is code reading.

The member saves the item with the highest allowed save count. The next honest save starts again at 1, so the other
members' devices take it for an old copy and send the old password back. The person who changed it isn't told. After a
member is removed, that is exactly the password the team needs to change.

The design accepts that such a copy "looks newer until the new saves pass it", but they never pass it.

**Suggested fix:** treat a low count after one in the top range as a restart, so as newer. Also warn on the device whose
save was replaced. Until then: copy the item to a new one and delete the old one.

### M5. A team export can silently become an export of your personal vault

- **Where:** `apps/web/src/routes/export.tsx:48`
- **Who:** another admin who demotes or removes the user, or a server that hides the team, while the export form is open
- **Evidence:** reproduced for the encrypted format. The plain formats use the same variable.

An admin picks "Export this team" and types a password, often one that colleagues know. A sync then takes the admin role
away. The choice disappears without a message, the password stays, and the button now downloads "My vault" with that
password. The file name and success message are the same.

**Suggested fix:** tie the choice to the vault's id. If that vault can't be exported any more, stop, clear the passwords
and say so. Name the vault in the button, the message and the file name.

### M6. One account can stall the server for everyone with a DNS name that doesn't answer

- **Where:** `apps/server/src/teams/access.ts:42`, `teams/ip-allowlist.ts:195`, `account/routes.ts:269`,
  `vault/routes.ts:377`, `db/client.ts` (10 connections)
- **Who:** any account that controls the DNS of a domain
- **Evidence:** reproduced twice on a real Postgres, with a stand-in for the DNS

The check of allowed networks looks up host names while the request holds a database connection, for up to 2 s. The limit
of six waiting requests doesn't solve it. *Move to team* locks the user's row before that wait, and saving the space list
needs the same row, holds a connection while waiting and has no limit of its own.

Measured with one account, six teams, one move at a time and 12 parallel saves. Another user polled every 100 ms for 9 s:

| Situation | Requests answered in 9 s | Slowest |
|---|---|---|
| No attack | 73 | 71 ms |
| Same requests, DNS answers | 75 | 99 ms |
| DNS doesn't answer | 9 | 2,141 ms |

The agent rated this high. I rate it medium: it affects availability only, as with similar findings in earlier rounds.

**Suggested fix:**

- Look up the names before the transaction starts. Inside it, use only addresses already known.
- Limit how many account writes run at once per account, as `enterWrite` does for vault writes.
- Lowering the limit of six alone isn't enough: one waiting request is.

### M7. Unfinished uploads from one account can use up the server's memory

- **Where:** `apps/server/src/app.ts:69-71`
- **Who:** any signed-in user
- **Evidence:** reproduced twice, over real connections to a local server. Cloudflare may reduce this; that wasn't tested.

A body without a stated length is held in memory until it is complete. The account-key commit allows about 4.2 MB each,
with no limit on the number of uploads at once.

- 100 unfinished uploads held about 440 MB (main session).
- 300 held about 1.3 GB (agent).
- Other account routes have the same gap at 512 KB each: 100 uploads held about 84 MB.

**Suggested fix:** refuse account bodies without a `Content-Length`, limit uploads at once per account, and give commits a
shared memory budget with a minimum speed, as team key changes have. Check first that all three apps send a length.

## Low

### Vault data

**L1. Conflict copies multiply.** `vault.ts:2061` (`forkCopies`). Regression from `3b58bb5`. Every device makes its own
copy when two saves have the same count. With three devices and repeated saves, one item became 4, 16 and then 64. Nothing
is lost, but the vault fills up. *Reproduced twice.*
**Fix:** derive the copy's id from the item and its content so all devices make the same one, and cap copies per sync.

### Teams

**L2. A confirmation can add someone who is already listed.** `account.ts:1530`. The departure check runs only at the
start, not again when the list is reloaded after a conflict. The member then stays stuck at "waiting for check".
*Reproduced.*
**Fix:** repeat the check when the new list is built.

**L3. An old confirmation that never arrived can be used after a new invite.** `account.ts:1694`. A hostile server can put
the member on an old team key that a removed member knows. *Reproduced.*
**Fix:** bind each confirmation to a fresh value from the member's device. That changes the protocol; otherwise record it
as an accepted limit and warn when a passed check never led to a list.

**L4. A dropped connection hides the "member lists can't be checked" warning.** `team-space.ts:884`. The server only has to
break that one request. *Reproduced.*
**Fix:** warn when that request fails while others in the same sync succeed.

**L5. An unfinished removal can remove someone who was properly added again.** `account.ts:1300`, `:2553`. Happens when
another admin finished the removal and invited the person again. *Reproduced.*
**Fix:** drop the pending removal once a trusted list no longer holds the person.

### Web app

**L6. An unencrypted export can arrive after you left the page or chose "Encrypted".** `export.tsx:85`. *Reproduced.*
**Fix:** cancel on leaving or changing the choice, disable the choices while busy, and add a timeout.

**L7. A late answer to a password change overwrites the next user's record.** `session.ts:740`. On a shared browser, the
next user can't unlock until they sign in again. No secrets leak. *Reproduced; account deletion and "Revoke" have the same
pattern by code reading.*
**Fix:** pass the user id from the start of the request and stop when it changed.

**L8. "Revoke this device" doesn't mention unsynced team changes.** `settings-security.tsx:631`. It counts only the personal
vault, then deletes everything. *Reproduced.*
**Fix:** use `pendingCount()`.

**L9. A member can make a team unusable with deeply nested folders.** `FolderTree.tsx:10`. A chain of 1,999 folders makes
the page go blank. *Reproduced in Node; the exact depth differs per browser.*
**Fix:** build and show the tree without recursion or cap its depth, and add an error screen.

**L10. "Allowed networks" can be wiped when the list didn't load.** `team-settings.tsx:610`, server
`teams/routes.ts:688`. Saving the empty box allows every network. *Client side reproduced; server side by code reading.*
**Fix:** disable the box and Save until the list has loaded, and make `previous` required on the server.

**L11. Leaving during a recovery loses the new recovery key without a warning.** `recover.tsx:71`, `session.ts:997`.
*Reproduced.*
**Fix:** store an "unsaved recovery key" mark before sending, and show it at the next sign-in.

**L12. Items look deleted when the link names a team that is gone.** `item-editor.tsx:252`. Side effect of `556eb54`: the
list shows My vault, but each item says "Item not found". *Reproduced.*
**Fix:** send the user to My vault with a message that the team is gone. Keep the strict lookup.

**L13. Edits typed while "Move to team" is open are lost.** `item-editor.tsx:434`. *Reproduced.*
**Fix:** disable the move while there are unsaved edits.

### Extension and Android

**L14. The extension's protection against a clock set back doesn't work in Chrome and Edge.**
`apps/extension/src/alarms.ts:19`. The alarm that should notice it follows the same clock and stalls too. The clipboard
isn't cleared and auto-lock waits, for as long as the clock went back. *Reproduced with a simulation of Chromium's rule;
Chromium's source confirms it uses wall-clock time. Not run in a real browser.*
**Fix:** use a timer in the offscreen document, with the alarms as a fallback.

**L15. A refused save can disappear at sign-out.** `pendingCount` in all three apps (extension `session.ts:567`, mobile
`:609`, web `:676`) leaves out refused saves. The extension also doesn't show them. *Reproduced in the extension; web and
Android by code reading.*
**Fix:** count refused saves too, and show them in the extension.

**L16. On Android 7 to 10, another app can show a fake unlock screen inside the Vault's task.** `app.config.ts`:
`MainActivity` sets no `taskAffinity`. *Code reading; no test app was built.*
**Fix:** set an empty `taskAffinity`, or require Android 11.

**L17. Android can show a folder name from another vault.** `app/item/[id].tsx:77`, `src/views.ts:52`. Only the label or the
filter is wrong; opening and saving are not affected. *Label reproduced; filter by code reading.*
**Fix:** look folders up by vault and id.

### Server

**L18. A request opened before a sign-out still goes through afterwards.** `auth/middleware.ts:14`. A thief with a stolen
session can hold requests open and finish them after the owner changed the password: an item was overwritten, a member
promoted and an accomplice invited. *Reproduced with a 20 s delay; the code allows up to 120 s.*
**Fix:** check the session again inside each write transaction.

**L19. Deleting an account can collide with a team's key change.** `account/routes.ts:364`, `teams/rotate.ts`. The database
stops one of them with an error. Nothing is lost. *Reproduced in 1 of 8 runs.*
**Fix:** try again automatically on a deadlock.

## Other observations

- **Old builds in the repository:** the committed extension and APK are 0.1.28, while the source is 0.1.30 and the newest
  release is 0.1.31. The install guides point to those folders, so new users miss later fixes.
- **Dependencies:** `pnpm audit --prod` reports 1 advisory for the server and web app and 7 for the Android project. None is
  reachable in the shipped apps: the first concerns AWS Lambda, the others only build and test tools.
- **Secrets:** none found in the committed builds or the git history.
- **Access test table:** it has no rows for reconfirm, suspend, member lists, empty trash, allowed networks, confirming
  admin and team export. Their checks are correct, but no table test guards them.

## What held up

- **Server access:** the role and membership check on every route, 2FA, recovery, and stolen-token detection.
- **Simultaneous requests on a real Postgres:** the last-admin rule, invites, the team limit, and key and password changes.
- **Encryption:** item, folder and key encryption, password settings, recovery keys and export files.
- **Apps:** autofill site checks, Android fingerprint unlock, and links and text from the server or other members.

The existing server tests ran on a real database: 553 passed and 12 were skipped. Those 12 are in `static.test.ts`, which
can't create a symlink on this Windows PC.

## Not checked

- The live server, Cloudflare, and a real phone or browser
- Upgrading a database that already holds data, and restoring a backup
- More than one server process at once
- The separate import formats in depth, and the feedback and admin screens
- The existing test suites of the web app, extension, Android app and shared packages, and the end-to-end tests

## What the fixes leave open

- **L3:** a hostile server can still deliver an old confirmation after a new invite. The member now gets a warning when they
  check with that admin. Closing it needs a protocol change.
- **M4:** a device that is offline while a save count wraps around can't tell which save is later.
- **M7:** an upload without a stated length isn't refused, as suggested, but reserves the largest size allowed. Item saves
  (up to 256 KB) still use the framework's own limit.
- **L14:** checked in Edge with an alarm an hour ahead, not by changing a computer's clock.
- **L16:** the setting is tested, not a build on an Android 7 to 10 phone.

## Suggested order

1. **Data loss and wrong recipient:** M1, M5
2. **Team trust:** M2, M3, M4, with L2 to L5
3. **Server:** M6, M7, L18, L19
4. **The other low findings**, starting with the ones that lose data: L8, L11, L13, L15

Each fix should come with a regression test that includes the variant found here. After that, new extension and Android
builds are needed: M1 to M4 are in code those apps share.
