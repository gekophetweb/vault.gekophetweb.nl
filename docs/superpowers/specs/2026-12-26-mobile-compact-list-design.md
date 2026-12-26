# Mobile vault list: compact top bar

**Why.** The vault picker, "New vault"/"New team", "Add item", search and folder blocks took about 477 dp above the list, so
with the keyboard open no search result was visible. Goal: results above the keyboard, and more rows while browsing.

**Approaches** (shown to the user as mockups, 2026-12-26):
- **A, compact top bar (picked):** the vault is the title, search is one row under it, "Add item" floats. Most results (8 by the mockup's sizes;
  7 and a half on the emulator, whose keyboard is taller).
- B, search at the bottom: 7 results; less common on Android and must follow the keyboard exactly.
- C, vaults in a sideways strip with a search icon: 7 results; one tap more to search, a crowded top bar.

**Design.**
- The Vault tab draws its own top bar: the chosen vault with a chevron (a team as "Team: name"), the sync pill and Lock.
- Tapping the title opens a sheet from the bottom: All vaults, My vault, then vaults and teams under their headings (radio
  buttons), "Vault settings" next to each vault, and "New vault" and "New team" at the bottom.
- Search is one row, "Search all vaults" or "Search <vault>". On focus the top bar, the notices, the + button and the tabs make
  room: the search row goes to the top, with a back arrow and a clear button. Back, or closing the keyboard with nothing
  typed, ends the search. The status bar inset stays free.
- The folder filter is an icon in the search row. With a folder picked, a row under it names the folder (and its vault, as
  before) with a button to show all folders, so a filter is never on unseen.
- "Add item" is a round + button at the bottom right; the list has room under its last row for it.
- Rows are two lines: the username and the vault share the second. A long username is cut, not the vault.
- The list ends at the keyboard: the app draws edge to edge, so Android doesn't shrink the window for it.
- Notices, team banners, warnings and the sync line stay above the items and scroll with them, as before.

**Not changed:** the session, sync, sign-out and web address checks; the item, vault and team forms; the other tabs.
No new dependency: the icons are drawn with views.
