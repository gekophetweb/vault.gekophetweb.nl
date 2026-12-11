import { eq } from "drizzle-orm";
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

/**
 * A signed list sent with a change that keeps the team key (confirm, role change) names the key version it is
 * under: anything but the team's current one answers 409 conflict (a rotation landed since it was built), so a
 * list is never stored under a key version it wasn't made for. Under the team row lock, like `appendRoster`.
 */
export function requireCurrentKey(team: { keyVersion: number }, keyVersion: number): void {
  if (keyVersion !== team.keyVersion) throw stop(409, "conflict", "The team key has changed");
}

/** True when this request must be refused with 426: signing is required, the team has a signed list, the request is unsigned. */
export const needsUpgrade = (required: boolean, team: { rosterSeq: number | null }, rosterSeq: number | undefined): boolean =>
  required && team.rosterSeq !== null && rosterSeq === undefined;

/** Throws the 426 `upgrade_required` answer when `needsUpgrade`. */
export function requireSigned(required: boolean, team: { rosterSeq: number | null }, rosterSeq: number | undefined): void {
  if (needsUpgrade(required, team, rosterSeq)) throw stop(426, "upgrade_required", "This team needs an updated app");
}
