import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { teamRosters, teams } from "../db/schema.js";
import type { Tx } from "../vault/revision.js";
import { Stop } from "./members.js";

const stop = (status: 409 | 426, code: string, message: string): Stop =>
  new Stop(Response.json({ code, message }, { status }));

/**
 * Appends one signed member list to the team's chain. Runs in the caller's transaction after the
 * team row lock is held. The server never judges the content (it is ciphertext, signed by a
 * client); it only keeps `seq` gapless: anything but the next number answers 409 conflict and
 * rolls the caller's whole change back.
 */
export async function appendRoster(tx: Tx, teamId: string, seq: number, keyVersion: number, rosterEnc: string): Promise<void> {
  const [t] = await tx.select({ seq: teams.rosterSeq }).from(teams).where(eq(teams.id, teamId));
  if (!t || seq !== (t.seq ?? 0) + 1) throw stop(409, "conflict", "The team's member list changed");
  await tx.insert(teamRosters).values({ teamId, seq, keyVersion, rosterEnc });
  await tx.update(teams).set({ rosterEnc, rosterSeq: seq }).where(eq(teams.id, teamId));
}

/** True when this request must be refused with 426: signing is required, the team has a signed list, the request is unsigned. */
export const needsUpgrade = (required: boolean, team: { rosterSeq: number | null }, rosterSeq: number | undefined): boolean =>
  required && team.rosterSeq !== null && rosterSeq === undefined;

/** Throws the 426 `upgrade_required` answer when `needsUpgrade`. */
export function requireSigned(_c: Context, required: boolean, team: { rosterSeq: number | null }, rosterSeq: number | undefined): void {
  if (needsUpgrade(required, team, rosterSeq)) throw stop(426, "upgrade_required", "This team needs an updated app");
}
