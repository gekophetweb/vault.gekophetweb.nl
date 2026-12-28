import { and, eq, sql } from "drizzle-orm";
import { items } from "../db/schema.js";
import type { Tx } from "./revision.js";

/** What an item stores. octet_length reads the stored size without unpacking the value (the columns are ASCII: characters). */
const storedSize = sql<number>`(octet_length(${items.payloadEnc}) + octet_length(${items.wrappedItemKey}))`;

/**
 * What an item counts for, in the team's limit and in that of the account it is charged to: its size, or the bigger one it
 * had before (items.reserved_size). Junk is short: saved over a good copy it freed the room that copy needs to come back. A
 * member could fill it, or have the item charged to whoever's app puts the copy back (security audit 2026-12-27, twelfth round).
 */
export const countedSize = sql<number>`greatest(${storedSize}, coalesce(${items.reservedSize}, 0))`;

/** items.reserved_size for an item that counted for `counted` and is now `size`. */
export const reserve = (counted: number, size: number): number | null => (counted > size ? counted : null);

/**
 * Frees the room `userId` made for nothing in a team they no longer are in: of items they made big and small again
 * themselves. With that a member could fill a team without it showing, also after they were removed (security audit 2026-12-28,
 * thirteenth round). What they saved over an item someone else made big stays kept.
 */
export async function freeRoomOf(tx: Tx, teamId: string, userId: string): Promise<void> {
  await tx.update(items).set({ reservedSize: null }).where(and(eq(items.teamId, teamId), eq(items.createdBy, userId), eq(items.reservedBy, userId)));
}
