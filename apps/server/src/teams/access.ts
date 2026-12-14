import { and, eq, isNull, sql } from "drizzle-orm";
import { teamMembers, teams } from "../db/schema.js";
import type { Tx } from "../vault/revision.js";

/** A member with access: confirmed, and not one an admin is removing (`suspended_at`). */
export const activeMember = and(eq(teamMembers.status, "confirmed"), isNull(teamMembers.suspendedAt)) ?? sql`false`;

export type TeamAccess = { role: "admin" | "member"; keyVersion: number };

/**
 * The caller's access to a team: only `confirmed` members of an existing team have any, until an admin
 * starts removing them. Everything else (not a member, accepted but unconfirmed, suspended, no such team) is null, which routes answer 404 so
 * the existence of a team is never revealed.
 */
export async function teamAccess(tx: Tx, userId: string, teamId: string): Promise<TeamAccess | null> {
  const [r] = await tx
    .select({ role: teamMembers.role, keyVersion: teams.keyVersion })
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId), activeMember))
    .limit(1);
  if (!r) return null;
  return { role: r.role === "admin" ? "admin" : "member", keyVersion: r.keyVersion };
}
