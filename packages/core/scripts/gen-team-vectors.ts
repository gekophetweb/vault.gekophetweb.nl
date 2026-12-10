// One-off: generates test-vectors/team.json. Run inside the tools container:
//   pnpm dlx tsx packages/core/scripts/gen-team-vectors.ts
import { writeFileSync } from "node:fs";
import { x25519 } from "@noble/curves/ed25519.js";
import { encryptWithIv } from "../src/crypto/aead.js";
import { toB64url, utf8 } from "../src/crypto/encoding.js";
import { sealWithEphemeral } from "../src/crypto/seal.js";
import { itemAad } from "../src/item.js";
import {
  teamFolderAad,
  teamItemKeyAad,
  teamKeyAad,
  teamKeyAnchor,
  teamKeyChainAad,
  teamNameAad,
  teamNotesAad,
  teamRosterAad,
} from "../src/team.js";

const toHex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const seq = (n: number, start: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (start + i) & 0xff);

const ref = { teamId: "team-1", keyVersion: 2 };
const userId = "user-1";
const itemId = "item-1";
const folderId = "folder-1";
const userPriv = seq(32, 0x11);
const userPub = x25519.getPublicKey(userPriv);
const teamKey = seq(32, 0x51);
/** The key of version keyVersion - 1, which the key link (under teamKey) wraps. */
const prevTeamKey = seq(32, 0x41);
const itemKey = seq(32, 0x71);
const payload = { v: 1, type: "login", name: "Shared login", username: "ops", password: "s3cret", urls: [], fields: [], passwordHistory: [], favorite: false };
const notes = { removals: [{ email: "gone@example.com", at: "2026-01-01T00:00:00.000Z", itemIds: [itemId], done: [] as string[] }] };
const name = "Acme Ops";
const folderName = "Infrastructure";
const roster = { members: [{ userId, publicKey: toB64url(userPub) }] };

const out = {
  teamId: ref.teamId,
  keyVersion: ref.keyVersion,
  userId,
  itemId,
  folderId,
  userPrivateHex: toHex(userPriv),
  userPublicHex: toHex(userPub),
  teamKeyHex: toHex(teamKey),
  sealedTeamKey: await sealWithEphemeral(seq(32, 0x31), seq(12, 0x90), userPub, teamKey, teamKeyAad(ref, userId)),
  item: {
    payload,
    wrappedItemKey: await encryptWithIv(teamKey, seq(12, 0xa0), itemKey, teamItemKeyAad(ref, itemId)),
    payloadEnc: await encryptWithIv(itemKey, seq(12, 0xb0), utf8(JSON.stringify(payload)), itemAad(itemId)),
  },
  folderName,
  folderNameEnc: await encryptWithIv(teamKey, seq(12, 0xc0), utf8(folderName), teamFolderAad(ref, folderId)),
  name,
  nameEnc: await encryptWithIv(teamKey, seq(12, 0xd0), utf8(name), teamNameAad(ref)),
  notes,
  notesEnc: await encryptWithIv(teamKey, seq(12, 0xe0), utf8(JSON.stringify(notes)), teamNotesAad(ref)),
  roster,
  rosterEnc: await encryptWithIv(teamKey, seq(12, 0xf0), utf8(JSON.stringify(roster)), teamRosterAad(ref)),
  prevTeamKeyHex: toHex(prevTeamKey),
  keyLink: await encryptWithIv(teamKey, seq(12, 0x60), prevTeamKey, teamKeyChainAad(ref)),
  anchor: await teamKeyAnchor(teamKey, ref),
};
writeFileSync(new URL("../test-vectors/team.json", import.meta.url), JSON.stringify(out, null, 2) + "\n");
