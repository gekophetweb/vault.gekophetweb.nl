// One-off: generates test-vectors/formats.json. Run inside the tools container:
//   pnpm dlx tsx packages/core/scripts/gen-format-vectors.ts
//
// Changing any value in formats.json means existing user data no longer decrypts.
// NEVER regenerate it to make a failing test pass. test/formats.test.ts only decrypts.
import { writeFileSync } from "node:fs";
import { ACCOUNT_KEY_AAD } from "../src/account.js";
import { encryptWithIv } from "../src/crypto/aead.js";
import { utf8 } from "../src/crypto/encoding.js";
import { HKDF_INFO, hkdf } from "../src/crypto/hkdf.js";
import { folderAad } from "../src/folder.js";
import { itemAad, itemKeyAad } from "../src/item.js";
import { formatRecoveryKey } from "../src/recovery-key.js";

const toHex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const seq = (n: number, start: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (start + i) & 0xff);

// Fixed inputs. Never random.
const wrapKey = seq(32, 0x10);
const accountKey = seq(32, 0x50);
const recoveryBytes = seq(32, 0x90);
const itemKey = seq(32, 0xd0);

const accountKeyWrap = {
  wrapKeyHex: toHex(wrapKey),
  accountKeyHex: toHex(accountKey),
  ivHex: toHex(seq(12, 0x01)),
  wrappedAccountKey: await encryptWithIv(wrapKey, seq(12, 0x01), accountKey, ACCOUNT_KEY_AAD),
};

const recoveryWrapKey = await hkdf(recoveryBytes, HKDF_INFO.recovery);
const recoveryWrap = {
  recoveryBytesHex: toHex(recoveryBytes),
  recoveryKey: formatRecoveryKey(recoveryBytes),
  accountKeyHex: toHex(accountKey),
  ivHex: toHex(seq(12, 0x21)),
  wrappedAccountKeyRecovery: await encryptWithIv(recoveryWrapKey, seq(12, 0x21), accountKey, ACCOUNT_KEY_AAD),
};

const itemId = "item-0001";
const payload = {
  v: 1,
  type: "login",
  name: "Bank \u2713",
  username: "jane@example.com",
  password: "p\u00e4ssw\u00f6rd \ud83d\ude00",
  urls: [{ url: "https://bank.example", match: "host" }],
  totp: { secret: "JBSWY3DPEHPK3PXP", algorithm: "SHA1", digits: 6, period: 30 },
  notes: "frozen vector",
  fields: [{ name: "pin", value: "1234", hidden: true }],
  passwordHistory: [{ password: "old", changedAt: "2026-01-01T00:00:00.000Z" }],
  favorite: true,
};
const payloadJson = JSON.stringify(payload);
const item = {
  id: itemId,
  accountKeyHex: toHex(accountKey),
  itemKeyHex: toHex(itemKey),
  wrapIvHex: toHex(seq(12, 0x31)),
  payloadIvHex: toHex(seq(12, 0x41)),
  payloadJson,
  wrappedItemKey: await encryptWithIv(accountKey, seq(12, 0x31), itemKey, itemKeyAad(itemId)),
  payloadEnc: await encryptWithIv(itemKey, seq(12, 0x41), utf8(payloadJson), itemAad(itemId)),
};

const folderId = "folder-0001";
const folderName = "Pers\u00f6nlich \u2713";
const folder = {
  id: folderId,
  name: folderName,
  accountKeyHex: toHex(accountKey),
  ivHex: toHex(seq(12, 0x61)),
  nameEnc: await encryptWithIv(accountKey, seq(12, 0x61), utf8(folderName), folderAad(folderId)),
};

const out = {
  _comment: "Changing any value here means existing user data no longer decrypts. Never regenerate.",
  accountKeyWrap,
  recoveryWrap,
  item,
  folder,
};
writeFileSync(new URL("../test-vectors/formats.json", import.meta.url), JSON.stringify(out, null, 2) + "\n");
