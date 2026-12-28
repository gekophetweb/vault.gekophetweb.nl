# Security audit: Vault and Teams

- **Date:** 2026-12-26 (eleventh round)
- **Code:** `develop` at `6a1bbc3` (0.1.45)
- **Method:** eight agents audited separate areas in parallel; the main session ran the reproduction of the findings again and read the code behind them
- **Status:** all findings are fixed on `feature/security-round-eleven`. **The live server and the released apps still have all of
  these problems until the fixes are deployed and new versions are built, and this repository is public.**

## Summary

| Severity | Count |
|---|---|
| Critical | 0 |
| High | 0 |
| Medium | 3 |
| Low | 7 |

No way was found to read or change another account's vault, to get around team roles, or to get back into a team after being removed.
Findings 1 and 2 let someone with only a stolen session destroy items for good. Finding 3 is what round ten's finding 3 left open.

The findings below describe the code as it was. What changed is under "What was fixed", and in the design
(`docs/superpowers/specs/2026-11-26-password-vault-design.md`, "eleventh round: Vault and Teams").

## Medium

### 1. Junk saved over items of a team or extra vault is never repaired

- **Where:** `packages/vault-client/src/vault.ts` (`judge`), `apps/server/src/teams/rotate.ts` (`ROTATE_ITEM_SLACK`)
- **Who:** a member who can save, or someone with a stolen session of a member or of the vault's owner. No password or key needed

In My vault, any device that still has the good copy sends it again. In a team or extra vault, devices keep the good copy but never send it. The
only notice names no item, and nothing counts as unsent, so signing out doesn't ask. A new device shows no items at all. If the junk is also
moved to the trash, it is purged after 30 days, and the items then go from every device at its next restart.

The junk also blocks the change of the team's key. A key change may not make an item more than 64 characters bigger, and the good copy
is bigger than a short piece of junk. So a member who does this first can't be fully removed from a device that has the good copy: three
tries out of three gave "quota exceeded". They do lose access at once. An extra vault stays on its old key after "Re-encrypt vault", and
can't be saved to until that key changes.

**Suggested fix:** send the held copy again when the server says the row is under the key this device has. Check growth in a key change
against the account's quota, like a save, instead of against the stored row.

### 2. In My vault, junk can still outlive the good copies

- **Where:** `packages/vault-client/src/vault.ts` (`sendAgain`), `key-change.ts` (`moveCacheToNewKey`)
- **Who:** someone with a stolen session, without the master password

Round ten said that any device that still has an item repairs junk saved over it. There are two ways around that:

- **Junk, then the trash.** Devices keep the good copy and say it "was sent again", but trashed items are skipped. Nothing counts as unsent.
  After a sign-out, or on a new device, the items are gone. Restoring them on a device that has them does repair them.
- **"Re-encrypt vault" on another device.** This is what the app advises after a theft. A device that signs in after it throws away its
  own copies, also of items the server only has junk for. Its notice doesn't mention lost items.

**Suggested fix:** repair trashed items too. After a key change, keep a copy of what the server only has junk for, and let the user decide.

### 3. One account can still fill the server's disk

- **Where:** `apps/server/src/vault/routes.ts` (`DELETE /folders/:id`, `write`), `security/sync-gate.ts` (`spendWrite`)
- **Who:** any signed-in user

- **Subfolders aren't counted before the work.** Deleting a folder counts its items first, but its subfolders only afterwards. A refused
  request has then already written them. 30 refused requests made the table grow by 124 MB; with items instead of subfolders, by 0.
- **The limit is for each vault,** while all vaults share the same tables. One account can have 21 vaults, together about 16 GB an hour. Six
  vaults wrote 500 MB without one refusal.

With ten vaults and 40 sessions, refused requests alone made the table grow from 44 to 502 MB in about ten seconds, faster than the
database's normal clean-up (about 28 MB/s). Two runs on a busier PC gave 15 and 20 MB/s, which is slower than that. This was with a database in memory. No
disk was actually filled.

**Suggested fix:** count the subfolders before the work, and add one limit over all vaults of an account.

## Low

| # | Problem | Suggested fix |
|---|---|---|
| 4 | A team admin can keep a member from leaving, and from re-encrypting their vault. The free minute after a hold is skipped when the hold is ended early, by a key change or by suspending the holder. One account kept it up for 20 minutes, two for 90. Leaving is only affected since round ten (`hold.ts`, `endHold`). | **Fixed:** the free minute follows every hold, also one that ended early. One account can't hold its teams in turns either. Three admins working together, each in another team of the same member, could still keep that member from re-encrypting; not from leaving. |
| 5 | Round ten's rescue of items wrongly called moved can be defeated: its new id can be worked out, and junk put there first makes the device drop its copy. That needs an account that hasn't signed a team change yet. The rescue also misfires without an attacker: a device that can't reach the team puts an item the user moved back in My vault, on every device (`vault.ts`, `keepStrays`). | **Fixed:** the item under the new id is compared; with junk there, the device takes another id. An item is only put back once every team the user takes part in could be asked. Until then it stays on the device and counts as not sent. |
| 6 | Warnings that don't show. On a new device, a server that hides or swaps the user's signing key turns off "someone may be reading this team in your place" (`team-space.ts`, `checkOwnEntry`). The web app's vault page doesn't say that the signing key isn't the user's; Teams and Settings do (`vault.tsx`). | **Fixed:** without a signing key of the user's own, the encryption keys are compared. The vault page has the warning. |
| 7 | The web app says "Synced" under My vault and All items while a team's change was refused or can't be sent. The extension and Android add all vaults up (`vault.tsx`, `StatusPill`). | **Fixed:** the status at the top is about all vaults and teams, and its list of refused changes too, with the vault's name. |
| 8 | Slow on purpose. A team member can save 1,000 items with 3,480 addresses each, and the extension's list then takes 27 seconds to open (`url-match.ts`). A 1 MB import file with deeply nested folders freezes the web app for 24 seconds with 500 entries (`import/util.ts`). | **Fixed:** the tab's address is taken apart once, most other addresses are ruled out at a glance, and only the first 500 of an item are compared. A folder is looked up by its parent. Both now take under a second. |
| 9 | A hostile server can bring an old password back without a warning, by making the device save the item under a new id first and later showing the old one again (`vault.ts`, `moveItemNow`). | **Fixed:** the save count of the old id is kept, also when the server says it doesn't have the item. Whatever comes back under it is said to be an older version. |
| 10 | When an admin with a changed app replaces a member's keys in the list, that member's new devices don't show the team at all, and don't say why (`account.ts`, `teams`). Devices that already had the team do warn. | **Fixed:** the vault page, the extension and Android show the message for such a team, without its name, which that device can't read. The team stays closed there. |

Finding 3 could also be called Low, as no full disk was shown. It keeps the rating it had in round ten, because the speed and the consequence are the same.

## Noticed, not counted as findings

Not proven, or without a clear attack:

- **Unread answers:** a client that asks for its whole vault and never reads the answer keeps it in the server's memory. 20 of them with 65 MB took
  the server from 214 to 1,027 MB, and another user's sync from 61 to 1,412 ms. The hourly sync limit bounds it. `compose.yml` sets no memory limit.
- **50 invite mails a day to one mailbox,** with addresses like `name+1@`. The limit of 5 counts each spelling apart. The limit of 50 for each account holds.
- **After replacing the signing key,** teams say "someone may be reading this team in your place" until an admin confirms again. That is a false alarm.
- **A stolen session can delete folders.** The items stay, but where they were is lost. From code only.
- **Android, item form:** the password field doesn't turn off the phone's own autofill. From code only.
- **A folder delete that is tried again after a deadlock** is counted twice. That only hurts the account itself. From code only.
- **CSV export of a team:** still the full-width signs from round ten. Not tried in a spreadsheet program.

## What to do until the fixes are out

- **"The server sent a copy … that this device can't open"** in a team or extra vault: save those items again on that device, before you sign out or remove anyone.
- **After a stolen session:** first sync every device that still has your items, and restore what you find in the trash. Re-encrypt after that.

## What was fixed

Findings 1, 2 and 3. Each fix has tests that failed before it: `eleventh-round-junk` in `packages/vault-client/test` and in `apps/server/test` (the real
app code against the real server), and `eleventh-round-rewrite` in `apps/server/test`.

| # | Fix |
|---|---|
| 1 | A team's sync says under which key its rows are. When that is the key a device holds, a row it can't open is junk, and its good copy is sent again, as in My vault. When it isn't, or an older server doesn't say, nothing is overwritten. In a key change, an item that comes back bigger is charged to the admin's quota like a save, instead of refused. |
| 2 | A trashed item is restored, saved and trashed again, and counts as unsent until that is done. After a key change, a device compares the items it had with what the server sends. Where the server only has junk, its own copy is kept as a refused save, and saving it puts it back. That isn't done without asking, because someone who had the old key could have made that copy. |
| 3 | Subfolders are counted before the work as well. All vaults and teams of an account together may write 512 MiB an hour for each session, and 1.5 GiB for the account. |

**Left open, from findings 1 and 2:**

- When no device has the good copy any more, only a database backup helps. That includes a device that comes back after the trash was purged (30 days).
- The name of a folder that is in the trash isn't repaired, only that of a live one.
- After a key change, each kept item has to be saved again by hand.

**Before the release:** no migration. Older apps work with the new server, but only new apps repair teams and extra vaults, and only with the new server. So
release the server first, then the apps.

## Held up

- **Ids of other accounts, teams and vaults,** moves by people without access, and moves at the moment access ends: nothing opened, nothing changed.
- **Delta syncs:** 6 random runs with 7 devices, mixing saves, moves, purges and key changes. Every device had the same items as a full sync.
- **Random team actions:** 462 batches of four at once. There was always an admin left, and what each person could read matched their role, status and network.
- **Signed team changes:** another method, route, content or spelling of an id is refused.
- **A hostile server against teams:** its own team key, a list signed by a member who isn't an admin, an older list, a removed admin's list, a team left out and brought back. All refused.
- **Encryption:** no value opens in another place or under another key version. Changed export files don't open.
- **Website addresses:** 1.2 million odd ones. None matched a site it doesn't open.
- **Filling a login,** in Chrome with the extension's own fill code: refused on sandboxed pages, pages that fake their origin, and other sites.
- **The Android release (0.1.45):** only the main screen can be opened by other apps, no backup, no unencrypted traffic.
- **Password changes:** a copied session ends. A stolen session can't end a newer one, nor hold up the owner's own account changes.

## Not covered

- The live server, Cloudflare, a real phone, and the real extension installed in a browser.
- The Android app was only read, apart from the manifest of the release.
- Disk use, memory and speed on a real server. All measurements were on a PC with a database in memory.
- `apps/server/test/static.test.ts` can't run on this PC: Windows refuses the links it makes.

## Accepted risks, not checked again

AR-1, the email-wide lock: see [accepted-risks.md](accepted-risks.md).
