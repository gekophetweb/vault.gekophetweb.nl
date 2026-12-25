import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { sessions } from "../db/schema.js";
import { mailAgainFor } from "../security/lockout.js";
import type { Tx } from "../vault/revision.js";

/**
 * After a change of the account's credentials (password, 2FA, account key): signs out every other session, and ends
 * the access tokens of the one making the change (`keep`). Someone who copied that device's tokens held a working
 * session until now (security review 2026-12-23): their access token stops at once, and the device, which has to
 * refresh right away, makes a copied refresh token the replaced one (refused, and taken as theft after the grace).
 * A recovery has no session to keep (null). The next sign-in from the networks of the others is mailed again.
 */
export async function endOtherAccess(tx: Tx, userId: string, keep: string | null, now: Date): Promise<void> {
  await tx
    .update(sessions)
    .set({ revokedAt: now })
    .where(and(eq(sessions.userId, userId), keep === null ? undefined : ne(sessions.id, keep), isNull(sessions.revokedAt)));
  // Every session still kept, also one that had signed out by itself: a thief who does that before the owner changes the
  // password would otherwise not be mailed about.
  const all = await tx.select({ id: sessions.id, network: sessions.networkHash }).from(sessions).where(eq(sessions.userId, userId));
  await mailAgainFor(tx, all.map((s) => s.network), all.find((s) => s.id === keep)?.network ?? null);
  if (keep === null) return;
  await tx
    .update(sessions)
    .set({ tokenGen: sql`${sessions.tokenGen} + 1` })
    .where(eq(sessions.id, keep));
}
