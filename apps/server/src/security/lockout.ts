import { createHmac } from "node:crypto";
import { and, eq, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { loginAttempts } from "../db/schema.js";

/** Attempts before the first lock; the lock then starts at 60 s and doubles up to 1 h. */
export const LOCK_AFTER = 5;
export const BASE_LOCK_S = 60;
export const MAX_LOCK_S = 3600;
/** The counter restarts when the last counted attempt is older than this. */
export const DECAY_HOURS = 24;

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

export type Reservation = { failed: number; tookLock: boolean };

/**
 * Atomically checks the lock and counts one attempt, in a single statement before any password
 * work. Returns null when the email is locked (nothing is counted). Otherwise the attempt is
 * counted as a failure up front; the 5th and every later one sets the lock (60 s, doubling, max
 * 1 h) at once, so of many concurrent attempts at most one gets through. A success deletes the row
 * (`clearFailures`); an attempt that is not a failure is given back with `releaseAttempt`.
 */
export async function reserveAttempt(db: Db, hash: string, now: Date): Promise<Reservation | null> {
  const nowTs = sql`${now.toISOString()}::timestamptz`;
  const next = sql`(case when ${loginAttempts.lastFailedAt} < ${nowTs} - interval '${sql.raw(String(DECAY_HOURS))} hours' then 1 else ${loginAttempts.failed} + 1 end)`;
  const rows = await db.orm
    .insert(loginAttempts)
    .values({ emailHash: hash, failed: 1, lastFailedAt: now })
    .onConflictDoUpdate({
      target: loginAttempts.emailHash,
      set: {
        failed: next,
        lastFailedAt: nowTs,
        lockedUntil: sql`case when ${next} >= ${LOCK_AFTER}
          then ${nowTs} + least(${MAX_LOCK_S}, ${BASE_LOCK_S} * power(2, least(${next} - ${LOCK_AFTER}, 10))) * interval '1 second'
          else ${loginAttempts.lockedUntil} end`,
      },
      setWhere: sql`${loginAttempts.lockedUntil} is null or ${loginAttempts.lockedUntil} <= ${nowTs}`,
    })
    .returning({ failed: loginAttempts.failed, lockedUntil: loginAttempts.lockedUntil });
  const row = rows[0];
  if (!row) return null;
  return { failed: row.failed, tookLock: row.lockedUntil !== null && row.lockedUntil.getTime() > now.getTime() };
}

/** Gives back a reserved attempt that turned out not to be a failure (and the lock it set, if any). */
export async function releaseAttempt(db: Db, hash: string, tookLock: boolean): Promise<void> {
  await db.orm
    .update(loginAttempts)
    .set({
      failed: sql`greatest(${loginAttempts.failed} - 1, 0)`,
      ...(tookLock ? { lockedUntil: null } : {}),
    })
    .where(eq(loginAttempts.emailHash, hash));
  await db.orm.delete(loginAttempts).where(and(eq(loginAttempts.emailHash, hash), lte(loginAttempts.failed, 0)));
}

export async function clearFailures(db: Db, hash: string): Promise<void> {
  await db.orm.delete(loginAttempts).where(eq(loginAttempts.emailHash, hash));
}

/** Deletes rows with no active lock whose last counted attempt is over 24 h old. Returns the count. */
export async function purgeLoginAttempts(db: Db, now: Date): Promise<number> {
  const nowTs = sql`${now.toISOString()}::timestamptz`;
  const rows = await db.orm
    .delete(loginAttempts)
    .where(
      sql`(${loginAttempts.lockedUntil} is null or ${loginAttempts.lockedUntil} <= ${nowTs})
        and coalesce(${loginAttempts.lastFailedAt}, '-infinity'::timestamptz) < ${nowTs} - interval '${sql.raw(String(DECAY_HOURS))} hours'`,
    )
    .returning({ h: loginAttempts.emailHash });
  return rows.length;
}
