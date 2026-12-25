// One-off: generates test-vectors/sign-keys.json. Run inside the tools container:
//   pnpm dlx tsx packages/core/scripts/gen-sign-keys-vectors.ts
import { writeFileSync } from "node:fs";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { encryptWithIv } from "../src/crypto/aead.js";
import { toB64url } from "../src/crypto/encoding.js";
import { SIGN_PRIVATE_KEY_AAD, signEncryptionKey, signKeyHash, signTeamChange } from "../src/sign-keys.js";

const toHex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const seq = (n: number, start: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (start + i) & 0xff);

const seed = seq(32, 0x21);
const accountKey = seq(32, 0x01);
const encPublicKey = x25519.getPublicKey(seq(32, 0x11));
const userId = "user-1";
const publicKey = ed25519.getPublicKey(seed);

const teamChange = {
  userId,
  method: "POST",
  path: "/api/teams/0190a0a0-0000-7000-8000-0000000000a1/rotate",
  accessToken: "header.payload.signature",
  body: '{"name":"caf\u00e9"}',
};

const out = {
  seedHex: toHex(seed),
  accountKeyHex: toHex(accountKey),
  userId,
  encPublicKeyHex: toHex(encPublicKey),
  signPublicKey: toB64url(publicKey),
  signPrivateKeyEnc: await encryptWithIv(accountKey, seq(12, 0x70), seed, SIGN_PRIVATE_KEY_AAD),
  keySig: signEncryptionKey({ publicKey, privateKey: seed }, userId, encPublicKey),
  signKeyHash: await signKeyHash(publicKey),
  teamChange,
  teamChangeSig: await signTeamChange({ publicKey, privateKey: seed }, teamChange),
};
writeFileSync(new URL("../test-vectors/sign-keys.json", import.meta.url), JSON.stringify(out, null, 2) + "\n");
