import { z } from "zod";
import { decrypt, encrypt, generateKey, unwrapKey, wrapKey, type EncString } from "./crypto/aead.js";
import { fromUtf8, utf8 } from "./crypto/encoding.js";
import { DecryptError } from "./crypto/errors.js";
import { openSealed, seal, type SealedString } from "./crypto/seal.js";
import { decodePayload, itemAad, parsePayload, type EncryptedItem, type ItemPayload } from "./item.js";
import type { UserKeys } from "./user-keys.js";

export type TeamRef = { teamId: string; keyVersion: number };

export const TeamNotesSchema = z.object({
  removals: z.array(
    z.object({
      email: z.string(),
      at: z.string(),
      itemIds: z.array(z.string()),
      done: z.array(z.string()),
    }),
  ),
});
export type TeamNotes = z.infer<typeof TeamNotesSchema>;

/** Internal (vector generation only): not exported from index. Changing these locks teams out. */
export const teamKeyAad = (r: TeamRef, userId: string) => utf8(`team-key:${r.teamId}:${r.keyVersion}:${userId}`);
export const teamItemKeyAad = (r: TeamRef, itemId: string) =>
  utf8(`team-item-key:${r.teamId}:${r.keyVersion}:${itemId}`);
export const teamFolderAad = (r: TeamRef, folderId: string) =>
  utf8(`team-folder:${r.teamId}:${r.keyVersion}:${folderId}`);
export const teamNameAad = (r: TeamRef) => utf8(`team-name:${r.teamId}:${r.keyVersion}`);
export const teamNotesAad = (r: TeamRef) => utf8(`team-notes:${r.teamId}:${r.keyVersion}`);

export function createTeamKey(): Uint8Array {
  return generateKey();
}

export function sealTeamKey(
  teamKey: Uint8Array,
  recipientPub: Uint8Array,
  ref: TeamRef,
  userId: string,
): Promise<SealedString> {
  return seal(recipientPub, teamKey, teamKeyAad(ref, userId));
}

export function openTeamKey(me: UserKeys, sealed: string, ref: TeamRef, userId: string): Promise<Uint8Array> {
  return openSealed(me, sealed, teamKeyAad(ref, userId));
}

export async function encryptTeamItem(
  teamKey: Uint8Array,
  ref: TeamRef,
  itemId: string,
  payload: ItemPayload,
): Promise<EncryptedItem> {
  const itemKey = generateKey();
  return {
    wrappedItemKey: await wrapKey(teamKey, itemKey, teamItemKeyAad(ref, itemId)),
    payloadEnc: await encrypt(itemKey, utf8(JSON.stringify(parsePayload(payload))), itemAad(itemId)),
  };
}

export async function reencryptTeamItem(
  teamKey: Uint8Array,
  ref: TeamRef,
  itemId: string,
  wrappedItemKey: string,
  payload: ItemPayload,
): Promise<EncryptedItem> {
  const itemKey = await unwrapKey(teamKey, wrappedItemKey, teamItemKeyAad(ref, itemId));
  return {
    wrappedItemKey: wrappedItemKey as EncString,
    payloadEnc: await encrypt(itemKey, utf8(JSON.stringify(parsePayload(payload))), itemAad(itemId)),
  };
}

export async function decryptTeamItem(
  teamKey: Uint8Array,
  ref: TeamRef,
  itemId: string,
  wrappedItemKey: string,
  payloadEnc: string,
): Promise<ItemPayload> {
  const itemKey = await unwrapKey(teamKey, wrappedItemKey, teamItemKeyAad(ref, itemId));
  return decodePayload(await decrypt(itemKey, payloadEnc, itemAad(itemId)));
}

export function encryptTeamFolderName(
  teamKey: Uint8Array,
  ref: TeamRef,
  folderId: string,
  name: string,
): Promise<EncString> {
  return encrypt(teamKey, utf8(name), teamFolderAad(ref, folderId));
}

export async function decryptTeamFolderName(
  teamKey: Uint8Array,
  ref: TeamRef,
  folderId: string,
  nameEnc: string,
): Promise<string> {
  return fromUtf8(await decrypt(teamKey, nameEnc, teamFolderAad(ref, folderId)));
}

export function encryptTeamName(teamKey: Uint8Array, ref: TeamRef, name: string): Promise<EncString> {
  return encrypt(teamKey, utf8(name), teamNameAad(ref));
}

export async function decryptTeamName(teamKey: Uint8Array, ref: TeamRef, nameEnc: string): Promise<string> {
  return fromUtf8(await decrypt(teamKey, nameEnc, teamNameAad(ref)));
}

export function encryptTeamNotes(teamKey: Uint8Array, ref: TeamRef, notes: TeamNotes): Promise<EncString> {
  return encrypt(teamKey, utf8(JSON.stringify(TeamNotesSchema.parse(notes))), teamNotesAad(ref));
}

export async function decryptTeamNotes(teamKey: Uint8Array, ref: TeamRef, notesEnc: string): Promise<TeamNotes> {
  const plaintext = await decrypt(teamKey, notesEnc, teamNotesAad(ref));
  let json: unknown;
  try {
    json = JSON.parse(fromUtf8(plaintext));
  } catch {
    throw new DecryptError("invalid notes");
  }
  const parsed = TeamNotesSchema.safeParse(json);
  if (!parsed.success) throw new DecryptError("invalid notes");
  return parsed.data;
}

export type RotateTeamInput = {
  teamId: string;
  fromVersion: number;
  name: string;
  notes: TeamNotes;
  members: { userId: string; publicKey: Uint8Array }[];
  items: { id: string; payload: ItemPayload }[];
  folders: { id: string; name: string }[];
};

export type RotateTeamBody = {
  keyVersion: number;
  nameEnc: EncString;
  notesEnc: EncString;
  members: { userId: string; wrappedTeamKey: SealedString }[];
  items: { id: string; wrappedItemKey: EncString; payloadEnc: EncString }[];
  folders: { id: string; nameEnc: EncString }[];
};

/** Fresh team key at `fromVersion + 1`; every item gets a fresh item key. */
export async function rotateTeam(input: RotateTeamInput): Promise<{ teamKey: Uint8Array; body: RotateTeamBody }> {
  const ref: TeamRef = { teamId: input.teamId, keyVersion: input.fromVersion + 1 };
  const teamKey = createTeamKey();
  const body: RotateTeamBody = {
    keyVersion: ref.keyVersion,
    nameEnc: await encryptTeamName(teamKey, ref, input.name),
    notesEnc: await encryptTeamNotes(teamKey, ref, input.notes),
    members: await Promise.all(
      input.members.map(async (m) => ({
        userId: m.userId,
        wrappedTeamKey: await sealTeamKey(teamKey, m.publicKey, ref, m.userId),
      })),
    ),
    items: await Promise.all(
      input.items.map(async (i) => ({ id: i.id, ...(await encryptTeamItem(teamKey, ref, i.id, i.payload)) })),
    ),
    folders: await Promise.all(
      input.folders.map(async (f) => ({ id: f.id, nameEnc: await encryptTeamFolderName(teamKey, ref, f.id, f.name) })),
    ),
  };
  return { teamKey, body };
}
