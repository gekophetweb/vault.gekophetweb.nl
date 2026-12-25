import { and, eq, sql } from "drizzle-orm";
import * as S from "@vault/api-client";
import { teams } from "../db/schema.js";
import type { Tx } from "../vault/revision.js";
import { Stop } from "./members.js";
import { teamRotateBodyLimit } from "./rotate.js";

/**
 * A key change is made from the team as it is, and refused when the team changed meanwhile: a member who saved every
 * second could keep any from landing, and so keep people from being removed. An admin whose key change was refused holds
 * the team's writes for a moment (security review 2026-12-25, eighth round).
 */
const HOLD_MS = 30_000;
/** More for a big team, whose key change takes longer to make and send: about a second for each MiB of it. */
const HOLD_MS_PER_MIB = 1000;
/** After a hold ran out everybody else can write for at least this long, whoever asks next. */
const HOLD_GAP_MS = 60_000;

export type Hold = { until: Date } | { retryAfter: number };

/** Holds the team's writes for `userId`, an admin, under the team row lock the caller took. A hold is never made longer. */
export async function holdWrites(tx: Tx, teamId: string, userId: string, now: Date): Promise<Hold> {
  const [t] = await tx.select({ until: teams.writesHeldUntil, by: teams.writesHeldBy }).from(teams).where(eq(teams.id, teamId));
  if (t?.until) {
    if (t.until > now && t.by === userId) return { until: t.until };
    const free = t.until.getTime() + HOLD_GAP_MS - now.getTime();
    if (free > 0) return { retryAfter: Math.ceil(free / 1000) };
  }
  const mib = (await teamRotateBodyLimit(tx, teamId)) / (1024 * 1024);
  const until = new Date(now.getTime() + HOLD_MS + Math.ceil(mib) * HOLD_MS_PER_MIB);
  await tx.update(teams).set({ writesHeldUntil: until, writesHeldBy: userId }).where(eq(teams.id, teamId));
  return { until };
}

/** Seconds until `userId` can change the team again, null when nobody else holds it. Under the team row lock. */
export async function heldFor(tx: Tx, teamId: string, userId: string, now: Date): Promise<number | null> {
  const [t] = await tx.select({ until: teams.writesHeldUntil, by: teams.writesHeldBy }).from(teams).where(eq(teams.id, teamId));
  if (!t?.until || t.by === userId || t.until <= now) return null;
  return Math.ceil((t.until.getTime() - now.getTime()) / 1000);
}

/** `rate_limited`: every app, older ones too, keeps the change it couldn't send for this code and tries again later. */
export const heldAnswer = (retryAfter: number): S.ApiErrorBody & { retryAfter: number } => ({
  code: "rate_limited",
  message: "An admin is changing this team's key. Try again in a moment.",
  retryAfter,
});

/** Stops a change to the team by anyone but the admin who holds it. */
export async function requireNotHeld(tx: Tx, teamId: string, userId: string, now: Date): Promise<void> {
  const wait = await heldFor(tx, teamId, userId, now);
  if (wait !== null) throw new Stop(Response.json(heldAnswer(wait), { status: 429, headers: { "Retry-After": String(wait) } }));
}

/** Ends a hold by `userId`: their key change landed, or they are no longer an admin. */
export async function endHold(tx: Tx, teamId: string, userId: string): Promise<void> {
  await tx.update(teams).set({ writesHeldUntil: sql`null`, writesHeldBy: sql`null` }).where(and(eq(teams.id, teamId), eq(teams.writesHeldBy, userId)));
}
