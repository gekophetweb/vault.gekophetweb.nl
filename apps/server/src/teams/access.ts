import { and, eq } from "drizzle-orm";
import { teamMembers, teams } from "../db/schema.js";
import type { Tx } from "../vault/revision.js";

export type TeamAccess = { role: "admin" | "member"; keyVersion: number };

/**
 * The caller's access to a team: only `confirmed` members of an existing team have any. Everything
 * else (not a member, accepted but unconfirmed, no such team) is null, which routes answer 404 so
 * the existence of a team is never revealed.
 */
export async function teamAccess(tx: Tx, userId: string, teamId: string): Promise<TeamAccess | null> {
  const [r] = await tx
    .select({ role: teamMembers.role, keyVersion: teams.keyVersion })
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId), eq(teamMembers.status, "confirmed")))
    .limit(1);
  if (!r) return null;
  return { role: r.role === "admin" ? "admin" : "member", keyVersion: r.keyVersion };
}
