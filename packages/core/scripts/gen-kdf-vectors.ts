// One-off: generates test-vectors/kdf.json. Run inside the tools container:
//   pnpm dlx tsx packages/core/scripts/gen-kdf-vectors.ts
import { writeFileSync } from "node:fs";
import { toB64url } from "../src/crypto/encoding.js";
import { DEFAULT_KDF, deriveMasterKey, deriveSubKeys } from "../src/crypto/kdf.js";

const seq = (n: number, start: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (start + i) & 0xff);

const cases = [
  { password: "correct horse battery staple", salt: seq(16, 0x00) },
  { password: "café", salt: seq(16, 0x10) }, // decomposed input; masterKey is the NFC derivation
  { password: "päss 😀 wörd", salt: seq(16, 0x20) }, // emoji
];

const out = [];
for (const c of cases) {
  const mk = await deriveMasterKey(c.password.normalize("NFC"), c.salt, DEFAULT_KDF);
  const sub = await deriveSubKeys(mk);
  out.push({
    password: c.password,
    salt: toB64url(c.salt),
    kdf: DEFAULT_KDF,
    masterKey: toB64url(mk),
    authKey: toB64url(sub.authKey),
    wrapKey: toB64url(sub.wrapKey),
  });
}
writeFileSync(new URL("../test-vectors/kdf.json", import.meta.url), JSON.stringify(out, null, 2) + "\n");
