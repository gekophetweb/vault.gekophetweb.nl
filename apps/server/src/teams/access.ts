import { and, eq, isNull, sql } from "drizzle-orm";
import { teamMembers, teams } from "../db/schema.js";
import type { Tx } from "../vault/revision.js";
import { NeedsLookup, ipCheck, isSettled } from "./ip-allowlist.js";

/** A member with access: confirmed, and not one an admin is removing (`suspended_at`). */
export const activeMember = and(eq(teamMembers.status, "confirmed"), isNull(teamMembers.suspendedAt)) ?? sql`false`;

export type TeamAccess = { role: "admin" | "member"; keyVersion: number };

/**
 * A rate limiter's `refund`: a request turned away by the IP allowlist isn't counted, so a member who tried from
 * outside it still has their budget once back on an allowed network.
 */
export const blockedByIp = (c: { error?: unknown }): boolean => c.error instanceof IpRestricted;

/**
 * Thrown by `teamAccess` for a member with access whose request comes from outside the team's IP allowlist. Route
 * error handlers answer it with `ipRestrictedResponse` (403). Only members learn of it: anyone else still gets 404.
 */
export class IpRestricted extends Error {
  constructor() {
    super("ip_restricted");
    this.name = "IpRestricted";
  }
}

/**
 * The caller's access to a team: only `confirmed` members of an existing team have any, until an admin
 * starts removing them. Everything else (not a member, accepted but unconfirmed, suspended, no such team) is null, which routes answer 404 so
 * the existence of a team is never revealed. A member calling from `ip` outside the team's allowlist, admins
 * included, makes it throw IpRestricted; a host name in it that DNS has to be asked for first, NeedsLookup, which the
 * transaction answers by asking and starting again (db/transactions.ts).
 */
export async function teamAccess(tx: Tx, userId: string, teamId: string, ip: string | undefined): Promise<TeamAccess | null> {
  const [r] = await tx
    .select({ role: teamMembers.role, keyVersion: teams.keyVersion, ipAllowlist: teams.ipAllowlist })
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId), activeMember))
    .limit(1);
  if (!r) return null;
  const check = ipCheck(r.ipAllowlist, ip);
  if (check.due && !isSettled(tx)) throw new NeedsLookup(check.due);
  if (!check.allowed) throw new IpRestricted();
  return { role: r.role === "admin" ? "admin" : "member", keyVersion: r.keyVersion };
}
