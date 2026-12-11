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

// Entries with a team key anchor (both states, and a reset), under their own key so the frozen keys above stay as they are.
const anchorH = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"; // a 43-char b64url value
const anchoredList: SpaceList = {
  version: 9,
  entries: {
    "team-known": { state: "known", kind: "team", anchor: { v: 2, h: anchorH, at: "2026-12-05T10:00:00.000Z" }, at: "2026-12-02T11:00:00.000Z" },
    "team-dropped": {
      state: "dropped",
      kind: "team",
      highestVersion: 3,
      anchor: { v: 3, h: anchorH, at: "2026-12-06T10:00:00.000Z" },
      at: "2026-12-03T12:00:00.000Z",
    },
    "team-reset": { state: "known", kind: "team", anchor: { reset: true, at: "2026-12-07T10:00:00.000Z" }, at: "2026-12-04T09:00:00.000Z" },
  },
};
const anchoredPlaintext = encodeSpaceList(anchoredList);
const withAnchors = {
  userId,
  accountKeyHex: toHex(accountKey),
  list: anchoredList,
  plaintextJson: new TextDecoder().decode(anchoredPlaintext).trimEnd(),
  plaintextLength: anchoredPlaintext.length,
  enc: await encryptWithIv(accountKey, seq(12, 0x81), anchoredPlaintext, spaceListAad(userId)),
};

// Team entries with trust (design §5.5): a check only, a check with a verified list, and none. Under the top-level key and user.
const trustA = "123e4567-e89b-42d3-a456-426614174000";
const trustedList: SpaceList = {
  version: 9,
  entries: {
    "team-checked": { state: "known", kind: "team", trust: { a: trustA, k: "C".repeat(43), at: "2026-12-05T09:00:00.000Z" }, at: "2026-12-02T11:00:00.000Z" },
    "team-chained": {
      state: "known",
      kind: "team",
      trust: { a: trustA, k: "C".repeat(43), s: 4, h: "D".repeat(43), at: "2026-12-06T09:00:00.000Z" },
      at: "2026-12-03T11:00:00.000Z",
    },
    "team-plain": { state: "known", kind: "team", at: "2026-12-04T11:00:00.000Z" },
  },
};
const trustedPlaintext = encodeSpaceList(trustedList);
const withTrust = {
  list: trustedList,
  plaintextJson: new TextDecoder().decode(trustedPlaintext).trimEnd(),
  plaintextLength: trustedPlaintext.length,
  enc: await encryptWithIv(accountKey, seq(12, 0x80), trustedPlaintext, spaceListAad(userId)),
};

// Written with trust padding on (release B): the personal entries carry the trust dummy, the team entries don't.
// `list` is what reading gives back (the dummy is dropped); encoding it again with `padTrust` gives these bytes.
const paddedList: SpaceList = {
  version: 11,
  entries: {
    "vault-known": { state: "known", kind: "personal", anchor: { v: 1, h: anchorH, at: "2026-12-05T10:00:00.000Z" }, at: "2026-12-01T10:00:00.000Z" },
    "vault-dropped": { state: "dropped", kind: "personal", highestVersion: 2, at: "2026-12-02T10:00:00.000Z" },
    "team-chained": {
      state: "known",
      kind: "team",
      anchor: { v: 1, h: anchorH, at: "2026-12-05T10:00:00.000Z" },
      trust: { a: trustA, k: "C".repeat(43), s: 4, h: "D".repeat(43), at: "2026-12-06T09:00:00.000Z" },
      at: "2026-12-03T11:00:00.000Z",
    },
  },
};
const paddedPlaintext = encodeSpaceList(paddedList, { padTrust: true });
const withTrustPadding = {
  userId,
  accountKeyHex: toHex(accountKey),
  list: paddedList,
  plaintextJson: new TextDecoder().decode(paddedPlaintext).trimEnd(),
  plaintextLength: paddedPlaintext.length,
  enc: await encryptWithIv(accountKey, seq(12, 0x82), paddedPlaintext, spaceListAad(userId)),
};

writeFileSync(
  new URL("../test-vectors/space-list.json", import.meta.url),
  JSON.stringify({ ...out, withAnchors, withTrust, withTrustPadding }, null, 2) + "\n",
);
