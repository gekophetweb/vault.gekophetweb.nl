import { and, count, desc, eq, inArray, isNotNull, lt, lte, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { folders, items, purgedItems, spaceMoves, teams, users } from "../db/schema.js";
import { nextRevision, type Tx } from "./revision.js";
import type { Space } from "./space.js";

export const TRASH_DAYS = 30;
const DAY_MS = 86_400_000;
/**
 * Moves to teams kept for each account (`space_moves`), and for TRASH_DAYS at most: a device that last synced before the ones
 * that went fetches everything again. They were kept until something was purged, and every delta sync could ask for all of
 * them (security review 2026-12-26, tenth round).
 */
export const MAX_MOVES = 10_000;
/** How long the id of an item that was deleted for good can't be used again: for a device that was off that long. */
export const PURGED_ID_DAYS = 180;
/** The newest of them kept for each space. */
export const MAX_PURGED_IDS = 50_000;

type Owner = { col: "userId" | "teamId"; id: string };
/** Which trashed rows go. */
type Expired = (t: typeof items | typeof folders) => SQL | undefined;

/**
 * Hard-deletes items and folders soft-deleted more than 30 days ago, per space (each user's
 * personal vault and each team). Per space, under the same row lock the write path takes (so a
 * restore can't race the purge, and lock order is the same), it records the highest revision it
 * removed in that space's `purged_revision`; a client synced before that point can no longer learn
 * about the deletion from a delta and must reset. The moves to teams from before then go the same way. Then it
 * drops the `space_moves` rows a delta can no longer ask for (at or below their user's `purged_revision`). Team items that
 * got smaller that long ago no longer keep the room they once took (items.reserved_size). Ids of items deleted for good go after
 * PURGED_ID_DAYS. Returns the number of items and
 * folders removed.
 */
export async function purgeDeleted(db: Db, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - TRASH_DAYS * DAY_MS);
  const expired: Expired = (t) => and(isNotNull(t.deletedAt), lt(t.deletedAt, cutoff));
  const owners = (col: "userId" | "teamId") =>
    db.orm
      .selectDistinct({ id: items[col] })
      .from(items)
      .where(and(isNotNull(items[col]), expired(items)))
      .union(db.orm.selectDistinct({ id: folders[col] }).from(folders).where(and(isNotNull(folders[col]), expired(folders))));
  const spaces: Owner[] = [
    ...(await owners("userId")).flatMap((r) => (r.id ? [{ col: "userId" as const, id: r.id }] : [])),
    ...(await owners("teamId")).flatMap((r) => (r.id ? [{ col: "teamId" as const, id: r.id }] : [])),
  ];
  let total = 0;
  let failed: unknown;
  for (const o of spaces) {
    // One space that can't be purged must not keep every other one's trash around.
    try {
      total += await db.orm.transaction((tx) => purgeSpace(tx, o, expired, now));
    } catch (e) {
      failed ??= e;
    }
  }
  const shrunk = and(isNotNull(items.reservedSize), lt(sql`coalesce(${items.reservedAt}, ${items.contentAt})`, cutoff.toISOString()));
  for (const { id } of await db.orm.selectDistinct({ id: items.teamId }).from(items).where(and(isNotNull(items.teamId), shrunk))) {
    try {
      // Under the team's lock, as every change to its items. No new revision: no app sees this.
      await db.orm.transaction(async (tx) => {
        await tx.select({ id: teams.id }).from(teams).where(eq(teams.id, id!)).for("update");
        // A smaller size it had later takes its place, for as long as that one has left.
        const next = sql`${items.nextSize} is not null and ${items.nextAt} >= ${cutoff.toISOString()}::timestamptz`;
        await tx
          .update(items)
          .set({ reservedSize: sql`case when ${next} then ${items.nextSize} end`, reservedAt: sql`case when ${next} then ${items.nextAt} end`, nextSize: null, nextAt: null })
          .where(and(eq(items.teamId, id!), shrunk));
      });
    } catch (e) {
      failed ??= e;
    }
  }
  const movers = await db.orm.selectDistinct({ id: spaceMoves.userId }).from(spaceMoves).where(lt(spaceMoves.createdAt, cutoff));
  for (const { id } of movers) {
    try {
      await db.orm.transaction((tx) => dropMoves(tx, id, lt(spaceMoves.createdAt, cutoff)));
    } catch (e) {
      failed ??= e;
    }
  }
  // A delta from below purged_revision resets anyway, so these moves can never be asked for again.
  await db.orm
    .delete(spaceMoves)
    .where(sql`${spaceMoves.revision} <= (select ${users.purgedRevision} from ${users} where ${users.id} = ${spaceMoves.userId})`);
  await db.orm.delete(purgedItems).where(lt(purgedItems.purgedAt, new Date(now.getTime() - PURGED_ID_DAYS * DAY_MS)));
  if (failed !== undefined) throw failed;
  return total;
}

/** Drops the moves of `userId` that `which` names; a delta from before one of them is a full sync from now on. */
async function dropMoves(tx: Tx, userId: string, which: SQL): Promise<void> {
  await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update");
  const gone = await tx.delete(spaceMoves).where(and(eq(spaceMoves.userId, userId), which)).returning({ revision: spaceMoves.revision });
  if (gone.length === 0) return;
  const max = gone.reduce((m, r) => Math.max(m, r.revision), 0);
  await tx.update(users).set({ purgedRevision: sql`greatest(${users.purgedRevision}, ${max})` }).where(eq(users.id, userId));
}

/** Keeps the newest MAX_MOVES moves of `userId`. The caller holds the user's row lock. */
export async function trimMoves(tx: Tx, userId: string): Promise<void> {
  const [last] = await tx
    .select({ revision: spaceMoves.revision })
    .from(spaceMoves)
    .where(eq(spaceMoves.userId, userId))
    .orderBy(desc(spaceMoves.revision))
    .offset(MAX_MOVES)
    .limit(1);
  if (last) await dropMoves(tx, userId, lte(spaceMoves.revision, last.revision));
}

/**
 * Hard-deletes a team's whole trash now, whatever its age, and the live rows `also` names; with `revision` only what
 * hasn't changed since. The caller holds the team's row lock.
 */
export function purgeTeamTrash(
  tx: Tx,
  teamId: string,
  now: Date,
  also: { itemIds?: readonly string[] | undefined; folderIds?: readonly string[] | undefined; revision?: number | undefined } = {},
): Promise<number> {
  return purgeSpace(tx, { col: "teamId", id: teamId }, (t) => {
    const named = [...((t === items ? also.itemIds : also.folderIds) ?? [])];
    const going = named.length === 0 ? isNotNull(t.deletedAt) : or(isNotNull(t.deletedAt), inArray(t.id, named));
    return also.revision === undefined ? going : and(going, lte(t.revision, also.revision));
  }, now);
}

/**
 * Hard-deletes the trash of a personal vault now, whatever its age, and the live rows `also` names. The trash counts
 * towards the vault's limits: without this, junk uploaded with a stolen session kept its owner from adding anything for
 * TRASH_DAYS (security review 2026-12-25, seventh round). Every device's next sync is a full one. Returns how many went.
 * With `upTo` (what the device last synced) only rows unchanged since: a stolen session could move live items to the trash
 * just before its owner emptied it, and another device could have repaired a named row (eighth round). `kept`: how many of
 * the rows meant stayed for that.
 */
export async function emptyPersonalTrash(
  tx: Tx,
  userId: string,
  now: Date,
  also: { itemIds: readonly string[]; folderIds: readonly string[] },
  upTo?: number,
): Promise<{ removed: number; kept: number }> {
  const meant = (t: typeof items | typeof folders) => {
    const named = [...(t === items ? also.itemIds : also.folderIds)];
    return (named.length === 0 ? isNotNull(t.deletedAt) : or(isNotNull(t.deletedAt), inArray(t.id, named)))!;
  };
  const removed = await purgeSpace(tx, { col: "userId", id: userId }, (t) => (upTo === undefined ? meant(t) : and(meant(t), lte(t.revision, upTo))!), now);
  let kept = 0;
  if (upTo !== undefined) {
    for (const t of [items, folders]) {
      const [n] = await tx.select({ n: count() }).from(t).where(and(eq(t.userId, userId), meant(t)));
      kept += n?.n ?? 0;
    }
  }
  if (removed === 0) return { removed, kept };
  const revision = await nextRevision(tx, userId);
  if (revision !== null) await tx.update(users).set({ purgedRevision: revision }).where(eq(users.id, userId));
  return { removed, kept };
}

/** Remembers the ids of items that are gone for good, the newest MAX_PURGED_IDS of the space. */
async function rememberPurged(tx: Tx, o: Owner, ids: string[], now: Date): Promise<void> {
  const space = o.col === "userId" ? sql`user_id` : sql`team_id`;
  await tx.execute(sql`
    insert into ${purgedItems} (item_id, ${space}, purged_at)
    select v::uuid, ${o.id}::uuid, ${now.toISOString()}::timestamptz from jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb) as v
    on conflict (${space}, item_id) do update set purged_at = excluded.purged_at`);
  await tx.execute(sql`
    delete from ${purgedItems} where ${space} = ${o.id}::uuid and item_id in (
      select item_id from ${purgedItems} where ${space} = ${o.id}::uuid order by purged_at desc, item_id offset ${MAX_PURGED_IDS})`);
}

/** Whether an item with this id was in the space and is gone for good. */
export async function wasPurged(tx: Tx, space: Space, id: string): Promise<boolean> {
  const own = space.kind === "team" ? eq(purgedItems.teamId, space.teamId) : eq(purgedItems.userId, space.userId);
  return (await tx.select({ id: purgedItems.itemId }).from(purgedItems).where(and(own, eq(purgedItems.itemId, id))).limit(1)).length > 0;
}

async function purgeSpace(tx: Tx, o: Owner, expired: Expired, now: Date): Promise<number> {
  const head = o.col === "userId" ? users : teams;
  await tx.select({ id: head.id }).from(head).where(eq(head.id, o.id)).for("update");
  // Rows that stay never keep pointing at a folder that goes (a foreign key): normally none do.
  const going = tx.select({ id: folders.id }).from(folders).where(and(eq(folders[o.col], o.id), expired(folders)));
  await tx.update(items).set({ folderId: null }).where(and(eq(items[o.col], o.id), inArray(items.folderId, going)));
  await tx.update(folders).set({ parentId: null }).where(and(eq(folders[o.col], o.id), inArray(folders.parentId, going)));
  const goneItems = await tx
    .delete(items)
    .where(and(eq(items[o.col], o.id), expired(items)))
    .returning({ id: items.id, revision: items.revision });
  if (goneItems.length > 0) await rememberPurged(tx, o, goneItems.map((i) => i.id), now);
  const gone = [
    ...goneItems,
    ...(await tx
      .delete(folders)
      .where(and(eq(folders[o.col], o.id), expired(folders)))
      .returning({ revision: folders.revision })),
  ];
  if (gone.length === 0) return 0;
  const max = gone.reduce((m, r) => Math.max(m, r.revision), 0);
  if (o.col === "userId") {
    await tx.update(users).set({ purgedRevision: sql`greatest(${users.purgedRevision}, ${max})` }).where(eq(users.id, o.id));
  } else {
    await tx.update(teams).set({ purgedRevision: sql`greatest(${teams.purgedRevision}, ${max})` }).where(eq(teams.id, o.id));
  }
  return gone.length;
}
