import { z } from "zod";
import { assertNotWiped, decrypt, encrypt, generateKey, unwrapKey, wrapKey, type EncString } from "./crypto/aead.js";
import { fromB64url, fromUtf8, toB64url, utf8 } from "./crypto/encoding.js";
import { DecryptError } from "./crypto/errors.js";
import { wrongInList } from "./first-wrong.js";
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

/**
 * The verified members of a team: each confirmed member's user id and the exact public key (b64url)
 * an admin sealed the team key to. Encrypted with the team key, so the server can neither read nor
 * forge it; a rotation seals only to these keys.
 */
export const TeamRosterSchema = z.object({
  members: z.array(z.object({ userId: z.string(), publicKey: z.string() })),
});
export type TeamRoster = z.infer<typeof TeamRosterSchema>;

/** Internal (vector generation only): not exported from index. Changing these locks teams out. */
export const teamKeyAad = (r: TeamRef, userId: string) => utf8(`team-key:${r.teamId}:${r.keyVersion}:${userId}`);
export const teamItemKeyAad = (r: TeamRef, itemId: string) =>
  utf8(`team-item-key:${r.teamId}:${r.keyVersion}:${itemId}`);
export const teamFolderAad = (r: TeamRef, folderId: string) =>
  utf8(`team-folder:${r.teamId}:${r.keyVersion}:${folderId}`);
export const teamNameAad = (r: TeamRef) => utf8(`team-name:${r.teamId}:${r.keyVersion}`);
export const teamNotesAad = (r: TeamRef) => utf8(`team-notes:${r.teamId}:${r.keyVersion}`);
export const teamRosterAad = (r: TeamRef) => utf8(`team-roster:${r.teamId}:${r.keyVersion}`);
/**
 * `r` is the NEW key's ref: the link wraps key `keyVersion - 1` under key `keyVersion`. It points
 * backwards on purpose, so an old key (held by a removed member) never opens a newer one. The label
 * differs from the earlier forward links ("team-key-chain"), so those can never be read as these.
 */
export const teamKeyChainAad = (r: TeamRef) => utf8(`team-key-back:${r.teamId}:${r.keyVersion}`);

/** Internal: not exported from index. Changing this label breaks every stored anchor. */
const teamKeyAnchorMsg = (r: TeamRef): Uint8Array => utf8(`team-key-anchor:${r.teamId}:${r.keyVersion}`);

async function hmacAnchor(teamKey: Uint8Array, ref: TeamRef): Promise<Uint8Array> {
  const k = await globalThis.crypto.subtle.importKey(
    "raw",
    new Uint8Array(teamKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await globalThis.crypto.subtle.sign("HMAC", k, new Uint8Array(teamKeyAnchorMsg(ref))));
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/**
 * A fingerprint of the team key for this team and version: HMAC-SHA256 keyed by the team key over
 * `team-key-anchor:<teamId>:<keyVersion>`, b64url. A device records it so a later, different key
 * offered for the same team and version is noticed. It reveals nothing usable about the key.
 */
export async function teamKeyAnchor(teamKey: Uint8Array, ref: TeamRef): Promise<string> {
  return toB64url(await hmacAnchor(teamKey, ref));
}

/** True when `h` is the anchor of `teamKey` at `ref`. Malformed `h` gives false, never a throw. */
export async function checkTeamKeyAnchor(teamKey: Uint8Array, ref: TeamRef, h: string): Promise<boolean> {
  let given: Uint8Array;
  try {
    given = fromB64url(h);
  } catch {
    return false;
  }
  if (given.length !== 32) return false;
  return sameBytes(given, await hmacAnchor(teamKey, ref));
}

export function createTeamKey(): Uint8Array {
  return generateKey();
}

export async function sealTeamKey(
  teamKey: Uint8Array,
  recipientPub: Uint8Array,
  ref: TeamRef,
  userId: string,
): Promise<SealedString> {
  assertNotWiped(teamKey);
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

/**
 * Moves a team item under the next team key, with a fresh item key. The plaintext bytes are not parsed, so an item a
 * newer app wrote survives as it is. Throws DecryptError when `fromKey` at `from` doesn't open it.
 */
export async function rekeyTeamItem(
  fromKey: Uint8Array,
  from: TeamRef,
  toKey: Uint8Array,
  to: TeamRef,
  itemId: string,
  wrappedItemKey: string,
  payloadEnc: string,
): Promise<EncryptedItem> {
  const oldItemKey = await unwrapKey(fromKey, wrappedItemKey, teamItemKeyAad(from, itemId));
  const itemKey = generateKey();
  try {
    const plaintext = await decrypt(oldItemKey, payloadEnc, itemAad(itemId));
    try {
      return {
        wrappedItemKey: await wrapKey(toKey, itemKey, teamItemKeyAad(to, itemId)),
        payloadEnc: await encrypt(itemKey, plaintext, itemAad(itemId)),
      };
    } finally {
      plaintext.fill(0);
    }
  } finally {
    oldItemKey.fill(0);
    itemKey.fill(0);
  }
}

/** A team folder's name under the next team key. Throws DecryptError when `fromKey` at `from` doesn't open it. */
export async function rekeyTeamFolderName(
  fromKey: Uint8Array,
  from: TeamRef,
  toKey: Uint8Array,
  to: TeamRef,
  folderId: string,
  nameEnc: string,
): Promise<EncString> {
  return encrypt(toKey, await decrypt(fromKey, nameEnc, teamFolderAad(from, folderId)), teamFolderAad(to, folderId));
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
  const parsed = wrongInList(TeamNotesSchema, json) ? null : TeamNotesSchema.safeParse(json);
  if (!parsed?.success) throw new DecryptError("invalid notes");
  // Any admin can write them, with a few characters for each of half a million entries: each item only once (security audit
  // 2026-12-31, sixteenth round).
  const ids = (list: string[]) => [...new Set(list)];
  return { removals: parsed.data.removals.map((r) => ({ ...r, itemIds: ids(r.itemIds), done: ids(r.done) })) };
}

export function encryptTeamRoster(teamKey: Uint8Array, ref: TeamRef, roster: TeamRoster): Promise<EncString> {
  return encrypt(teamKey, utf8(JSON.stringify(TeamRosterSchema.parse(roster))), teamRosterAad(ref));
}

export async function decryptTeamRoster(teamKey: Uint8Array, ref: TeamRef, rosterEnc: string): Promise<TeamRoster> {
  const plaintext = await decrypt(teamKey, rosterEnc, teamRosterAad(ref));
  let json: unknown;
  try {
    json = JSON.parse(fromUtf8(plaintext));
  } catch {
    throw new DecryptError("invalid roster");
  }
  const parsed = TeamRosterSchema.safeParse(json);
  if (!parsed.success) throw new DecryptError("invalid roster");
  return parsed.data;
}

/**
 * The key chain, pointing backwards: the key one version before `next` wrapped by `nextKey` (at
 * `next.keyVersion`). A member offered a newly sealed key opens the links down from it and checks
 * that they end in the key it already holds. Backwards, so an old key opens nothing newer: a removed
 * member who kept it learns no later key from the stored links.
 */
export function wrapTeamKeyLink(nextKey: Uint8Array, prevKey: Uint8Array, next: TeamRef): Promise<EncString> {
  return wrapKey(nextKey, prevKey, teamKeyChainAad(next));
}

/** Opens the link of `next` with the key of `next.keyVersion`, giving the key one version before it. */
export function unwrapTeamKeyLink(nextKey: Uint8Array, linkEnc: string, next: TeamRef): Promise<Uint8Array> {
  return unwrapKey(nextKey, linkEnc, teamKeyChainAad(next));
}

export type RotateTeamInput = {
  teamId: string;
  fromVersion: number;
  /** The team key of `fromVersion`: the new key wraps it into the key chain (`keyLink`). */
  fromKey: Uint8Array;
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
  /** The members sealed to (user id and public key), encrypted under the new key. */
  rosterEnc: EncString;
  /** The old key wrapped by the new one (`team-key-back:<teamId>:<keyVersion>`). */
  keyLink: EncString;
  members: { userId: string; wrappedTeamKey: SealedString }[];
  items: { id: string; wrappedItemKey: EncString; payloadEnc: EncString }[];
  folders: { id: string; nameEnc: EncString }[];
};

/**
 * Fresh team key at `fromVersion + 1`; every item gets a fresh item key. The new roster is exactly
 * `members` (the keys sealed to), and the key link chains the new key back to `fromKey`.
 */
export async function rotateTeam(input: RotateTeamInput): Promise<{ teamKey: Uint8Array; body: RotateTeamBody }> {
  const ref: TeamRef = { teamId: input.teamId, keyVersion: input.fromVersion + 1 };
  const teamKey = createTeamKey();
  const roster: TeamRoster = {
    members: input.members.map((m) => ({ userId: m.userId, publicKey: toB64url(m.publicKey) })),
  };
  const body: RotateTeamBody = {
    keyVersion: ref.keyVersion,
    nameEnc: await encryptTeamName(teamKey, ref, input.name),
    notesEnc: await encryptTeamNotes(teamKey, ref, input.notes),
    rosterEnc: await encryptTeamRoster(teamKey, ref, roster),
    keyLink: await wrapTeamKeyLink(teamKey, input.fromKey, ref),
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
