import { createHmac } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { loginAttempts } from "../db/schema.js";

/** Failures before the first lock; the lock then starts at 60 s and doubles up to 1 h. */
export const LOCK_AFTER = 5;
export const BASE_LOCK_S = 60;
export const MAX_LOCK_S = 3600;

/**
 * Failures are tracked per email, not per user, so unknown emails behave exactly like known ones
 * and the lockout never reveals whether an account exists. Only an HMAC of the email is stored.
 */
export const emailHash = (secret: string, normalizedEmail: string): string =>
  createHmac("sha256", secret).update(normalizedEmail).digest("hex");

/** Seconds left on the lock, or null when the email is not locked. */
export async function lockedFor(db: Db, hash: string, now: Date): Promise<number | null> {
  const [row] = await db.orm
    .select({ lockedUntil: loginAttempts.lockedUntil })
    .from(loginAttempts)
    .where(eq(loginAttempts.emailHash, hash))
    .limit(1);
  if (!row?.lockedUntil || row.lockedUntil.getTime() <= now.getTime()) return null;
  return Math.ceil((row.lockedUntil.getTime() - now.getTime()) / 1000);
}

/** Counts one failure atomically; the 5th and every later one (re)sets the lock, doubling each time. */
export async function recordFailure(db: Db, hash: string, now: Date): Promise<void> {
  const nowTs = sql`${now.toISOString()}::timestamptz`;
  const next = sql`${loginAttempts.failed} + 1`;
  await db.orm
    .insert(loginAttempts)
    .values({ emailHash: hash, failed: 1 })
    .onConflictDoUpdate({
      target: loginAttempts.emailHash,
      set: {
        failed: next,
        lockedUntil: sql`case when ${next} >= ${LOCK_AFTER}
          then ${nowTs} + least(${MAX_LOCK_S}, ${BASE_LOCK_S} * power(2, least(${next} - ${LOCK_AFTER}, 10))) * interval '1 second'
          else ${loginAttempts.lockedUntil} end`,
      },
    });
}

export async function clearFailures(db: Db, hash: string): Promise<void> {
  await db.orm.delete(loginAttempts).where(eq(loginAttempts.emailHash, hash));
}
