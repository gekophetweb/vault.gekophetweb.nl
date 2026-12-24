# Security audit: personal and team vaults, fourth round

- **Date:** 2026-12-23 (fourth round that day)
- **Code:** `develop` at `54c72c6` (0.1.32)
- **Method:** six agents audited separate areas in parallel; the main session then checked every finding against the code
  and ran the reproductions again
- **Status (2026-12-24):** every numbered finding is fixed.
  - In 0.1.33: M1 and L13 to L15 (`2f89d4d`), M2, M3 and L1 (`cd8aa46`), M4, L7 and L8 (`767cb19`), and a review of these
    fixes that completed M3 and M4 (`b6a0b6d`).
  - In 0.1.34: L2 and L3 (`92b97c4`), L9 to L11 (`c3a88e4`), L4, L5 and most of L6 (`7571b60`), L12 (`c9afe44`),
    L16 (`95eb9fe`) and L17 (`ad8979d`).
  - In 0.1.35: "Start over" in the extension, part of L9 (`ec32aef`), `update.sh` (`f2f2b7a`) and the restore steps (`72e9bbe`).
  - In 0.1.36: the rest of L6 (`3165978`).
  - In 0.1.37: the database user, the Android version code, the old Firefox files and the dependencies.
  - In 0.1.38: the signature check in `update.sh` and the limit on item saves.
  - After 0.1.38: a review of these last fixes, the access test table, and the build and test tools.
  - The fixes in the apps and the server have regression tests; the shell scripts and the restore steps were tried by hand.

## Summary

| Severity | Count |
|---|---|
| Critical | 0 |
| High | 0 |
| Medium | 4 |
| Low | 17 |

No way was found to read another user's vault, to get around sign-in, 2FA, recovery or team roles, to become a team admin
without being one, or to break the encryption.

Most findings concern the third-round fixes (`95d35b2`): M1, M2, M3, L2 and L4 were introduced by them, and L1, L3, L5,
L7, L9, L10, L13 and L15 are cases they missed or side effects. In what follows, "third round M7" and the like are findings of
`2026-12-23-security-audit.md`.

**Evidence** is one of:

- **Reproduced:** by an agent's test, run again by the main session with the same result.
- **Code reading:** not run.

Client tests used the project's stand-in server. Server tests used a real Postgres and, for uploads, real connections on
localhost, without Cloudflare.

## Medium

Listed in the order in which I would fix them.

### M1. A few free accounts can stop everyone from changing a password or signing out a stolen device

- **Where:** `apps/server/src/security/uploads.ts:36` and `:115-155`, `apps/server/src/app.ts:69-74`
- **Who:** anyone with 2 to 11 ordinary accounts. Found by two agents independently.
- **Evidence:** reproduced

An account request reserves the length it *states* from a server-wide 64 MiB before a byte arrives, and may then send nothing
for 5 seconds. The attacker sends only headers and reconnects when cut off. These cut-off requests aren't counted by any rate
limit. A request without a body, such as "sign out this device", also reserves 512 KB.

| Attack, about 20 s | Other user refused | Sent by the attacker |
|---|---|---|
| 2 accounts, account-key change | 58 of 60 | 0.8 MB |
| 11 accounts, password change | 56 of 60 | 0.6 MB |
| 11 accounts, sign out another device | 40 of 40 | 2.2 MB |
| 2 accounts, password change or sign-out (control) | 0 | under 0.05 MB |

By code reading, 2FA, the recovery key, account deletion and the space list share the second budget. Someone with a copy of the
owner's own session token needs only four idle uploads to block these actions in that session; signing out itself still works.

It is medium because no data is exposed, but it blocks exactly what an owner must do after a theft.

**Suggested fix:**

- Count bytes received, or reserve in small steps as they arrive. This is the real fix; limits per account only raise the
  number of accounts needed.
- Reserve nothing for a request without `Content-Length` and `Transfer-Encoding`, or with length 0.
- Shorten the silent start to about 1 second, and count cut-off uploads against a limit per account.
- Check that the key change belongs to the session before reserving for its commit.

### M2. One team member can stop colleagues' changes from reaching the server

- **Where:** `packages/vault-client/src/vault.ts:2103` (`forkCopies`), `:1267` (`onItemConflict`), `:1315` (`keyChanged`),
  `:1345` (`staleKeyStop`)
- **Who:** a team member with a modified app, with two writes
- **Evidence:** reproduced

Since the third round, the id of a conflict copy follows from the item and its content, so every member can work it out.

1. The member creates an unreadable item under the id that a conflict copy of item X will get.
2. They save X with other content and the same save count.
3. Every device that held X makes its conflict copy, finds the id taken by something it can't open, and concludes that the team
   key changed. It stops sending.

From then on nothing that person saves in the team reaches the server, on any of their devices that held X. The message says
"waiting for the new key". It survives a restart and a real team key change. The changes stay on the device, and are lost if it
is wiped or signed out. The only way out found is to delete the unreadable item for good and restart the app.

Two variants, also reproduced:

- **Id taken in the member's own vault:** the conflict copy is refused with a false "you may have been removed from this team".
- **Folders, older code:** an unreadable folder name has the same effect while a colleague has a rename of that folder waiting.

**Suggested fix:**

- Don't conclude a key change from "can't open". Let the server say so in its answer, with the team's current key version, and
  stop only when that is higher.
- When a conflict copy's id is taken by something unreadable or foreign, use a random id.
- Clear the stop when a sync shows the team still uses this key version.

### M3. A planted save count can still bring old passwords back

- **Where:** `packages/core/src/item.ts:76` (`laterCount`), used by `olderSave`, `nextCount` and for folder names
- **Who:** a team member with one write, when a colleague's device was offline during it; or with a hostile server, also
  against devices that are up to date
- **Evidence:** reproduced, in a personal vault with the planted copy put in directly. Team vaults use the same code.

This is what remains of third round M4. Counts now wrap around, and the nearest way round decides which is later. A count
planted *halfway* round breaks that:

1. An item has count 1 and password OLD. The member saves it with count 2^51 - 1.
2. Colleagues change the password three times, ending at NEW.
3. A phone that was offline since step 1 syncs. It judges NEW to be older and sends OLD back. Everyone now has OLD. Only the phone
   shows a warning, and it wrongly says its own copy was newer.

A hostile server can instead serve the original copy again, and up-to-date devices accept OLD without a warning. Without the
planted count, both cases keep NEW. The plain comparison from before the third round handled this case correctly.

**Suggested fix:**

- Wrap around only near the top: when one count is within 2^20 of the maximum and the other is below 2^20. Compare plainly
  otherwise.
- Warn when a count jumps by more than about 2^20. An honest save adds one.
- Use the same comparison in `key-change.ts:90`, which still uses `Math.max`. No attack was found there.

### M4. A team can pass for "My vault", so a personal password can be saved into it

- **Where:** extension `ItemRow.tsx:52`, `ItemDetail.tsx:120`, `ItemForm.tsx:202`, `src/views.ts`; Android `ItemRowView.tsx:54`,
  `app/item/[id].tsx:114`, `app/item/edit.tsx`; web `ItemList.tsx:455` and `item-editor.tsx`
- **Who:** an admin of a team the user is in, plus a mistake by the user
- **Evidence:** reproduced in the extension; Android and web by code reading

1. The admin names the team "My vault" and adds an item "Bank" with the user's username, the bank's exact address, and favourite
   on.
2. On the bank's site, the extension lists the planted item first. Its text is identical to that of the user's own item.
3. Its details and edit form say "Vault: My vault". Nothing mentions a team.
4. The user changes their password there. It is saved in the team, where the admin can read it.

An earlier round labelled teams only where a vault is picked for a new item. On Android and in the web app, the edit screen
doesn't say which vault an item is in. This is at the low end of medium: it takes a targeted admin and a user who picks the wrong
row.

**Suggested fix:**

- Use one shared label everywhere: "Team: X" for teams.
- Show "Everyone in this team can see it" when editing a team item too.
- Among equal suggestions, put the user's own items first, and don't let a team item's favourite mark lift it above them.

## Low

### Vault data

**L1. Restoring a folder on a device that is behind undoes a rename.** `vault.ts:1553` (`pushFolderState`). The folder variant of
third round M1; no attacker is needed. One rename is lost and another device gives a false rollback warning. *Reproduced.*
**Fix:** as for items: take only the trash state, keep the old revision and do a full pull.

### Teams

**L2. An unfinished removal can be forgotten because of an earlier one.** `account.ts:2553` (`removalsDone`), `roster-trust.ts:87`.
If the same person was removed and let back in earlier in the same app session, that departure counts for the new removal. A
hostile server can use this to keep them in the team. The admin gets a warning they may dismiss. *Reproduced.*
**Fix:** store the member list number with each owed removal, and drop it only for a departure in a later list.

**L3. An old unfinished removal can still remove someone who was properly invited again.** Same code. It happens when the
app was unlocked while the member lists couldn't be fetched. No attacker is needed. *Reproduced.*
**Fix:** as L2. If the departure can't be shown, ask the admin instead of removing.

**L4. A new member can get the team key without being in the signed member list.** `roster-trust.ts:331` (`nextRoster`). A hostile
server gives the member's id in capitals, together with that member. The confirmation drops the entry but still sends the key. If the
server then hides the member, no admin is warned. *Reproduced.*
**Fix:** drop only bad entries that were already in the list, and refuse a new one. Check the id at the start of `confirm`.

**L5. Cleaning up an old double entry can lock out a sole admin or a new member.** `roster-trust.ts` (`onlyOwnEntryChanged`),
`signed-roster.ts:150`. Applies only to a team where a former admin planted the entry of third round M2. *The refused lists are
reproduced; that the admin can't recover is code reading.*
**Fix:** ignore such entries in the older of the two lists being compared.

**L6. A check on a second device can put a re-invited member back on an old team key.** `account.ts:1728`. Needs a hostile server
that delivers the space list at the right moment, a second device that is behind, and a removed member who kept the old key. This is
what remains of third round M3. *Reproduced.*
**Fix:** if the team's stored check changed while the new one ran, store nothing and ask the user to start again.

### Web app

**L7. Signing out can delete unsynced team changes without asking.** Web `session.ts` (`pendingOf`), extension `session.ts:583`,
mobile `session.ts:612`. Changes of a team that is closed on this device, for example while it waits for a check, aren't counted.
No attacker is needed. *Reproduced in the web app with a forced closed state; the extension and Android by code reading.*
**Fix:** always count what is in storage, in all three apps.

**L8. An import or a new item can land in the wrong vault.** `import.tsx:57`, `item-editor.tsx` (`ownerOf`). Neither is tied to the
vault that was chosen. If a team disappears, the import goes to My vault without a message. If it comes back and is trusted again
while the page is open, an import meant for My vault goes to the team. *Both reproduced; in the second, the test stood in for the
other device that trusts the team.*
**Fix:** fix the vault when the file is chosen or the draft starts, stop when it goes, and name it on the button and in the result.

**L9. A late sign-in can replace the next user's session.** `session.ts` (`completeLogin`). On a shared tab, A submits the right
password, the server is slow, A leaves the page and B signs in. A's answer then opens A's vault for B. *Reproduced at session
level.* `abortLogin` has a much narrower variant that leaves B's vault open behind a signed-out screen.
**Fix:** number each attempt, cancel it on leaving or on a newer sign-in, and end its server session when it no longer counts.

**L10. A failed re-encryption erases the "unsaved recovery key" warning.** `session.ts` (`rotateNow`). The user may then have no
working recovery key and not know it. *Reproduced.*
**Fix:** put the earlier mark back when nothing was changed.

**L11. Signing out during a re-encryption leaves the account record in the browser.** `session.ts` (`openRotated`). It holds the
email address and the account key locked with the master password, so passwords can be guessed offline. *Reproduced by holding one
write open.*
**Fix:** let sign-out wait for the re-encryption, or check the user again before each write.

**L12. Two inputs can freeze or break the tab.** *Both reproduced.*

- `csv-export.ts:50`: a member can make an admin's CSV export fail with 2,000 nested folders with long names and 100 items.
  **Fix:** remember paths per folder and cap their length.
- `import/util.ts:160`: a hostile Google Authenticator text file with 100,000 `=` signs freezes the tab for 9 seconds, and more
  signs take far longer. **Fix:** strip the padding with a loop.

### Server and deployment

**L13. Some writes still go through after a sign-out.** What remains of third round L18: creating and answering feedback, the two
admin feedback writes, declining a team invite, and recording an export. No vault data or team rights are involved. *Reproduced.*
**Fix:** end these writes with `stillSignedIn` too, through one shared helper so that a next route can't miss it.

**L14. A stolen session can block the owner's password change for up to an hour.** `account/routes.ts:184`, `rate-limit.ts:170`.
Thirty empty requests use up the limit, which is per account. It stays used up after the owner signs the thief out. *Reproduced.*
**Fix:** limit per session, with a higher limit per account, and don't count requests that fail validation.

**L15. Anonymous uploads to the sign-in routes are held in memory before any limit.** `app.ts:66`. What remains of third round M7.
1,500 unfinished uploads from one address held about 165 MB for at least 20 seconds. *Reproduced.*
**Fix:** run the limit per address before the body is read, and use the same paced reader with a memory budget.

**L16. `pg-upgrade.sh` briefly runs a database with a guessable password on Docker's default network.** `docker/pg-upgrade.sh:133`.
Another container on that server could reach it during a major upgrade. *Code reading.*
**Fix:** add `--network none` to both `docker run` calls and use a random password.

### Android

**L17. Turning Android backups off doesn't stop every phone-to-phone transfer.** `app.config.ts:18`. On Android 12 and later, some
makers' transfer tools ignore that setting. Only the encrypted vault would move. *Code reading; the makers' behaviour is general
Android knowledge and wasn't tested.*
**Fix:** add `dataExtractionRules` that exclude everything from both backup and transfer.

## Other observations

- **Android release:** the newest APK in the repository is 0.1.28, so it has none of today's fixes. Local builds also all have
  version code 1, so Android can't refuse an older one.
- **Old Firefox file:** a signed 0.1.26 extension is still committed. It doesn't update itself.
- **Extension builds:** the committed 0.1.32 builds are identical to a fresh build from the source.
- **Item saves up to 256 KB** still use the framework's limit: 300 unfinished uploads held about 73 MB. Already listed as open.
- **`docker/update.sh`** installs the newest tag without checking a signature or that CI passed.
- **Restore steps in `docs/deploy.md`:** the last command starts the app even when the restore failed and the block was pasted
  whole. Chain it with `&&`.
- **Database user:** the app connects as the Postgres superuser. A limited role would reduce the damage of a future mistake.
- **Dependencies:** `pnpm audit --prod` reports 1 low advisory for Hono, about AWS Lambda, which isn't used here (fixed in 4.13.26),
  and 7 for the Android project.
- **Access test table:** the agent's matrix test covers most of the routes the last report named, and can be added to the suite.

## What held up

- **Server access:** the role and membership checks on the routes the last report named, and 100 rounds of simultaneous last-admin
  changes.
- **Sign-in:** 2FA codes and refresh tokens work once, also in parallel and after a retried transaction.
- **Database upgrade:** a filled database at migration 0016 moved to 0027, also when run twice.
- **Team trust:** taking over as admin, swapping keys and serving older lists all failed, apart from L2 to L6.
- **Autofill and extension messages:** no way for a web page or another extension in. The clipboard timer worked in a real Edge.
- **Import formats:** all twelve, apart from L12. Feedback and admin screens show text safely.

**Existing tests:** shared packages, web app, extension and Android app all pass (2,390 tests). Of the server tests, 559 passed on a
real database. The other 12, in `static.test.ts`, didn't run: they need a symlink, which this Windows PC doesn't allow.

## Not checked

- The live server, Cloudflare, real mail, and a real phone
- A real browser, except for the extension's clipboard timer in Edge
- Running the backup, restore, update and Postgres upgrade scripts; they were only read
- Two server processes at once
- The end-to-end tests
- Whether any real team has the double entry of L5

## What was fixed

The findings and suggested fixes above are as written before the fixes.

- **M1, L15:** the attacks were run again. Other users got through every time (60 of 60 and 40 of 40), and 1,500 unfinished
  anonymous uploads held 7 MB instead of 165 MB. Two suggestions weren't needed once only received bytes count: a shorter
  silent start, which could cut off slow phones, and checking a key change's owner before reading.
- **M1, left open:** a copy of a session's own token can still take that session's four upload places. Signing out, or
  another session, works.
- **L13:** as suggested. **L14:** 30 changes an hour per session and 90 per account; invalid requests still count.
- **M2:** as suggested, except that the stop isn't cleared by a sync: it now only follows from the server naming another key
  version. A device that was already stuck goes on after the update. Apps need the updated server for this; with an older
  server they still guess.
- **M3:** first as suggested (`cd8aa46`), but a review of the fix found that a count planted just below the new boundary, or
  several in a row, still brought the old password back, without help from the server. Now, where a planted count makes the
  order of two saves unclear, both are kept: the served one, and the held one as a conflict copy, with a warning. Tested with
  counts at every edge. *What remains:* for an item with a planted count, a server can show an older save again, with the
  newer one in the conflict copy; a folder gets only the warning.
- **M4:** as suggested, and further on one point: the user's own items come first among all suggestions, not only equal
  ones, because a member can also pick the match rule that ranks highest.
  The review added the warnings, the export page, the import hint and the move target, which still showed the bare name.
- **L7:** as suggested. **L8:** as suggested, for the web app; the extension and Android already refuse to save to a vault
  that is gone.
- **L2, L3:** as suggested, together. A removal remembered by an older version has no list number until the next list is taken.
- **L9:** as suggested, also for the slow sign-out. The extension and Android queue their
  sign-ins, so nobody's session is replaced there. In the extension "Start over" during a slow 2FA code still opened the vault: fixed.
- **L10:** as suggested. **L11:** the re-encryption checks before each write, and removes what it wrote if the user signed out.
- **L4, L5:** as suggested. For L5 such an entry also no longer counts as an admin who can sign, or as the user's own entry.
- **L6:** first as suggested: a check during which the stored one changed keeps nothing (`7571b60`). That left a server that
  holds the space list back until after the check, or for good. *Reproduced both.* Now the admin's code in the check is tied to
  the newest member list on the admin's device, and the member's device only starts from a later one that adds them. Someone
  who finishes the check on two devices isn't locked out. Needs the new version on the server and in both people's apps.
- **L12:** as suggested; paths in the CSV are cut at 1,000 characters. The same slow pattern was in the matching of web addresses
  (`url-match.ts`), which any team member can write: 200,000 slashes took 22 seconds. Fixed too.
- **L16:** as suggested, tried with a real upgrade of a throwaway volume from PostgreSQL 17 to 19.
- **L17:** as suggested. Not tried on a phone.
- **Item saves up to 256 KB:** read under the same kind of limit as account requests, together with the team, invite and
  feedback routes: 32 at once per session, 96 per account, 64 MiB in all. *Measured:* 1,152 unfinished saves of 250 KB from
  12 accounts held 264 MB before and 67 MB after, and another account's save still got through.
  A review found that only unfinished uploads could be cut off: saves of one account that had arrived and were being handled
  could still fill the 64 MiB and get everybody else refused. *Reproduced.* One account now holds at most a quarter of it.
- **`docker/update.sh`:** looks up the CI results before it installs anything. Since the release after 0.1.37 it
  also only takes tags signed with a key in `/etc/vault/allowed_signers` (`docs/deploy.md`, "Signed releases"). Tried with
  missing, forged, altered and renamed tags. *What remains:* `--branch` has no signature to check.
- **Restore steps:** chained, and the dump is looked for before the database is dropped.
- **Database user:** the server now runs with a user that can only read and change rows, made by the container's first step on
  every start (`docs/deploy.md`, "Database user"). The superuser's login was also readable from the healthcheck's process, so
  the server now has its own user in the container. *What remains:* the backup container uses the superuser, and whoever takes
  over the server can still read and change every row, as the server itself does.
  A review found that a start left two things in place: settings the user had made for itself (a time limit of 1 ms on every
  query would have outlived a restart) and groups it had been put in. *Reproduced.* Both are now cleared on every start.
- **Android release:** the version code follows the version (0.1.36 is 1036). APKs up to 0.1.36 have code 1.
- **Old Firefox files:** the signed 0.1.0, 0.1.18, 0.1.21 and 0.1.26 are removed. They stay in the Git history.
- **Dependencies:** Hono is 4.13.28, and the Android project's `glob` and `minimatch` (test tools, not in the app) are set to
  patched versions. The build and test tools followed: `domutils`, `esbuild` and `minimatch` in the main project, `parse5` in the
  Android one, set to patched versions under `pnpm.overrides`. `pnpm audit` reports nothing in either project, also
  without `--prod`. The extension builds are the same files as before.
- **Access test table:** `team-access-matrix.test.ts` now has a row for every team route, and a test that fails when a new
  one has none. No gap was found.

## Suggested order

1. **M1**, with L13 to L15 (done): server only, so it can go live without new app versions.
2. **M2 and M3**, with L1 (done): team members can cause these on an honest server, and all three apps share the code.
3. **M4, L7 and L8** (done): passwords that end up in the wrong place or are lost.
4. **L2, L3 and L9 to L11** (done): L3 and L9 to L11 can happen without an attacker.
5. **L4, L5 and L6** (done).
6. **L12, L16 and L17** (done).

Each fix should come with a regression test for the variant found here. Because so many findings come from the previous round of
fixes, I suggest a separate review of the new changes before release. After that, new extension and Android builds are needed.
