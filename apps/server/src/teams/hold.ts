import { and, desc, eq, gt, ne, sql } from "drizzle-orm";
import * as S from "@vault/api-client";
import { teams } from "../db/schema.js";
import type { Tx } from "../vault/revision.js";
import { Stop } from "./members.js";
import { teamRotateBodyLimit } from "./rotate.js";

/**
 * A key change is made from the team as it is, and refused when the team changed meanwhile: a member who saved every
 * second could keep any from landing, and so keep people from being removed. An admin whose key change was refused holds
 * the team's writes for a moment (security review 2026-12-25, eighth round). It is the session that holds them, not the
 * account: a stolen session of that same admin went on writing (security review 2026-12-26, tenth round).
 */
const HOLD_MS = 30_000;
/** More for a big team, whose key change takes longer to make and send: about a second for each MiB of it. */
const HOLD_MS_PER_MIB = 1000;
/**
 * After a hold everybody else can write for at least this long, whoever asks next, also after one that ended early: by
 * ending each hold themselves, admins could keep a member from leaving (security review 2026-12-26, eleventh round).
 */
const HOLD_GAP_MS = 60_000;

export type Hold = { until: Date } | { retryAfter: number };

/** Who asks: an account, and its session. */
export type Holder = { userId: string; sessionId: string };

const holdOf = async (tx: Tx, teamId: string) =>
  (await tx.select({ until: teams.writesHeldUntil, by: teams.writesHeldBy, session: teams.writesHeldSession }).from(teams).where(eq(teams.id, teamId)))[0];

/**
 * Holds the team's writes for `who`, an admin, under the team row lock the caller took. A hold is never made longer. One
 * account doesn't hold another team either until the free time after its last hold: a member who re-encrypts their vault
 * needs all their teams free at once, and by taking turns there would always be one held.
 */
export async function holdWrites(tx: Tx, teamId: string, who: Holder, now: Date): Promise<Hold> {
  const t = await holdOf(tx, teamId);
  if (t?.until) {
    if (t.until > now && t.by === who.userId && t.session === who.sessionId) return { until: t.until };
    const free = t.until.getTime() + HOLD_GAP_MS - now.getTime();
    if (free > 0) return { retryAfter: Math.ceil(free / 1000) };
  }
  const [last] = await tx
    .select({ until: teams.writesHeldUntil })
    .from(teams)
    .where(and(eq(teams.writesHeldBy, who.userId), ne(teams.id, teamId), gt(teams.writesHeldUntil, new Date(now.getTime() - HOLD_GAP_MS))))
    .orderBy(desc(teams.writesHeldUntil))
    .limit(1);
  if (last?.until) return { retryAfter: Math.ceil((last.until.getTime() + HOLD_GAP_MS - now.getTime()) / 1000) };
  const mib = (await teamRotateBodyLimit(tx, teamId)) / (1024 * 1024);
  const until = new Date(now.getTime() + HOLD_MS + Math.ceil(mib) * HOLD_MS_PER_MIB);
  await tx.update(teams).set({ writesHeldUntil: until, writesHeldBy: who.userId, writesHeldSession: who.sessionId }).where(eq(teams.id, teamId));
  return { until };
}

/** Seconds until `who` can change the team again, null when no other session holds it. Under the team row lock. */
export async function heldFor(tx: Tx, teamId: string, who: Holder, now: Date): Promise<number | null> {
  const t = await holdOf(tx, teamId);
  if (!t?.until || t.until <= now || (t.by === who.userId && t.session === who.sessionId)) return null;
  return Math.ceil((t.until.getTime() - now.getTime()) / 1000);
}

/** `rate_limited`: every app, older ones too, keeps the change it couldn't send for this code and tries again later. */
export const heldAnswer = (retryAfter: number): S.ApiErrorBody & { retryAfter: number } => ({
  code: "rate_limited",
  message: "An admin is changing this team's key. Try again in a moment.",
  retryAfter,
});

/** Stops a change to the team by anyone but the session that holds it. */
export async function requireNotHeld(tx: Tx, teamId: string, who: Holder, now: Date): Promise<void> {
  const wait = await heldFor(tx, teamId, who, now);
  if (wait !== null) throw new Stop(Response.json(heldAnswer(wait), { status: 429, headers: { "Retry-After": String(wait) } }));
}

/**
 * Ends a hold by `userId` now, whichever session has it: their key change landed, or they are no longer an admin. When it
 * ended stays known, for the free time after it.
 */
export async function endHold(tx: Tx, teamId: string, userId: string, now: Date): Promise<void> {
  await tx.update(teams).set({ writesHeldUntil: sql`least(${teams.writesHeldUntil}, ${now.toISOString()}::timestamptz)` }).where(and(eq(teams.id, teamId), eq(teams.writesHeldBy, userId)));
}
