import { z } from "zod";
import { decrypt, encrypt, type EncString } from "./crypto/aead.js";
import { fromUtf8, utf8 } from "./crypto/encoding.js";
import { DecryptError } from "./crypto/errors.js";

const SpaceListEntrySchema = z.object({
  state: z.enum(["known", "dropped"]),
  kind: z.enum(["team", "personal"]),
  highestVersion: z.number().int().positive().optional(),
  at: z.string(),
});
export type SpaceListEntry = z.infer<typeof SpaceListEntrySchema>;

/**
 * The spaces (teams and personal vaults) this account has seen or dropped, encrypted under the
 * account key so the server cannot read or forge it. Entries are merged per id on conflicting writes.
 */
export const SpaceListSchema = z.object({
  version: z.number().int().nonnegative(),
  entries: z.record(z.string(), SpaceListEntrySchema),
});
export type SpaceList = z.infer<typeof SpaceListSchema>;

const spaceListAad = (userId: string) => utf8(`space-list:${userId}`);

export function encryptSpaceList(accountKey: Uint8Array, userId: string, list: SpaceList): Promise<EncString> {
  return encrypt(accountKey, utf8(JSON.stringify(SpaceListSchema.parse(list))), spaceListAad(userId));
}

export async function decryptSpaceList(accountKey: Uint8Array, userId: string, enc: string): Promise<SpaceList> {
  const plaintext = await decrypt(accountKey, enc, spaceListAad(userId));
  let json: unknown;
  try {
    json = JSON.parse(fromUtf8(plaintext));
  } catch {
    throw new DecryptError("invalid space list");
  }
  const parsed = SpaceListSchema.safeParse(json);
  if (!parsed.success) throw new DecryptError("invalid space list");
  return parsed.data;
}

function mergeEntry(a: SpaceListEntry, b: SpaceListEntry): SpaceListEntry {
  const winner = a.at > b.at ? a : b.at > a.at ? b : a.state === "dropped" ? a : b.state === "dropped" ? b : a;
  const highest = Math.max(a.highestVersion ?? 0, b.highestVersion ?? 0);
  const { highestVersion: _drop, ...rest } = winner;
  return highest > 0 ? { ...rest, highestVersion: highest } : rest;
}

/** Per id: the later `at` wins (tie: `dropped`), `highestVersion` is the max of both. */
export function mergeSpaceLists(a: SpaceList, b: SpaceList): SpaceList {
  const entries: Record<string, SpaceListEntry> = { ...a.entries };
  for (const [id, entry] of Object.entries(b.entries)) {
    const mine = entries[id];
    entries[id] = mine ? mergeEntry(mine, entry) : entry;
  }
  return { version: Math.max(a.version, b.version) + 1, entries };
}
