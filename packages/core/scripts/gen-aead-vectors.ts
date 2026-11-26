// One-off: generates test-vectors/aead.json. Run inside the tools container:
//   pnpm dlx tsx packages/core/scripts/gen-aead-vectors.ts
import { writeFileSync } from "node:fs";
import { encryptWithIv } from "../src/crypto/aead.js";
import { utf8 } from "../src/crypto/encoding.js";

const toHex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const seq = (n: number, start: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (start + i) & 0xff);

const cases = [
  { key: seq(32, 0x00), iv: seq(12, 0xa0), plaintext: new Uint8Array(0), aad: new Uint8Array(0) },
  { key: seq(32, 0x20), iv: seq(12, 0xb0), plaintext: utf8("hello vault"), aad: utf8("item:1") },
  { key: seq(32, 0x40), iv: seq(12, 0xc0), plaintext: utf8("pässwörd ✓ 日本語 😀"), aad: utf8("vault:ü") },
];

const out = [];
for (const c of cases) {
  out.push({
    keyHex: toHex(c.key),
    ivHex: toHex(c.iv),
    plaintextHex: toHex(c.plaintext),
    aadHex: toHex(c.aad),
    enc: await encryptWithIv(c.key, c.iv, c.plaintext, c.aad),
  });
}
writeFileSync(new URL("../test-vectors/aead.json", import.meta.url), JSON.stringify(out, null, 2) + "\n");
