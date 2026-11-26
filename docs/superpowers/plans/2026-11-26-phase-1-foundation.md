# Phase 1 — Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Dockerized pnpm monorepo with `@vault/core`, the one shared package that holds encryption, account keys, item encryption, TOTP and the password generator, fully tested, plus CI.

**Architecture:** Pure TypeScript with no platform APIs except WebCrypto (`globalThis.crypto`), so the same code runs in Node, browsers, the extension and React Native. Fixed test vectors (JSON) are committed so later platforms can show they match byte for byte. All tooling runs inside a `tools` container.

**Tech Stack:** Node 22, pnpm 9 (corepack), TypeScript 5 (strict), Vitest, Zod, hash-wasm (Argon2id), Docker Compose.

**Spec:** `docs/superpowers/specs/2026-11-26-password-vault-design.md` (§5, §7.1, §7.3, §7.4 payload, §8.2, §8.3, §10)

## Global Constraints

- Everything runs in Docker. Commands below use `T` for `docker compose -f docker/compose.dev.yml run --rm tools`.
- Internal packages are consumed as TypeScript source (`"exports": {".": "./src/index.ts"}`), with no build step *(Claude's call)*.
- `@vault/core` must not import Node built-ins (`node:*`), `Buffer` or DOM APIs. Only `globalThis.crypto` and `TextEncoder`/`TextDecoder`.
- KDF defaults: Argon2id, `memoryKiB: 65536`, `iterations: 3`, `parallelism: 1`, 32-byte output, 16-byte random salt.
- Symmetric encryption: AES-256-GCM, 12-byte random IV. Serialized as `EncString = "v1.<b64url iv>.<b64url ciphertext||tag>"`.
- HKDF-SHA256 with an empty salt. Info strings: `"vault-auth-v1"`, `"vault-wrap-v1"`, `"vault-recovery-v1"`.
- Master passwords are Unicode **NFC**-normalized before the KDF.
- Generator ranges: length 8–128 (default 20); passphrase words 3–10 (default 5), EFF large wordlist (7776 words).
- Line endings are LF (`.gitattributes`). Commit messages have no AI attribution lines.

## Review Focus

1. **Master password with accents or emoji** typed on different keyboards (composed vs. decomposed "é") must give the same key. Pinned in Task 3.
2. **Wrong master password or a corrupted ciphertext** must raise `DecryptError`, never return garbage or throw a raw `DOMException`. Pinned in Task 2.
3. **Item ciphertext copied onto another item id** (a tampered server) must fail to decrypt. Pinned in Task 4 through AAD.
4. **TOTP secrets as people paste them** (lowercase, spaces, hyphens, `=` padding, `otpauth://` with URL-encoded issuer) must normalize to the same secret. A secret that isn't valid Base32 must be rejected clearly. Pinned in Task 5.
5. **Generator options that can't be met** (no character sets, or `minPerSet × sets > length`) must throw `GeneratorOptionsError`, not loop forever or ignore the minimum. Pinned in Task 6.

---

### Task 1: Monorepo scaffold and tools container

**Files:**
- Create: `package.json`, `pnpm-workspace.yaml`, `.npmrc`, `tsconfig.base.json`, `.gitignore`, `.gitattributes`, `.editorconfig`, `eslint.config.js`, `.prettierrc`
- Create: `docker/compose.dev.yml`
- Create: `packages/core/package.json`, `packages/core/tsconfig.json`, `packages/core/vitest.config.ts`, `packages/core/src/index.ts`
- Test: `packages/core/test/smoke.test.ts`

**Interfaces:**
- Produces: workspace scripts `pnpm test` (`pnpm -r test`), `pnpm typecheck` (`pnpm -r typecheck`), `pnpm lint`. The package `@vault/core` exports `CORE_VERSION = "0.1.0"`.

- [ ] **Step 1: Write the root config.** `package.json` is private, with `"packageManager": "pnpm@9.15.0"` and `"engines": {"node": ">=22"}`. `pnpm-workspace.yaml` lists `apps/*` and `packages/*`. `.npmrc` sets `node-linker=hoisted` *(so the named `node_modules` volume works on Windows hosts)*. `tsconfig.base.json` uses `strict`, `noUncheckedIndexedAccess`, `target ES2022`, `module ESNext`, `moduleResolution Bundler`, `lib ["ES2022","DOM"]`. `.gitattributes` is `* text=auto eol=lf`. `.gitignore` covers `node_modules`, `dist`, `.env`, `coverage`, `.turbo`.
- [ ] **Step 2: Write `docker/compose.dev.yml`** with a `tools` service: image `node:22-bookworm`, `working_dir: /repo`, volumes `..:/repo` and the named volume `node_modules:/repo/node_modules`, env `COREPACK_ENABLE_DOWNLOAD_PROMPT=0`, entrypoint `["sh","-c","corepack enable && exec \"$$@\"","--"]`.
- [ ] **Step 3: Write the failing smoke test** `packages/core/test/smoke.test.ts`:

```ts
import { CORE_VERSION } from "../src/index";
it("exports a version", () => expect(CORE_VERSION).toBe("0.1.0"));
it("has WebCrypto", () => expect(typeof globalThis.crypto.subtle.encrypt).toBe("function"));
```

- [ ] **Step 4: Run** `T pnpm install && T pnpm --filter @vault/core test`. Expected: FAIL, because `CORE_VERSION` isn't exported yet.
- [ ] **Step 5: Add `packages/core`.** In `package.json`: name `@vault/core`, `type: module`, exports `./src/index.ts`, scripts `test: vitest run` and `typecheck: tsc --noEmit`, deps `zod`, `hash-wasm`. Then add `src/index.ts` exporting `CORE_VERSION`.
- [ ] **Step 6: Run** `T pnpm test && T pnpm typecheck && T pnpm lint`. Expected: all pass.
- [ ] **Step 7: Commit** with `chore: monorepo scaffold with dockerized tools`.

---

### Task 2: Encoding, keys and AEAD

**Files:**
- Create: `packages/core/src/crypto/encoding.ts`, `packages/core/src/crypto/aead.ts`, `packages/core/src/crypto/errors.ts`
- Test: `packages/core/test/crypto/aead.test.ts`
- Create: `packages/core/test-vectors/aead.json`

**Interfaces:**
- Produces:
  - `utf8(s: string): Uint8Array`, `fromUtf8(b: Uint8Array): string`
  - `toB64url(b: Uint8Array): string`, `fromB64url(s: string): Uint8Array` (no padding; throws `EncodingError` on bad input)
  - `type EncString = \`v1.${string}.${string}\``
  - `randomBytes(n: number): Uint8Array`, `generateKey(): Uint8Array` (32 bytes)
  - `encrypt(key: Uint8Array, plaintext: Uint8Array, aad?: Uint8Array): Promise<EncString>`
  - `decrypt(key: Uint8Array, enc: string, aad?: Uint8Array): Promise<Uint8Array>`. Throws `DecryptError` on a wrong key, a tampered ciphertext, mismatched AAD or a malformed/unknown version.
  - `wrapKey(wrappingKey: Uint8Array, key: Uint8Array, aad: Uint8Array): Promise<EncString>`, `unwrapKey(...)`: thin wrappers around encrypt/decrypt.
  - Errors: `class DecryptError extends Error`, `class EncodingError extends Error`, exported from `src/index.ts`.

- [ ] **Step 1: Write the failing tests:**

```ts
it("round-trips", async () => {
  const k = generateKey();
  const e = await encrypt(k, utf8("hello"), utf8("item:1"));
  expect(e).toMatch(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
  expect(fromUtf8(await decrypt(k, e, utf8("item:1")))).toBe("hello");
});
it("wrong key → DecryptError", ...);            // decrypt(generateKey(), e) rejects DecryptError
it("flipped ciphertext byte → DecryptError", ...);
it("different AAD → DecryptError", ...);
it("'v2.x.y' and 'garbage' → DecryptError", ...);
it("two encryptions of same input differ (random IV)", ...);
it("matches test-vectors/aead.json", ...);    // fixed key+iv+plaintext+aad → expected EncString, via internal encryptWithIv
```

- [ ] **Step 2: Run** `T pnpm --filter @vault/core test aead`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** using `crypto.subtle.importKey("raw", …, "AES-GCM")` and `encrypt({name:"AES-GCM", iv, additionalData})`. Catch any subtle error and rethrow as `DecryptError`. `encryptWithIv` is exported only for vectors (from `aead.ts`, not from `index.ts`).
- [ ] **Step 4: Generate `aead.json`** (3 cases: empty plaintext, ASCII, multi-byte UTF-8) with a one-off script. Then run the tests again. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(core): AES-256-GCM EncString encryption`.

---

### Task 3: Account keys (KDF, HKDF, create, unlock, recover, change password)

**Files:**
- Create: `packages/core/src/crypto/kdf.ts`, `packages/core/src/crypto/hkdf.ts`, `packages/core/src/account.ts`, `packages/core/src/recovery-key.ts`
- Test: `packages/core/test/account.test.ts`, `packages/core/test/kdf.test.ts`
- Create: `packages/core/test-vectors/kdf.json`

**Interfaces:**
- Consumes: Task 2 (`encrypt`, `decrypt`, `wrapKey`, `unwrapKey`, `randomBytes`, `toB64url`).
- Produces:
  - `type KdfParams = { alg: "argon2id"; memoryKiB: number; iterations: number; parallelism: number }`, `DEFAULT_KDF: KdfParams`
  - `deriveMasterKey(password: string, salt: Uint8Array, p: KdfParams): Promise<Uint8Array>` (NFC-normalizes, 32 bytes, using hash-wasm `argon2id`)
  - `hkdf(ikm: Uint8Array, info: string, length = 32): Promise<Uint8Array>`
  - `deriveSubKeys(masterKey): Promise<{ authKey: Uint8Array; wrapKey: Uint8Array }>`
  - `type AccountSetup = { kdf: KdfParams; salt: string; authKey: string; wrappedAccountKey: EncString; wrappedAccountKeyRecovery: EncString; recoveryKey: string; accountKey: Uint8Array }`. Strings are b64url. `authKey` is sent to the server, and `accountKey` and `recoveryKey` stay on the client.
  - `createAccount(password: string, kdf?: KdfParams): Promise<AccountSetup>`
  - `unlockAccount(password: string, saltB64: string, kdf: KdfParams, wrappedAccountKey: string): Promise<{ accountKey: Uint8Array; authKey: string }>`. Wrong password → `DecryptError`.
  - `deriveAuthKey(password, saltB64, kdf): Promise<string>`, used at login before the wrapped key is known.
  - `recoverAccount(recoveryKey: string, wrappedAccountKeyRecovery: string): Promise<Uint8Array>`
  - `rewrapForNewPassword(accountKey: Uint8Array, newPassword: string, kdf?: KdfParams): Promise<{ salt: string; authKey: string; wrappedAccountKey: EncString }>`
  - The recovery key is 32 random bytes, Crockford Base32, uppercase, in hyphen-separated groups of 4. `formatRecoveryKey(bytes)` and `parseRecoveryKey(s)` accept any case and spacing and map `O→0` and `I/L→1`. An invalid key → `EncodingError`.
  - The AAD for the account-key wrap is `utf8("account-key")`.

- [ ] **Step 1: Write the failing tests:**

```ts
it("NFC: composed and decomposed é give the same master key", async () => {
  const s = new Uint8Array(16);
  expect(await deriveMasterKey("café", s, FAST)).toEqual(await deriveMasterKey("café", s, FAST));
});
it("create → unlock returns same accountKey and authKey", ...);
it("unlock with wrong password rejects DecryptError", ...);
it("recover with recovery key returns accountKey; lowercase/spaced key also works", ...);
it("rewrapForNewPassword: new password unlocks, old one fails, accountKey unchanged", ...);
it("authKey differs from wrapKey and from masterKey", ...);
it("matches test-vectors/kdf.json (DEFAULT_KDF, fixed salt) for password, NFC case, emoji", ...);
```

Tests use `FAST = { alg:"argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 }` except the vector test, which uses `DEFAULT_KDF`.
- [ ] **Step 2: Run** `T pnpm --filter @vault/core test account kdf`. Expected: FAIL.
- [ ] **Step 3: Implement** the files above. HKDF uses `crypto.subtle.deriveBits({name:"HKDF", hash:"SHA-256", salt: new Uint8Array(), info})`.
- [ ] **Step 4: Generate `kdf.json`** and run the tests. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(core): account key derivation, wrapping and recovery key`.

---

### Task 4: Item payload schema, item and folder encryption

**Files:**
- Create: `packages/core/src/item.ts`, `packages/core/src/folder.ts`, `packages/core/src/totp/schema.ts` (the `TotpConfigSchema` from Task 5's Interfaces, schema only)
- Test: `packages/core/test/item.test.ts`

**Interfaces:**
- Consumes: Task 2. This task creates `TotpConfigSchema` in `src/totp/schema.ts`, and Task 5 adds the TOTP logic next to it.
- Produces:
  - `ItemPayloadSchema` (Zod) and `type ItemPayload`, exactly as in spec §7.4. Defaults: `urls: []`, `fields: []`, `passwordHistory: []`, `favorite: false`, `v: 1`, `type: "login"`. `urls[].match` defaults to `"domain"`.
  - `newItemPayload(partial: Partial<ItemPayload> & { name: string }): ItemPayload`
  - `encryptItem(accountKey, itemId: string, payload: ItemPayload): Promise<{ wrappedItemKey: EncString; payloadEnc: EncString }>`. A fresh item key each time the item is created. AAD is `item-key:${itemId}` for the key and `item:${itemId}` for the payload.
  - `reencryptItem(accountKey, itemId, wrappedItemKey, payload)`, which reuses the existing item key on edit.
  - `decryptItem(accountKey, itemId, wrappedItemKey, payloadEnc): Promise<ItemPayload>`. A schema mismatch → `DecryptError("invalid payload")`.
  - `encryptFolderName(accountKey, folderId, name): Promise<EncString>` (AAD `folder:${folderId}`) and `decryptFolderName(...)`.
  - `withPasswordChange(prev: ItemPayload, next: ItemPayload, now: Date): ItemPayload`. When the password changes, it pushes the old password onto `passwordHistory` (newest first, at most 10).

- [ ] **Step 1: Write the failing tests:** round trip; `decryptItem` with itemId `"b"` on a ciphertext made for `"a"` rejects `DecryptError`; an item with only `totp` and no password passes the schema; an invalid URL `match` value is rejected; `withPasswordChange` caps history at 10; folder name round trip and a folder-id swap rejects.
- [ ] **Step 2: Run** `T pnpm --filter @vault/core test item`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(core): item payload schema and per-item encryption`.

---

### Task 5: TOTP

**Files:**
- Create: `packages/core/src/totp/base32.ts`, `packages/core/src/totp/totp.ts`, `packages/core/src/totp/otpauth.ts`
- Modify: `packages/core/src/totp/schema.ts` (from Task 4). Make `secret` refine through `normalizeBase32`.
- Test: `packages/core/test/totp.test.ts`

**Interfaces:**
- Produces:
  - `TotpConfigSchema` / `type TotpConfig = { secret: string /* normalized Base32, no padding */; algorithm: "SHA1"|"SHA256"|"SHA512"; digits: 6|7|8; period: number /* default 30 */; issuer?: string; label?: string }`
  - `normalizeBase32(input: string): string`. It strips whitespace, `-` and `=` and uppercases. Characters outside A–Z/2–7 → `TotpSecretError`.
  - `base32Decode(s: string): Uint8Array`, `base32Encode(b: Uint8Array): string`
  - `hotp(key: Uint8Array, counter: bigint, algorithm, digits): Promise<string>` (RFC 4226 dynamic truncation, zero-padded)
  - `generateTotp(cfg: TotpConfig, nowMs: number): Promise<string>`
  - `secondsRemaining(cfg: TotpConfig, nowMs: number): number`
  - `parseOtpauthUri(uri: string): TotpConfig`. Only `otpauth://totp/` is accepted; `hotp` → `TotpSecretError("HOTP not supported")`. It decodes the label `Issuer:account`, and the `issuer` query param takes priority.
  - `toOtpauthUri(cfg: TotpConfig): string`
  - `parseTotpInput(input: string): TotpConfig`. It accepts a raw secret or an `otpauth://` URI. This is what the UI calls.

- [ ] **Step 1: Write the failing tests.** RFC 6238 Appendix B, 8 digits, period 30. The ASCII seeds are `"12345678901234567890"` (SHA1), `"12345678901234567890123456789012"` (SHA256) and the 64-byte `"1234567890"×6+"1234"` (SHA512):

```ts
const cases = [
  [59, "94287082", "46119246", "90693936"],
  [1111111109, "07081804", "68084774", "25091201"],
  [1111111111, "14050471", "67062674", "99943326"],
  [1234567890, "89005924", "91819424", "93441116"],
  [2000000000, "69279037", "90698825", "38618901"],
  [20000000000, "65353130", "77737706", "47863826"],
] as const;
```

Also: RFC 4226 HOTP SHA1 6-digit counters 0–2 → `755224`, `287082`, `359152`. `normalizeBase32("jbsw y3dp-ehpk 3pxp==")` gives `"JBSWY3DPEHPK3PXP"`. `"JBSW1"` throws `TotpSecretError`. `parseOtpauthUri("otpauth://totp/ACME%20Co:jane@x.com?secret=JBSWY3DPEHPK3PXP&issuer=ACME%20Co&digits=8&algorithm=SHA256")` gives issuer `"ACME Co"`, label `"jane@x.com"`, digits 8, SHA256, period 30. A `toOtpauthUri` → `parseOtpauthUri` round trip works. `secondsRemaining` at `nowMs = 59_000` with period 30 is `1`.
- [ ] **Step 2: Run** `T pnpm --filter @vault/core test totp`. Expected: FAIL.
- [ ] **Step 3: Implement** HMAC with `crypto.subtle.sign("HMAC")` and the counter as an 8-byte big-endian `bigint`.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(core): TOTP/HOTP with otpauth URI parsing`.

---

### Task 6: Password and passphrase generator

**Files:**
- Create: `packages/core/src/generator/random.ts`, `packages/core/src/generator/password.ts`, `packages/core/src/generator/passphrase.ts`, `packages/core/src/generator/strength.ts`, `packages/core/src/generator/eff-large-wordlist.ts`
- Test: `packages/core/test/generator.test.ts`

**Interfaces:**
- Produces:
  - `randomInt(maxExclusive: number): number`, using `crypto.getRandomValues` on a Uint32 with rejection sampling.
  - `type PasswordOptions = { length: number; upper: boolean; lower: boolean; digits: boolean; symbols: boolean; avoidAmbiguous: boolean; minPerSet: number }`, `DEFAULT_PASSWORD_OPTIONS = { length: 20, upper: true, lower: true, digits: true, symbols: true, avoidAmbiguous: false, minPerSet: 1 }`
  - Sets: upper `A–Z`, lower `a–z`, digits `0–9`, symbols `` !@#$%^&*()-_=+[]{};:,.?/~ ``. Ambiguous characters removed when `avoidAmbiguous` is on: `0 O 1 l I`.
  - `generatePassword(opts?: Partial<PasswordOptions>): string`. It meets `minPerSet` for each enabled set, then shuffles (Fisher–Yates with `randomInt`). Throws `GeneratorOptionsError` if no set is enabled, the length is outside 8–128, or `minPerSet × enabledSets > length`.
  - `type PassphraseOptions = { words: number; separator: string; capitalize: boolean; includeNumber: boolean }`, defaults `{ words: 5, separator: "-", capitalize: false, includeNumber: false }`. `words` outside 3–10 → `GeneratorOptionsError`.
  - `generatePassphrase(opts?: Partial<PassphraseOptions>): string`. `includeNumber` appends one random digit to one random word.
  - `estimateStrength(pw: string): { bits: number; label: "weak"|"fair"|"strong"|"very strong" }`. Bits are `length × log2(poolSize of character classes present)`. Thresholds: <40 weak, <60 fair, <80 strong, else very strong *(Claude's call)*.
  - `EFF_LARGE_WORDLIST: readonly string[]` (7776 entries), generated from https://www.eff.org/files/2016/07/18/eff_large_wordlist.txt with the dice numbers stripped.

- [ ] **Step 1: Write the failing tests:** the default length is 20 and contains all four sets; `minPerSet: 3` over 1000 runs always has ≥3 of each; `avoidAmbiguous` over 1000 runs never contains `0O1lI`; all sets off throws; `{length: 8, minPerSet: 3}` with 4 sets throws; length 7 or 129 throws; a passphrase with defaults has 5 words, all in the wordlist, joined with `-`; `words: 2` throws; `EFF_LARGE_WORDLIST.length === 7776`; `estimateStrength("aaaa").label === "weak"` and `estimateStrength(generatePassword()).label === "very strong"`; a χ² sanity check that `randomInt(6)` over 60 000 draws has every bucket between 9 400 and 10 600.
- [ ] **Step 2: Run** `T pnpm --filter @vault/core test generator`. Expected: FAIL.
- [ ] **Step 3: Implement.** Fetch the wordlist once with a script in `packages/core/scripts/fetch-wordlist.ts`, and commit the generated `.ts`.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(core): password and passphrase generator`.

---

### Task 7: Public API surface and CI

**Files:**
- Modify: `packages/core/src/index.ts` (re-export everything listed in the Produces blocks of Tasks 2–6, and nothing internal like `encryptWithIv`)
- Create: `.github/workflows/ci.yml`
- Test: `packages/core/test/public-api.test.ts`

**Interfaces:**
- Produces: the stable import surface `import { … } from "@vault/core"` for all later phases.

- [ ] **Step 1: Write a failing test** that snapshots `Object.keys(await import("../src/index")).sort()` and asserts that `encryptWithIv` is not exported.
- [ ] **Step 2: Run** it. Expected: FAIL (snapshot missing or extra exports).
- [ ] **Step 3: Finish `index.ts`** and write `ci.yml`. It runs on push and PR to `main`/`develop`, uses `ubuntu-latest`, Node 22 and corepack pnpm, and runs `pnpm install --frozen-lockfile`, `pnpm lint`, `pnpm typecheck` and `pnpm test`.
- [ ] **Step 4: Run** `T pnpm lint && T pnpm typecheck && T pnpm test`. Expected: all PASS.
- [ ] **Step 5: Commit** with `ci: lint, typecheck and test workflow`.
