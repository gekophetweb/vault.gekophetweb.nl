// One-off: generates test-vectors/signed-roster.json. Run inside the tools container:
//   pnpm dlx tsx packages/core/scripts/gen-signed-roster-vectors.ts
import { writeFileSync } from "node:fs";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { toB64url } from "../src/crypto/encoding.js";
import { canonicalJson } from "../src/canonical-json.js";
import { rosterHash, signRoster } from "../src/signed-roster.js";
import { signEncryptionKey } from "../src/sign-keys.js";

const toHex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const seq = (n: number, start: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (start + i) & 0xff);

function member(userId: string, encSeed: number, signSeed: number, role: "admin" | "member") {
  const sign = { publicKey: ed25519.getPublicKey(seq(32, signSeed)), privateKey: seq(32, signSeed) };
  const encPublic = x25519.getPublicKey(seq(32, encSeed));
  return {
    userId,
    publicKey: toB64url(encPublic),
    signPublicKey: toB64url(sign.publicKey),
    keySig: signEncryptionKey(sign, userId, encPublic),
    role,
  };
}

const teamKey = seq(32, 0x51);
const signSeed = seq(32, 0x21);
const unsigned = {
  teamId: "team-1",
  seq: 1,
  keyVersion: 1,
  prevHash: null,
  members: [member("user-2", 0x41, 0x31, "member"), member("user-1", 0x11, 0x21, "admin")],
  signer: "user-1",
};
const signed = await signRoster(unsigned, teamKey, { publicKey: ed25519.getPublicKey(signSeed), privateKey: signSeed });

// Second vector: non-ASCII, quote, backslash and a non-BMP character in the strings.
const odd = member('ü-ñ-"/\\-😀', 0x61, 0x71, "member");
const unicodeUnsigned = {
  teamId: "t-ü-😀",
  seq: 2,
  keyVersion: 1,
  prevHash: toB64url(seq(32, 0x90)),
  members: [odd, member("user-1", 0x11, 0x21, "admin")],
  signer: "user-1",
};
const unicodeSigned = await signRoster(unicodeUnsigned, teamKey, { publicKey: ed25519.getPublicKey(signSeed), privateKey: signSeed });

const out = {
  teamKeyHex: toHex(teamKey),
  signSeedHex: toHex(signSeed),
  unsigned,
  signed,
  canonicalBody: new TextDecoder().decode(canonicalJson(signed.body)),
  rosterHash: await rosterHash(signed),
  unicode: {
    signSeedHex: toHex(signSeed),
    unsigned: unicodeUnsigned,
    signed: unicodeSigned,
    canonicalBody: new TextDecoder().decode(canonicalJson(unicodeSigned.body)),
    rosterHash: await rosterHash(unicodeSigned),
  },
};
writeFileSync(new URL("../test-vectors/signed-roster.json", import.meta.url), JSON.stringify(out, null, 2) + "\n");
