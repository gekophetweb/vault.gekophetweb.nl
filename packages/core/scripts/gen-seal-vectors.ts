// One-off: generates test-vectors/seal.json. Run inside the tools container:
//   pnpm dlx tsx packages/core/scripts/gen-seal-vectors.ts
import { writeFileSync } from "node:fs";
import { x25519 } from "@noble/curves/ed25519.js";
import { utf8 } from "../src/crypto/encoding.js";
import { fingerprint, sealWithEphemeral } from "../src/crypto/seal.js";

const toHex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const seq = (n: number, start: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (start + i) & 0xff);
// Deterministic pseudo-random bytes (not secret; vectors only).
const pseudo = (n: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i * 131 + 17 + (i >> 3) * 7) & 0xff);

const cases = [
  { recipientPriv: seq(32, 0x01), ephPriv: seq(32, 0x41), iv: seq(12, 0xa0), plaintext: new Uint8Array(0), aad: new Uint8Array(0) },
  { recipientPriv: seq(32, 0x21), ephPriv: seq(32, 0x61), iv: seq(12, 0xb0), plaintext: utf8("team key material"), aad: utf8("team:1:user:2") },
  { recipientPriv: seq(32, 0x81), ephPriv: seq(32, 0xc1), iv: seq(12, 0xc0), plaintext: pseudo(1024), aad: utf8("team:9") },
];

const outCases = [];
for (const c of cases) {
  const recipientPub = x25519.getPublicKey(c.recipientPriv);
  outCases.push({
    recipientPrivHex: toHex(c.recipientPriv),
    recipientPubHex: toHex(recipientPub),
    ephPrivHex: toHex(c.ephPriv),
    ivHex: toHex(c.iv),
    plaintextHex: toHex(c.plaintext),
    aadHex: toHex(c.aad),
    sealed: await sealWithEphemeral(c.ephPriv, c.iv, recipientPub, c.plaintext, c.aad),
  });
}
const fpKey = new Uint8Array(32).fill(1);
const out = { fingerprint: { publicKeyHex: toHex(fpKey), value: await fingerprint(fpKey) }, cases: outCases };
writeFileSync(new URL("../test-vectors/seal.json", import.meta.url), JSON.stringify(out, null, 2) + "\n");
