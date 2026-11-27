import { ApiError, type TeamDto } from "@vault/api-client";
import {
  VaultError,
  decryptTeamName,
  decryptTeamNotes,
  fromB64url,
  rotateTeam,
  type TeamNotes,
  type TeamRef,
} from "@vault/core";
import type { AccountApi } from "./account.js";
import type { Vault } from "./vault.js";

export type RotateOutcome = "done" | "conflict";

export type RotateInput = {
  api: Pick<AccountApi, "listMembers" | "rotateTeam">;
  userId: string;
  teamId: string;
  vault: Vault;
  /** The team as last seen (its current key version, name and notes). */
  dto: TeamDto;
  /** The team key of `dto.keyVersion`. */
  teamKey: Uint8Array | undefined;
  /** Called with the server's answer and the new key once the rotation is accepted. */
  apply(r: { dto: TeamDto; teamKey: Uint8Array; sealed: string | undefined }): Promise<void>;
};

/**
 * One attempt at re-keying a team (admin):
 * 1. sync the team's vault;
 * 2. fetch the members (admin view): the confirmed ones' public keys, and the pending removals;
 * 3. decrypt every server row of the team, live and trashed (`Vault.serverRows`);
 * 4. merge the pending removals into the notes, each with every live item id;
 * 5. `rotateTeam` (a fresh team key, fresh item keys, everything re-encrypted, sealed to each member);
 * 6. post it, built on the synced revision.
 * "conflict" when the server answers 409 (the team changed since the sync); the new key is wiped.
 * Anything else that goes wrong throws.
 */
export async function rotateOnce(i: RotateInput): Promise<RotateOutcome> {
  const { api, teamId, vault, dto } = i;
  await vault.sync();
  const status = vault.status();
  if (status.consecutiveFailures > 0 && status.lastError) {
    throw new VaultError(status.lastError.code, status.lastError.message);
  }
  const key = i.teamKey;
  if (!key) throw new VaultError("team_key", "The team key is not available");
  const ref: TeamRef = { teamId, keyVersion: dto.keyVersion };

  const members = await api.listMembers(teamId);
  const recipients: { userId: string; publicKey: Uint8Array }[] = [];
  for (const m of members.members) {
    if (m.status !== "confirmed") continue;
    if (!m.userId || !m.publicKey) throw new VaultError("missing_public_key", `No public key for ${m.email}`);
    recipients.push({ userId: m.userId, publicKey: fromB64url(m.publicKey) });
  }

  const rows = await vault.serverRows();
  const name = dto.nameEnc ? await decryptTeamName(key, ref, dto.nameEnc) : "";
  const notes: TeamNotes = dto.notesEnc ? await decryptTeamNotes(key, ref, dto.notesEnc) : { removals: [] };
  const live = rows.items.filter((r) => r.deletedAt === null).map((r) => r.id);
  for (const r of members.pendingRemovals ?? []) {
    if (notes.removals.some((x) => x.email === r.email && x.at === r.at)) continue;
    notes.removals.push({ email: r.email, at: r.at, itemIds: [...live], done: [] });
  }

  const { teamKey, body } = await rotateTeam({
    teamId,
    fromVersion: dto.keyVersion,
    name,
    notes,
    members: recipients,
    items: rows.items.map((r) => ({ id: r.id, payload: r.payload })),
    folders: rows.folders,
  });
  let res: TeamDto;
  try {
    res = await api.rotateTeam(teamId, { ...body, baseRevision: rows.revision });
  } catch (e) {
    teamKey.fill(0);
    if (e instanceof ApiError && e.code === "conflict") return "conflict";
    throw e;
  }
  // The key sealed to us is the one we built, not whatever the server hands back.
  const sealed = body.members.find((m) => m.userId === i.userId)?.wrappedTeamKey;
  await i.apply({ dto: res, teamKey, sealed });
  return "done";
}
