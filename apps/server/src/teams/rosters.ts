import { and, eq, gte } from "drizzle-orm";
import { teamMembers, teamRosters, teams } from "../db/schema.js";
import type { Tx } from "../vault/revision.js";
import { Stop } from "./members.js";

const stop = (status: 409 | 426, code: string, message: string): Stop =>
  new Stop(Response.json({ code, message }, { status }));

/**
 * Appends one signed member list to the team's chain. Runs in the caller's transaction after the
 * team row lock is held. The server never judges the content (it is ciphertext, signed by a
 * client); it only keeps `seq` gapless: anything but the next number answers 409 conflict and
 * rolls the caller's whole change back.
 *
 * `replacing` (rotations only): the members a rotation removes. Lists they appended themselves may be replaced by
 * this one: an admin can store a list nobody can open (the server can't tell), and the chain would be stuck behind it
 * for good, its removal included. So may lists by someone who is no longer a member at all (who left, or deleted
 * their account, after appending one): nobody can remove them any more. A list by a current member who stays is
 * never replaced, so this can't drop another admin's change. The caller's own go only when their app asks for it in a
 * signed request (`replaceOwnRosters`): added with a stolen session, nobody can open them, and an admin can't remove
 * themselves (security review 2026-12-25, eighth round). Without `replacing` (confirm, role change, create)
 * nothing is replaced.
 */
export async function appendRoster(
  tx: Tx,
  teamId: string,
  seq: number,
  keyVersion: number,
  rosterEnc: string,
  appendedBy: string,
  replacing?: ReadonlySet<string>,
): Promise<void> {
  const [t] = await tx.select({ seq: teams.rosterSeq }).from(teams).where(eq(teams.id, teamId));
  const head = t?.seq ?? 0;
  if (!t || seq < 1 || seq > head + 1) throw stop(409, "conflict", "The team's member list changed");
  if (seq <= head) {
    if (!replacing) throw stop(409, "conflict", "The team's member list changed");
    const tail = await tx
      .select({ by: teamRosters.appendedBy })
      .from(teamRosters)
      .where(and(eq(teamRosters.teamId, teamId), gte(teamRosters.seq, seq)));
    const members = new Set(
      (await tx.select({ id: teamMembers.userId }).from(teamMembers).where(eq(teamMembers.teamId, teamId))).map((m) => m.id.toLowerCase()),
    );
    const replaceable = (by: string | null) => by !== null && (replacing.has(by.toLowerCase()) || !members.has(by.toLowerCase()));
    if (tail.length === 0 || !tail.every((r) => replaceable(r.by))) {
      throw stop(409, "conflict", "The team's member list changed");
    }
    await tx.delete(teamRosters).where(and(eq(teamRosters.teamId, teamId), gte(teamRosters.seq, seq)));
  }
  await tx.insert(teamRosters).values({ teamId, seq, keyVersion, rosterEnc, appendedBy });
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
