# @vault/vault-client

The client-side vault: the offline cache (ciphertext only), the queue of local writes and the sync
engine. It is shared by the web app, the browser extension and the phone app.

## Runtime requirements

- `crypto.getRandomValues` and WebCrypto (`crypto.subtle`), through `@vault/core`. Browsers, workers
  and Node 22 have them. React Native needs `react-native-get-random-values` (imported once, before
  anything else) plus a WebCrypto implementation.
- No DOM and no Node built-ins: ESLint enforces this for `src/`.

## Spaces (`VaultAccount`)

`VaultAccount` runs the personal `Vault` and one `Vault` per confirmed team. Its `sync()` applies the
team list from the personal sync first (a team no longer listed is wiped from memory and storage
before anything is shown), hands a team vault its new key as soon as a rotation shows up, syncs every
space, and rotates teams an unlocked admin sees as rotation pending.

## Storage contract (`VaultStorage`)

- One slot per user id and space (`"personal"` or a team id). A vault reads and writes only its own
  slot, and `save` replaces the whole slot with a ciphertext-only `CachedVault`.
- One `CachedTeams` per user (`loadTeams` / `saveTeams`), written by `VaultAccount`: the team list as
  last seen and every sealed team key received. Sealed keys open only with the user's private key.
  `clear(userId)` removes it with the slots.
- **Single writer per user per storage.** At most one open `Vault` may write a given user's slot in
  a given storage at a time; two writers overwrite each other's queue. Apps with several windows or
  tabs over one storage must guarantee this themselves. The web app holds the Web Lock
  `vault:<userId>` while a vault is open and shows "open in another tab" otherwise.
- To end a vault for good (sign-out, account wipe), call `close()` and then await `idle()` before
  clearing its slot: a closed vault queues and saves nothing more, and `idle()` waits for every
  operation still in flight.
