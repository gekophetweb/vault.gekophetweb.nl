import { createHmac } from "node:crypto";
import { and, eq, inArray, lt, lte, ne, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import type { Tx } from "../vault/revision.js";
import { loginAttempts, loginEmailShares, loginKnownNetworks } from "../db/schema.js";
import { ipBucket, ipNetwork } from "./rate-limit.js";

/**
 * Attempts for one email from one network (IPv4 address or IPv6 /64) before the first lock; the
 * lock then starts at 60 s and doubles up to 1 h.
 */
export const LOCK_AFTER = 5;
/**
 * Attempts for one email from one IPv6 site (/48) before that site is locked for it. A site holds up to 65 536 /64s,
 * each with its own LOCK_AFTER: without this, one of them alone would reach LOCK_AFTER_EMAIL.
 */
export const LOCK_AFTER_SITE = 15;
/**
 * Attempts for one email from all networks together before that email is locked everywhere. Much
 * higher than LOCK_AFTER and LOCK_AFTER_SITE, so someone who only knows the address can't keep the owner locked out
 * from one network: only its attempts up to its own lock count here (see reserveAttempts), however long it goes on.
 */
export const LOCK_AFTER_EMAIL = 50;
export const BASE_LOCK_S = 60;
export const MAX_LOCK_S = 3600;
/**
 * The email-wide counter runs per week (of the clock, the same for everyone), and in one week a network adds at most
 * LOCK_AFTER to it, an IPv6 site LOCK_AFTER_SITE. Without that week, a few networks taking turns would each start over
 * after DECAY_HOURS while the email-wide counter never did, and six addresses could keep an owner locked out of every new
 * network (security review 2026-12-23). Now reaching the lock takes ten addresses (four sites), and holding it dozens.
 *
 * The owner's sign-in starts that counter over, so an outsider can't hold the lock against an owner who signs in now and
 * then. The week's total (`LockKeys.total`) isn't started over: from LOCK_AFTER_EMAIL on, a network that used up its own
 * part of it gets one more try after each DECAY_HOURS of rest, no longer one an hour. Without that, nine more addresses
 * could join after every sign-in, and every week, and all of them went on guessing (security review 2026-12-25, eighth
 * round). Networks that didn't use up their part, such as a new one of the owner's, are never refused by the total.
 */
export const EMAIL_WEEK_MS = 7 * 86_400_000;
/** The counter restarts when the last counted attempt is older than this. */
export const DECAY_HOURS = 24;
/**
 * A network where the email signed in stays exempt from the email-wide lock this long after the last sign-in. Well over
 * a session's 30 days (SESSION_TTL_MS), which start at the same moment: with as many days for both, the exemption is
 * always gone when the owner has to sign in again, and someone who knows the address could keep them locked out.
 */
export const KNOWN_NETWORK_DAYS = 90;

/**
 * Failures are tracked per email, not per user, so unknown emails are counted exactly like known ones. Only an HMAC of the
 * email is stored. *Accepted limit:* the email-wide lock can still tell who has an account. A sign-in starts that count over,
 * and never waits for it on a network the owner uses, which only happens where there is an account. Seeing that takes
 * enough wrong tries to lock the address (security review 2026-12-25, ninth round, finding 5).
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

/** `at`: when it was counted; `before`: when the one before it was. */
export type Reservation = { failed: number; tookLock: boolean; at: Date; before: string | null };

/**
 * Atomically checks the lock and counts one attempt, in a single statement before any password
 * work. Returns null when the email is locked (nothing is counted). Otherwise the attempt is
 * counted as a failure up front; the 5th and every later one sets the lock (60 s, doubling, max
 * 1 h) at once, so of many concurrent attempts at most one gets through. An attempt that is not a failure is given back
 * with `releaseAttempt`; a success does that too, or deletes the row (`clearFailures`, see `clearAttempts`).
 */
export async function reserveAttempt(db: Db, hash: string, now: Date, lockAfter = LOCK_AFTER): Promise<Reservation | null> {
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
        lockedUntil: sql`case when ${next} >= ${lockAfter}
          then ${nowTs} + least(${MAX_LOCK_S}, ${BASE_LOCK_S} * power(2, least(${next} - ${lockAfter}, 10))) * interval '1 second'
          else ${loginAttempts.lockedUntil} end`,
      },
      setWhere: sql`${loginAttempts.lockedUntil} is null or ${loginAttempts.lockedUntil} <= ${nowTs}`,
    })
    .returning({
      failed: loginAttempts.failed,
      lockedUntil: loginAttempts.lockedUntil,
      // A subquery here still sees the row as it was before this statement.
      before: sql<string | null>`(select was.last_failed_at::text from login_attempts was where was.email_hash = ${hash})`,
    });
  const row = rows[0];
  if (!row) return null;
  return { failed: row.failed, tookLock: row.lockedUntil !== null && row.lockedUntil.getTime() > now.getTime(), at: now, before: row.before };
}

/**
 * Gives back a reserved attempt that turned out not to be a failure (and the lock it set, if any). Also its time: the count
 * would otherwise start over later than without it, which someone on the same network could see (security audit 2026-12-29,
 * fifteenth round).
 */
export async function releaseAttempt(db: Db, hash: string, r: Reservation): Promise<void> {
  await db.orm
    .update(loginAttempts)
    .set({
      failed: sql`greatest(${loginAttempts.failed} - 1, 0)`,
      ...(r.tookLock ? { lockedUntil: null } : {}),
      lastFailedAt: sql`case when ${loginAttempts.lastFailedAt} = ${r.at.toISOString()}::timestamptz then coalesce(${r.before}::timestamptz, ${loginAttempts.lastFailedAt}) else ${loginAttempts.lastFailedAt} end`,
    })
    .where(eq(loginAttempts.emailHash, hash));
  await db.orm.delete(loginAttempts).where(and(eq(loginAttempts.emailHash, hash), lte(loginAttempts.failed, 0)));
}

/** One another counter refused: given back, but not its time. Who goes on trying didn't rest for DECAY_HOURS. */
const refusedToo = (r: Reservation): Reservation => ({ ...r, before: null });

export async function clearFailures(db: Db, hash: string): Promise<void> {
  await db.orm.delete(loginAttempts).where(eq(loginAttempts.emailHash, hash));
}

/** Deletes rows with no active lock whose last counted attempt is over 24 h old. Returns the count. */
export async function purgeLoginAttempts(db: Db, now: Date): Promise<number> {
  const nowTs = sql`${now.toISOString()}::timestamptz`;
  await db.orm.delete(loginEmailShares).where(lt(loginEmailShares.expiresAt, now));
  await db.orm
    .delete(loginKnownNetworks)
    .where(sql`${loginKnownNetworks.lastOkAt} < ${nowTs} - interval '${sql.raw(String(KNOWN_NETWORK_DAYS))} days'`);
  const rows = await db.orm
    .delete(loginAttempts)
    .where(
      sql`(${loginAttempts.lockedUntil} is null or ${loginAttempts.lockedUntil} <= ${nowTs})
        and coalesce(${loginAttempts.lastFailedAt}, '-infinity'::timestamptz) < ${nowTs} - interval '${sql.raw(String(DECAY_HOURS))} hours'`,
    )
    .returning({ h: loginAttempts.emailHash });
  return rows.length;
}

/**
 * The counters one attempt goes against: this email from this network, from this IPv6 site (null for IPv4 and for an
 * unknown address, where it would be the network again), and from anywhere this week. `share`: what this network (or
 * site) added to the last one this week; `total`: what all of them did, which a sign-in doesn't start over.
 */
export type LockKeys = { pair: string; site: string | null; email: string; share: string; total: string; weekEnds: Date };

export function lockKeys(secret: string, normalizedEmail: string, ip: string | undefined, now: Date): LockKeys {
  const site = ip ? ipNetwork(ip) : "";
  const week = Math.floor(now.getTime() / EMAIL_WEEK_MS);
  return {
    email: emailHash(secret, `${normalizedEmail}\nweek ${week}`),
    share: emailHash(secret, `${normalizedEmail}\nweek ${week}\n${site || "unknown"}`),
    total: emailHash(secret, `${normalizedEmail}\nweek ${week}\ntotal`),
    weekEnds: new Date((week + 1) * EMAIL_WEEK_MS),
    site: site.endsWith("::/48") ? emailHash(secret, `${normalizedEmail}\n${site}`) : null,
    // A newline can't be part of an email address, so no email/network pair collides with another.
    pair: emailHash(secret, `${normalizedEmail}\n${ip ? ipBucket(ip) : "unknown"}`),
  };
}

/** `nothing`: what countNothing counted, to be given back just like the rest. */
export type HeldAttempt = { keys: LockKeys; pair: Reservation; site: Reservation | null; email: Reservation | null; nothing?: Pick<HeldAttempt, "keys" | "site" | "email"> };

const isRecent = (lastOkAt: Date, now: Date): boolean => lastOkAt.getTime() > now.getTime() - KNOWN_NETWORK_DAYS * 86_400_000;

/** True when this email signed in from this network (`pair`) within KNOWN_NETWORK_DAYS. */
export async function isKnownNetwork(db: Db, pair: string, now: Date): Promise<boolean> {
  const [row] = await db.orm
    .select({ lastOkAt: loginKnownNetworks.lastOkAt })
    .from(loginKnownNetworks)
    .where(eq(loginKnownNetworks.pairHash, pair))
    .limit(1);
  return !!row && isRecent(row.lastOkAt, now);
}

/** What the owner should hear about this network: nothing, that it is new, or that devices there were signed out since (`mailAgainFor`). */
export type NetworkNews = "new" | "again" | null;

/**
 * A sign-in from this network, in the transaction that stores its session: exempt from the email-wide lock for the next
 * KNOWN_NETWORK_DAYS. Tells what it was until now.
 */
export async function rememberNetwork(tx: Tx, userId: string, pair: string, now: Date): Promise<NetworkNews> {
  // Locked, so a device signed out at the same time still counts for the next sign-in.
  const [was] = await tx.select().from(loginKnownNetworks).where(eq(loginKnownNetworks.pairHash, pair)).for("update");
  await tx
    .insert(loginKnownNetworks)
    .values({ pairHash: pair, userId, lastOkAt: now })
    .onConflictDoUpdate({ target: loginKnownNetworks.pairHash, set: { userId, lastOkAt: now, mailAgain: false } });
  if (!was || !isRecent(was.lastOkAt, now)) return "new";
  return was.mailAgain ? "again" : null;
}

/**
 * The owner signed devices out that had signed in from these networks (null: from before that was kept): the next
 * sign-in from one is mailed again. A thief's network stayed a known one, so once the owner had acted on the first mail
 * they never heard of it again (security review 2026-12-25, eighth round). Not `own`, the network of the session that
 * did it. Only the mail: the network stays exempt from the email-wide lock, or this could lock the owner out.
 */
export async function mailAgainFor(tx: Tx | Db["orm"], networks: (string | null)[], own: string | null): Promise<void> {
  const hashes = [...new Set(networks)].filter((n): n is string => n !== null && n !== own);
  if (hashes.length > 0) await tx.update(loginKnownNetworks).set({ mailAgain: true }).where(inArray(loginKnownNetworks.pairHash, hashes));
}

/**
 * The same for every network of the account but `own`, when its password, 2FA or key changed. Not by the sessions: those
 * are gone within a day of signing out, long before a network is no longer a known one, so a thief who had signed out by
 * themself was never mailed about again (security review 2026-12-25, ninth round).
 */
export async function mailAgainForAll(tx: Tx, userId: string, own: string | null): Promise<void> {
  await tx
    .update(loginKnownNetworks)
    .set({ mailAgain: true })
    .where(and(eq(loginKnownNetworks.userId, userId), own === null ? undefined : ne(loginKnownNetworks.pairHash, own)));
}

/** Counts one attempt towards what this network may add to the email-wide counter this week; false when that is used up. */
async function takeShare(db: Db, keys: LockKeys): Promise<boolean> {
  const rows = await db.orm
    .insert(loginEmailShares)
    .values({ shareHash: keys.share, counted: 1, expiresAt: keys.weekEnds })
    .onConflictDoUpdate({
      target: loginEmailShares.shareHash,
      set: { counted: sql`${loginEmailShares.counted} + 1` },
      setWhere: lt(loginEmailShares.counted, keys.site ? LOCK_AFTER_SITE : LOCK_AFTER),
    })
    .returning({ counted: loginEmailShares.counted });
  if (rows.length === 0) return false;
  await db.orm
    .insert(loginEmailShares)
    .values({ shareHash: keys.total, counted: 1, expiresAt: keys.weekEnds })
    .onConflictDoUpdate({ target: loginEmailShares.shareHash, set: { counted: sql`${loginEmailShares.counted} + 1` } });
  return true;
}

/** More tries than one count ever holds: a counter that never locks. */
const NEVER = 1_000_000_000;

/**
 * The work of the shared counters for a network where they don't count (isKnownNetwork), on counters of its own that nothing
 * reads. Skipped, a wrong try there was answered a quarter sooner than one for any other address: four of them told that
 * someone signed in with it on that network (security audit 2026-12-31, sixteenth round).
 */
async function countNothing(db: Db, keys: LockKeys, pair: Reservation, now: Date): Promise<HeldAttempt["nothing"]> {
  const of = (what: string) => createHmac("sha256", keys.pair).update(`${what}\n${keys.total}`).digest("hex");
  const own: LockKeys = { ...keys, site: keys.site && of("site"), email: of("email"), share: of("share"), total: of("total") };
  const site = own.site ? await reserveAttempt(db, own.site, now, NEVER) : null;
  if (await takeShare(db, own)) {
    return { keys: own, site, email: await reserveAttempt(db, own.email, now, NEVER) };
  }
  await lockedFor(db, own.email, now);
  if ((site ?? pair).failed > 1) await weekUsedUp(db, own);
  return { keys: own, site, email: null };
}

/** True once all networks together counted LOCK_AFTER_EMAIL tries this week, however often the owner signed in since. */
async function weekUsedUp(db: Db, keys: LockKeys): Promise<boolean> {
  const [row] = await db.orm.select({ counted: loginEmailShares.counted }).from(loginEmailShares).where(eq(loginEmailShares.shareHash, keys.total));
  return (row?.counted ?? 0) >= LOCK_AFTER_EMAIL;
}

async function returnShare(db: Db, keys: LockKeys): Promise<void> {
  await db.orm
    .update(loginEmailShares)
    .set({ counted: sql`greatest(${loginEmailShares.counted} - 1, 0)` })
    .where(inArray(loginEmailShares.shareHash, [keys.share, keys.total]));
}

/**
 * Counts one attempt against every counter, before any password work. `locked` (seconds) when
 * one refuses; then nothing stays counted.
 *
 * Email-wide, a network counts only up to its own lock (LOCK_AFTER, LOCK_AFTER_SITE for an IPv6 site), and no more than
 * that in a week (EMAIL_WEEK_MS). Its later tries are still refused while the email is locked but add nothing: else one
 * patient network, or a few taking turns, would reach that lock in a day or two, and could then hold it. Once the week's
 * total is used up they are refused as well, but for one a day (see EMAIL_WEEK_MS).
 *
 * The site and email-wide counters are skipped for a network where the email signed in lately (`isKnownNetwork`), and with
 * `emailWide: false` (recovery: a 256-bit secret nobody guesses): spread over many networks, someone who only knows
 * the address could otherwise keep its owner locked out everywhere. The per-network counter always applies. On a known
 * network the same work is done for nothing (countNothing). *Accepted limit:* that it isn't held by the lock of its IPv6 site
 * still shows there, to who locked that site first.
 */
export async function reserveAttempts(
  db: Db,
  keys: LockKeys,
  now: Date,
  opts: { emailWide?: boolean } = {},
): Promise<{ held: HeldAttempt } | { locked: number }> {
  const pair = await reserveAttempt(db, keys.pair, now, LOCK_AFTER);
  if (!pair) return { locked: (await lockedFor(db, keys.pair, now)) ?? 1 };
  if (opts.emailWide === false) return { held: { keys, pair, site: null, email: null } };
  if (await isKnownNetwork(db, keys.pair, now)) {
    return { held: { keys, pair, site: null, email: null, nothing: await countNothing(db, keys, pair, now) } };
  }
  const site = keys.site ? await reserveAttempt(db, keys.site, now, LOCK_AFTER_SITE) : null;
  if (keys.site && !site) {
    await releaseAttempt(db, keys.pair, refusedToo(pair));
    return { locked: (await lockedFor(db, keys.site, now)) ?? 1 };
  }
  const refused = async (locked: number) => {
    await releaseAttempt(db, keys.pair, refusedToo(pair));
    if (keys.site && site) await releaseAttempt(db, keys.site, refusedToo(site));
    return { locked };
  };
  // Also one that is over its own lock: it counts again in every new week, or it would go on unseen in all of them.
  if (!(await takeShare(db, keys))) {
    const locked = await lockedFor(db, keys.email, now);
    if (locked !== null) return refused(locked);
    // The first of a count: it rested for DECAY_HOURS. For an IPv6 site its own count tells, as it has many /64s.
    if ((site ?? pair).failed > 1 && (await weekUsedUp(db, keys))) return refused(DECAY_HOURS * 3600);
    return { held: { keys, pair, site, email: null } };
  }
  const email = await reserveAttempt(db, keys.email, now, LOCK_AFTER_EMAIL);
  if (!email) {
    await returnShare(db, keys);
    return refused((await lockedFor(db, keys.email, now)) ?? 1);
  }
  return { held: { keys, pair, site, email } };
}

/** The counters the owner shares with everyone behind the same address, or in the same IPv6 site. */
async function releaseShared(db: Db, h: HeldAttempt): Promise<void> {
  await releaseAttempt(db, h.keys.pair, h.pair);
  for (const c of [h, h.nothing]) if (c?.keys.site && c.site) await releaseAttempt(db, c.keys.site, c.site);
}

/** Gives back an attempt that was not a failure, on every counter it was counted on. */
export async function releaseAttempts(db: Db, h: HeldAttempt): Promise<void> {
  await releaseShared(db, h);
  for (const c of [h, h.nothing]) {
    if (!c?.email) continue;
    await releaseAttempt(db, c.keys.email, c.email);
    await returnShare(db, c.keys);
  }
}

/**
 * A success: the email-wide counter starts over, but not the week's total (see EMAIL_WEEK_MS). The counters shared with others
 * on this network don't either: with four wrong tries before a sign-in and two after it, one of them saw that the address has
 * an account and that its owner just signed in (security audit 2026-12-29, fifteenth round). So the owner's own mistakes count
 * until DECAY_HOURS after the last.
 */
export async function clearAttempts(db: Db, h: HeldAttempt): Promise<void> {
  await releaseShared(db, h);
  await clearFailures(db, h.keys.email);
  if (h.nothing) await clearFailures(db, h.nothing.keys.email);
}
