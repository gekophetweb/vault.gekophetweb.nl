import { and, eq, isNotNull, sql } from "drizzle-orm";
import { items, teamMembers } from "../db/schema.js";
import { TRASH_DAYS } from "./purge.js";
import type { Tx } from "./revision.js";

/** What an item stores. octet_length reads the stored size without unpacking the value (the columns are ASCII: characters). */
export const storedSize = sql<number>`(octet_length(${items.payloadEnc}) + octet_length(${items.wrappedItemKey}))`;

/**
 * What an item counts for, in the team's limit and in that of the account it is charged to: its size, or the bigger one it
 * had before (items.reserved_size). Junk is short: saved over a good copy it freed the room that copy needs to come back. A
 * member could fill it, or have the item charged to whoever's app puts the copy back (security audit 2026-12-27, twelfth round).
 */
export const countedSize = sql<number>`greatest(${storedSize}, coalesce(${items.reservedSize}, 0))`;

/** What a team item keeps besides its content: see the columns of the same names. Beside `contentAt`, which each save sets. */
export type Room = Pick<typeof items.$inferSelect, "reservedSize" | "reservedAt" | "nextSize" | "nextAt" | "othersSize" | "createdBy">;

/**
 * The Room of an item that had `cur` and `stored` bytes, once `by` saved `size` bytes over it: by a save or in a key change.
 *
 * - What it held keeps its room for TRASH_DAYS from now when it was bigger: someone's app may put it back. A bigger one from
 *   before keeps its own date, and what is replaced now comes after it (`nextSize`): with one date for both, a member who
 *   prepared an item a month before could free the room a day after the junk (security audit 2026-12-28, fourteenth round).
 * - Bigger than it counted for: it is charged to `by` from now on (`createdBy`), and `othersSize` is what it was before. That
 *   much stays when `by` leaves the team (`freeRoomOf`). By any number of characters: a few for nothing at every key change
 *   made items bigger without end, at the cost of someone who may have left (security audit 2026-12-29, fifteenth round).
 * - `othersSize` also grows to what somebody else saves, the first time to all it counted for by then, and to what stood for
 *   TRASH_DAYS: nobody took that for junk, so whoever made it, it is the team's (fifteenth round).
 * - `madeByGone`: the one it is charged to left the team. What they made of it less than TRASH_DAYS ago keeps no more room
 *   than `othersSize`: that is what would be left had it been replaced before they went.
 */
export function roomAfter(cur: Room & { contentAt: Date }, stored: number, size: number, by: string, now: Date, madeByGone: boolean): Room {
  const stood = !recent(cur.contentAt, now);
  let first = cur.reservedSize !== null ? { size: cur.reservedSize, at: cur.reservedAt } : null;
  let next = cur.nextSize !== null ? { size: cur.nextSize, at: cur.nextAt } : null;
  if (size < stored) {
    const held = { size: madeByGone && !stood && cur.othersSize !== null ? Math.min(stored, cur.othersSize) : stored, at: now };
    if (!first || held.size >= first.size) [first, next] = [held, null];
    else next = { size: Math.max(held.size, next?.size ?? 0), at: now };
  }
  if (first && first.size <= size) first = null;
  if (!first || (next && next.size <= size)) next = null;
  const counted = Math.max(stored, cur.reservedSize ?? 0);
  const mine = cur.createdBy === by;
  const takes = size > counted && !mine;
  const noted = cur.othersSize === null ? (mine ? null : Math.max(counted, size)) : Math.max(cur.othersSize, mine ? 0 : size, stood ? stored : 0);
  return {
    reservedSize: first?.size ?? null,
    reservedAt: first?.at ?? null,
    nextSize: next?.size ?? null,
    nextAt: next?.at ?? null,
    othersSize: takes ? counted : noted,
    createdBy: takes ? by : cur.createdBy,
  };
}

/** True when `userId` is in the team, whatever their status; null: their account was deleted. */
export async function inTeam(tx: Tx, teamId: string, userId: string | null): Promise<boolean> {
  if (userId === null) return false;
  const [m] = await tx.select({ id: teamMembers.userId }).from(teamMembers).where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)));
  return m !== undefined;
}

/** True when `at` is so short ago that what was there then may still be put back. */
export const recent = (at: Date, now: Date): boolean => now.getTime() - at.getTime() < TRASH_DAYS * 86_400_000;

/**
 * Frees the room `userId` made for nothing in a team they are no longer in: of the items they made big, all above what someone
 * else had in them (items.others_size). With that a member could fill a team without it showing, also after they were removed
 * (security audit 2026-12-28, thirteenth round), whoever's app made the items small again (fourteenth round). An item only they
 * ever saved keeps its room, as does what they had made of it before anyone else saved it: what was good in it is in the others'
 * apps, and who doesn't want it can delete it.
 */
export async function freeRoomOf(tx: Tx, teamId: string, userId: string): Promise<void> {
  const { reservedSize: first, reservedAt, nextSize: next, nextAt, othersSize: others } = items;
  // The later of the two when both are cut to the same size.
  const same = sql`coalesce(${next} >= ${others}, false)`;
  await tx
    .update(items)
    .set({
      reservedSize: sql`case when least(${first}, ${others}) > ${storedSize} then least(${first}, ${others}) end`,
      reservedAt: sql`case when least(${first}, ${others}) > ${storedSize} then case when ${same} then ${nextAt} else ${reservedAt} end end`,
      nextSize: sql`case when not ${same} then ${next} end`,
      nextAt: sql`case when not ${same} then ${nextAt} end`,
    })
    .where(and(eq(items.teamId, teamId), eq(items.createdBy, userId), isNotNull(first), isNotNull(others)));
}
