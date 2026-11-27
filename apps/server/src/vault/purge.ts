import { and, eq, isNotNull, lt, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { folders, items, users } from "../db/schema.js";

export const TRASH_DAYS = 30;
const DAY_MS = 86_400_000;

/**
 * Hard-deletes items and folders soft-deleted more than 30 days ago and returns how many went.
 * Per user, under the same user-row lock the write path takes (so a restore can't race the
 * purge, and lock order is the same), it records the highest revision it removed in
 * `users.purged_revision`; a client synced before that point can no longer learn about the
 * deletion from a delta and must reset. Returns the number of rows removed.
 */
export async function purgeDeleted(db: Db, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - TRASH_DAYS * DAY_MS);
  const expired = (t: typeof items | typeof folders) => and(isNotNull(t.deletedAt), lt(t.deletedAt, cutoff));
  const owners = await db.orm
    .selectDistinct({ userId: items.userId })
    .from(items)
    .where(and(isNotNull(items.userId), expired(items)))
    .union(db.orm.selectDistinct({ userId: folders.userId }).from(folders).where(and(isNotNull(folders.userId), expired(folders))));
  let total = 0;
  for (const { userId } of owners) {
    // Personal rows only (the filters above); team trash is purged by the team purge.
    if (userId === null) continue;
    total += await db.orm.transaction(async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update");
      const gone = [
        ...(await tx
          .delete(items)
          .where(and(eq(items.userId, userId), expired(items)))
          .returning({ revision: items.revision })),
        ...(await tx
          .delete(folders)
          .where(and(eq(folders.userId, userId), expired(folders)))
          .returning({ revision: folders.revision })),
      ];
      if (gone.length === 0) return 0;
      const max = gone.reduce((m, r) => Math.max(m, r.revision), 0);
      await tx
        .update(users)
        .set({ purgedRevision: sql`greatest(${users.purgedRevision}, ${max})` })
        .where(eq(users.id, userId));
      return gone.length;
    });
  }
  return total;
}
