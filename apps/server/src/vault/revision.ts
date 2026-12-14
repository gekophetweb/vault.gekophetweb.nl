import { eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { teams, users } from "../db/schema.js";

export type Tx = Parameters<Parameters<Db["orm"]["transaction"]>[0]>[0];

/**
 * Bumps and returns the user's revision counter. Every write for a user starts with this inside
 * its transaction: the row lock it takes serializes that user's writes, so two concurrent writes
 * can never both pass a baseRevision check. Returns null when the user no longer exists.
 */
export async function nextRevision(tx: Tx, userId: string): Promise<number | null> {
  const rows = await tx
    .update(users)
    .set({ revision: sql`${users.revision} + 1` })
    .where(eq(users.id, userId))
    .returning({ revision: users.revision });
  return rows[0]?.revision ?? null;
}

/** nextRevision, with the version of the account key personal rows are under (read under the same lock). */
export async function nextPersonal(tx: Tx, userId: string): Promise<{ revision: number; accountKeyVersion: number } | null> {
  const [row] = await tx
    .update(users)
    .set({ revision: sql`${users.revision} + 1` })
    .where(eq(users.id, userId))
    .returning({ revision: users.revision, accountKeyVersion: users.accountKeyVersion });
  return row ?? null;
}

/** Same as nextRevision for a team: bumps its counter, serializing writes to that team. Null when the team is gone. */
export async function nextTeamRevision(tx: Tx, teamId: string): Promise<number | null> {
  const rows = await tx
    .update(teams)
    .set({ revision: sql`${teams.revision} + 1` })
    .where(eq(teams.id, teamId))
    .returning({ revision: teams.revision });
  return rows[0]?.revision ?? null;
}
