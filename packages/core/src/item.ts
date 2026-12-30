import { z } from "zod";
import { decrypt, encrypt, generateKey, unwrapKey, wrapKey, type EncString } from "./crypto/aead.js";
import { DecryptError } from "./crypto/errors.js";
import { UnsupportedPayloadError, VaultError } from "./errors.js";
import { fromUtf8, utf8 } from "./crypto/encoding.js";
import { wrongInList } from "./first-wrong.js";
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

/** Bytes of JSON all keys together may take that this app doesn't know (dropLargeUnknown). */
export const MAX_UNKNOWN_BYTES = 8_192;

const KNOWN = {
  item: new Set(Object.keys(ItemPayloadSchema.shape)),
  url: new Set(Object.keys(ItemPayloadSchema.shape.urls.unwrap().element.shape)),
  totp: new Set(Object.keys(TotpConfigSchema.shape)),
  field: new Set(Object.keys(ItemPayloadSchema.shape.fields.unwrap().element.shape)),
  old: new Set(Object.keys(ItemPayloadSchema.shape.passwordHistory.unwrap().element.shape)),
};

/**
 * Takes the unknown keys out of `payload` (freshly parsed, so this app's own copy) that are over MAX_UNKNOWN_BYTES
 * together. No screen shows them, so a team member could fill an item with one up to the server's size limit, and
 * nobody else could save it any more, not even with a new password after removing that member (security review
 * 2026-12-25, eighth round). They count at the size they are written at: "1e20" is written as 21 digits. The smallest
 * stay, so one large key doesn't cost what a newer app keeps here. The same on reading and writing, and depending on
 * nothing but the payload: every device reads the same, and what a save wrote reads back equal (forkedSave).
 */
function dropLargeUnknown(payload: ItemPayload): ItemPayload {
  const found: { at: Record<string, unknown>; key: string; size: number }[] = [];
  const look = (at: Record<string, unknown>, known: ReadonlySet<string>) => {
    for (const key of Object.keys(at)) {
      if (!known.has(key)) found.push({ at, key, size: utf8(`${JSON.stringify(key)}:${JSON.stringify(at[key])},`).length });
    }
  };
  look(payload, KNOWN.item);
  for (const u of payload.urls) look(u, KNOWN.url);
  if (payload.totp) look(payload.totp, KNOWN.totp);
  for (const f of payload.fields) look(f, KNOWN.field);
  for (const h of payload.passwordHistory) look(h, KNOWN.old);
  let total = 0;
  for (const { at, key, size } of found.sort((a, b) => a.size - b.size)) {
    total += size;
    if (total > MAX_UNKNOWN_BYTES) delete at[key];
  }
  return payload;
}

export function newItemPayload(input: z.input<typeof ItemPayloadSchema>): ItemPayload {
  const payload = ItemPayloadSchema.parse(input);
  // One nested too deep can't be measured; encrypting it is refused (parsePayload).
  return nestedTooDeep(payload) ? payload : dropLargeUnknown(payload);
}

/** Objects and lists inside each other in a payload; apps use 3, so this leaves room for what a newer one adds. */
export const MAX_PAYLOAD_DEPTH = 32;

/**
 * Whether a payload is nested deeper than MAX_PAYLOAD_DEPTH. Unknown keys are kept as they are, so a team member could
 * send one nested thousands of levels: parsing it works, but comparing, copying or exporting it runs out of stack, which
 * stopped the whole team's sync and the key change that would remove them (security review 2026-12-25, seventh round).
 * Level by level, not recursive: the check itself must not run out of stack.
 */
export function nestedTooDeep(payload: unknown): boolean {
  let level = [payload];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > MAX_PAYLOAD_DEPTH) return true;
    level = level.flatMap((v) => (typeof v === "object" && v !== null ? Object.values(v) : [])).filter((v) => typeof v === "object" && v !== null);
  }
  return false;
}

export function parsePayload(payload: ItemPayload): ItemPayload {
  if (nestedTooDeep(payload)) throw new VaultError("invalid_payload", "Item payload is nested too deeply");
  const r = ItemPayloadSchema.safeParse(payload);
  if (!r.success) throw new VaultError("invalid_payload", "Item payload failed validation: " + r.error.message);
  return dropLargeUnknown(r.data);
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
 * More saves than one row ever gets: a count from here on was set by hand (or follows from one that was), and so was a
 * larger step at once. Such counts are always later than ordinary ones, and start again here after the top (nextCount).
 */
const ORDINARY_COUNTS = 2 ** 20;

/** Whether count `a` is above `b`. For which of two saves is the older one, see `countOrder`. */
export const laterCount = (a: number, b: number): boolean => a > b;

/**
 * What a served count says next to the held one. Counts go up by one, so a lower one is an older save; but any member
 * can set a count, up to the top, after which there is no higher one. Wherever counts then start again, somebody can
 * plant one right before it, so that a device takes the newest save for an older one and sends its own back over it
 * (security review 2026-12-23, fourth round). So where either can be the later save, it is "unclear", and
 * both must be kept: among counts no app reaches by itself, and next to one near the top (older apps start again at 1).
 */
export const countOrder = (held: number | undefined, served: number | undefined): "older" | "unclear" | "same" | "later" => {
  const h = countOf(held);
  const s = countOf(served);
  if (h === undefined) return "later";
  if (s === undefined) return "older";
  if (s === h) return "same";
  const nearTop = MAX_SAVE_COUNT - ORDINARY_COUNTS;
  // The other way round: a copy planted before the counts started again, served once more.
  if (s > h) return s - h > ORDINARY_COUNTS && (h >= ORDINARY_COUNTS || s >= nearTop) ? "unclear" : "later";
  return s >= ORDINARY_COUNTS || h >= nearTop ? "unclear" : "older";
};

/**
 * Whether count `to`, in place of `from` (undefined: no count), is a step no app makes: a save adds one. Somebody set
 * it by hand, and everything saved before it counts as older from then on.
 */
export const jumpedCount = (from: number | undefined, to: number | undefined): boolean => {
  const f = countOf(from) ?? 0;
  const t = countOf(to);
  return t !== undefined && laterCount(t, f) && t - f > ORDINARY_COUNTS;
};

/** The latest of `counts` (laterCount), leaving out what is no count; undefined when none is. */
export const latestCount = (...counts: (number | undefined)[]): number | undefined =>
  counts.map(countOf).reduce((a, b) => (a === undefined || (b !== undefined && laterCount(b, a)) ? b : a), undefined);

/**
 * The count of the next save after the latest of `counts` (none counted: the first). A save that would reach
 * MAX_SAVE_COUNT (only after a member wrote a count just below it) starts again (ninth review): capped, every later
 * save would have had the same count, and a server could swap them unnoticed. It starts at ORDINARY_COUNTS, or above
 * those of `counts` that already did, so no device takes it for older than an ordinary save it holds.
 */
export const nextCount = (...counts: (number | undefined)[]): number => {
  const next = (latestCount(...counts) ?? 0) + 1;
  if (next < MAX_SAVE_COUNT) return next;
  const again = counts.map(countOf).filter((n) => n !== undefined && n < MAX_SAVE_COUNT - ORDINARY_COUNTS);
  return Math.max(ORDINARY_COUNTS, (latestCount(...again) ?? 0) + 1);
};

/** The save count of the next save built on `prev` (none: the first). */
export const nextEditSeq = (prev: ItemPayload | null): number => nextCount(prev?.editSeq);

/**
 * True when `served` is an older save of the item than `held`: `held` counted, and `served` counted before it or not
 * at all (a copy from before the count is older than any counted save: every app writing now counts).
 */
export const olderSave = (held: ItemPayload, served: ItemPayload): boolean => countOrder(held.editSeq, served.editSeq) === "older";

/**
 * True when the counts don't say which of two saves is the later one: they are the same (both made from the same save,
 * of which a server accepts only the first, so an honest one never replaces the first by the second; security review
 * 2026-12-23), or their order is unclear (countOrder). Two that hold the same are no fork.
 */
export const forkedSave = (held: ItemPayload, served: ItemPayload): boolean =>
  ["same", "unclear"].includes(countOrder(held.editSeq, served.editSeq)) &&
  JSON.stringify({ ...held, editSeq: 0 }) !== JSON.stringify({ ...served, editSeq: 0 });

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
  if (nestedTooDeep(json) || wrongInList(ItemPayloadSchema, json)) throw new DecryptError("invalid payload");
  const parsed = ItemPayloadSchema.safeParse(json);
  if (!parsed.success) throw new DecryptError("invalid payload");
  return dropLargeUnknown(parsed.data);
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
