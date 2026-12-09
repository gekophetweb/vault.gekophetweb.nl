// One-off: generates test-vectors/space-list.json. Run inside the tools container:
//   pnpm dlx tsx packages/core/scripts/gen-space-list-vectors.ts
//
// Changing any value in space-list.json means existing space lists no longer decrypt.
import { writeFileSync } from "node:fs";
import { encryptWithIv } from "../src/crypto/aead.js";
import { encodeSpaceList, spaceListAad, type SpaceList } from "../src/space-list.js";

const toHex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const seq = (n: number, start: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (start + i) & 0xff);

const userId = "user-1";
const accountKey = seq(32, 0x21);
const list: SpaceList = {
  version: 7,
  entries: {
    "team-personal": { state: "known", kind: "personal", at: "2026-12-01T10:00:00.000Z" },
    "team-shared": { state: "known", kind: "team", at: "2026-12-02T11:00:00.000Z" },
    "team-left": { state: "dropped", kind: "team", highestVersion: 3, at: "2026-12-03T12:00:00.000Z" },
  },
  // Written by a newer client: kept as it is, never used for trust.
  opaque: { "team-future": { state: "k", kind: "x", at: "2026-12-04T13:00:00.000Z" } },
};
const plaintext = encodeSpaceList(list);

const out = {
  userId,
  accountKeyHex: toHex(accountKey),
  list,
  /** The plaintext without its padding (ASCII spaces up to plaintextLength). */
  plaintextJson: new TextDecoder().decode(plaintext).trimEnd(),
  plaintextLength: plaintext.length,
  enc: await encryptWithIv(accountKey, seq(12, 0x80), plaintext, spaceListAad(userId)),
};
writeFileSync(new URL("../test-vectors/space-list.json", import.meta.url), JSON.stringify(out, null, 2) + "\n");
