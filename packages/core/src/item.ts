import { z } from "zod";
import { decrypt, encrypt, generateKey, unwrapKey, wrapKey, type EncString } from "./crypto/aead.js";
import { DecryptError } from "./crypto/errors.js";
import { UnsupportedPayloadError, VaultError } from "./errors.js";
import { fromUtf8, utf8 } from "./crypto/encoding.js";
import { TotpConfigSchema } from "./totp/schema.js";

export const MAX_PASSWORD_HISTORY = 10;

/**
 * Unknown keys are preserved (passthrough) so a decrypt -> edit -> encrypt round trip
 * by an older client never drops data written by a newer one.
 */
export const ItemPayloadSchema = z
  .object({
    v: z.literal(1).default(1),
    type: z.literal("login").default("login"),
    name: z.string(),
    username: z.string().optional(),
    password: z.string().optional(),
    urls: z
      .array(
        z
          .object({
            url: z.string().min(1),
            match: z.enum(["domain", "host", "exact", "never"]).default("domain"),
          })
          .passthrough(),
      )
      .default([]),
    totp: TotpConfigSchema.optional(),
    notes: z.string().optional(),
    fields: z
      .array(z.object({ name: z.string(), value: z.string(), hidden: z.boolean() }).passthrough())
      .default([]),
    passwordHistory: z
      .array(z.object({ password: z.string(), changedAt: z.string() }).passthrough())
      .default([]),
    favorite: z.boolean().default(false),
    /**
     * Counts the saves of this item, inside the encryption: a sync that gets a copy with a lower count than the one
     * it holds knows the server sent an older copy under a newer revision (the revision isn't encrypted). Missing in
     * items no save has counted yet.
     */
    editSeq: z.number().int().nonnegative().safe().optional(),
  })
  .passthrough();

export type ItemPayload = z.infer<typeof ItemPayloadSchema>;

export function newItemPayload(input: z.input<typeof ItemPayloadSchema>): ItemPayload {
  return ItemPayloadSchema.parse(input);
}

export function parsePayload(payload: ItemPayload): ItemPayload {
  const r = ItemPayloadSchema.safeParse(payload);
  if (!r.success) throw new VaultError("invalid_payload", "Item payload failed validation: " + r.error.message);
  return r.data;
}

/**
 * The save counts (items and folder names) stay below this (eighth review): a count at or above it is no count at
 * all, so a team member who writes a huge one can neither make a copy that always wins nor stop the next save (whose
 * count would no longer be a safe integer). Honest saves never get near it (one per save).
 */
export const MAX_SAVE_COUNT = 2 ** 52;

/** A save count as it counts: undefined when missing or at or above MAX_SAVE_COUNT. */
export const countOf = (n: number | undefined): number | undefined => (n !== undefined && n < MAX_SAVE_COUNT ? n : undefined);

/**
 * Whether count `a` is of a later save than `b`. Counts start again at 1 after the top (nextCount), so the nearest way
 * round decides: 1 comes after MAX_SAVE_COUNT - 1. Compared as plain numbers, a count planted just below the top won
 * from every later save, and honest devices sent the old password back (security review 2026-12-23, third round).
 */
export const laterCount = (a: number, b: number): boolean => {
  const ahead = (a - b + MAX_SAVE_COUNT) % MAX_SAVE_COUNT;
  return ahead > 0 && ahead < MAX_SAVE_COUNT / 2;
};

/** The latest of `counts` (laterCount), leaving out what is no count; undefined when none is. */
export const latestCount = (...counts: (number | undefined)[]): number | undefined =>
  counts.map(countOf).reduce((a, b) => (a === undefined || (b !== undefined && laterCount(b, a)) ? b : a), undefined);

/**
 * The count of the next save after the latest of `counts` (none counted: the first). A save that would reach
 * MAX_SAVE_COUNT (only after a member wrote a count just below it) starts again at 1 (ninth review): capped, every
 * later save would have had the same count, and a server could swap them unnoticed.
 */
export const nextCount = (...counts: (number | undefined)[]): number => {
  const next = (latestCount(...counts) ?? 0) + 1;
  return next < MAX_SAVE_COUNT ? next : 1;
};

/** The save count of the next save built on `prev` (none: the first). */
export const nextEditSeq = (prev: ItemPayload | null): number => nextCount(prev?.editSeq);

/**
 * True when `served` is an older save of the item than `held`: `held` counted, and `served` counted before it or not
 * at all (a copy from before the count is older than any counted save: every app writing now counts).
 */
export const olderSave = (held: ItemPayload, served: ItemPayload): boolean => {
  const h = countOf(held.editSeq);
  const s = countOf(served.editSeq);
  return h !== undefined && (s === undefined || laterCount(h, s));
};

/**
 * True when `served` counts the same as `held` but holds something else: two saves made from the same one, of which a
 * server accepts only the first. An honest one never replaces the first by the second (security review 2026-12-23).
 */
export const forkedSave = (held: ItemPayload, served: ItemPayload): boolean => {
  const h = countOf(held.editSeq);
  return h !== undefined && h === countOf(served.editSeq) && JSON.stringify(held) !== JSON.stringify(served);
};

/** Internal (vector generation only): not exported from index. Changing these locks users out. */
export const itemKeyAad = (itemId: string) => utf8("item-key:" + itemId);
export const itemAad = (itemId: string) => utf8("item:" + itemId);

export interface EncryptedItem {
  wrappedItemKey: EncString;
  payloadEnc: EncString;
}

export async function encryptItem(
  accountKey: Uint8Array,
  itemId: string,
  payload: ItemPayload,
): Promise<EncryptedItem> {
  const itemKey = generateKey();
  const wrappedItemKey = await wrapKey(accountKey, itemKey, itemKeyAad(itemId));
  const payloadEnc = await encrypt(
    itemKey,
    utf8(JSON.stringify(parsePayload(payload))),
    itemAad(itemId),
  );
  return { wrappedItemKey, payloadEnc };
}

export async function reencryptItem(
  accountKey: Uint8Array,
  itemId: string,
  wrappedItemKey: string,
  payload: ItemPayload,
): Promise<EncryptedItem> {
  const itemKey = await unwrapKey(accountKey, wrappedItemKey, itemKeyAad(itemId));
  const payloadEnc = await encrypt(
    itemKey,
    utf8(JSON.stringify(parsePayload(payload))),
    itemAad(itemId),
  );
  return { wrappedItemKey: wrappedItemKey as EncString, payloadEnc };
}

export async function decryptItem(
  accountKey: Uint8Array,
  itemId: string,
  wrappedItemKey: string,
  payloadEnc: string,
): Promise<ItemPayload> {
  const itemKey = await unwrapKey(accountKey, wrappedItemKey, itemKeyAad(itemId));
  const plaintext = await decrypt(itemKey, payloadEnc, itemAad(itemId));
  return decodePayload(plaintext);
}

/** Parses decrypted payload bytes; shared by personal and team items. */
export function decodePayload(plaintext: Uint8Array): ItemPayload {
  let json: unknown;
  try {
    json = JSON.parse(fromUtf8(plaintext));
  } catch {
    throw new DecryptError("invalid payload");
  }
  if (typeof json === "object" && json !== null) {
    const { v, type } = json as { v?: unknown; type?: unknown };
    if (typeof v === "number" && v > 1) throw new UnsupportedPayloadError("item payload version is newer than this client supports");
    if (type !== undefined && type !== "login") throw new UnsupportedPayloadError("unsupported item type");
  }
  const parsed = ItemPayloadSchema.safeParse(json);
  if (!parsed.success) throw new DecryptError("invalid payload");
  return parsed.data;
}

/**
 * Returns `next`, with the previous password pushed onto the history (newest first, max 10)
 * when the password changed. History is always carried over from `prev`.
 */
export function withPasswordChange(prev: ItemPayload, next: ItemPayload, now: Date): ItemPayload {
  const changed = prev.password !== next.password && prev.password !== undefined;
  const passwordHistory = changed
    ? [{ password: prev.password!, changedAt: now.toISOString() }, ...prev.passwordHistory].slice(
        0,
        MAX_PASSWORD_HISTORY,
      )
    : prev.passwordHistory;
  return { ...next, passwordHistory };
}
