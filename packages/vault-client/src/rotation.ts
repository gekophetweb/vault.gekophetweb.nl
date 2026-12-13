import { ApiError, type TeamDto } from "@vault/api-client";
import {
  DecryptError,
  VaultError,
  decryptTeamName,
  decryptTeamNotes,
  decryptTeamRoster,
  encryptSignedRoster,
  fromB64url,
  rekeyTeamFolderName,
  rekeyTeamItem,
  rotateTeam,
  type EncString,
  type RosterMember,
  type SignKeys,
  type SignedRoster,
  type TeamNotes,
  type TeamRef,
} from "@vault/core";
import type { AccountApi } from "./account.js";
import { nextRoster } from "./roster-trust.js";
import type { Vault } from "./vault.js";

export type RotateOutcome = "done" | "conflict";

/** VaultError code: a confirmed member's key is not the one an admin confirmed (or not confirmed at all). */
export const MEMBER_KEY_MISMATCH = "member_key_mismatch";
/** VaultError code: the rotating admin is not a confirmed member in the roster with their own key. */
export const SELF_NOT_IN_ROTATION = "self_not_in_rotation";
/** VaultError code: the server still lists as confirmed a member this device removed. */
export const REMOVED_MEMBER_LISTED = "removed_member_listed";
/**
 * VaultError code (signed lists on): members of the trusted list are missing from the server's members view, more
 * than the departures it recorded (`pendingRemovals`). Signing on would drop them from the team without anyone
 * removing them.
 */
export const TRUSTED_MEMBER_MISSING = "trusted_member_missing";
/** VaultError code: the team has no roster (made before rosters existed), so nobody's key is verified. */
export const ROSTER_MISSING = "roster_missing";

const sameKey = (a: string, b: string): boolean => {
  try {
    const x = fromB64url(a);
    const y = fromB64url(b);
    return x.length === y.length && x.every((v, i) => v === y[i]);
  } catch {
    return false;
  }
};

export type RotateInput = {
  api: Pick<AccountApi, "listMembers" | "rotateTeam">;
  userId: string;
  /** This user's own public key (b64url), as held on this device. */
  selfPublicKey: string;
  teamId: string;
  vault: Vault;
  /** The team as last seen (its current key version, name and notes). */
  dto: TeamDto;
  /** The team key of `dto.keyVersion`. */
  teamKey: Uint8Array | undefined;
  /**
   * Members this device removed (user ids): never sealed to. A server that still lists one as
   * confirmed stops the rotation (REMOVED_MEMBER_LISTED) instead of getting them the new key.
   */
  removed?: ReadonlySet<string>;
  /**
   * Signed member lists (design §5.3): the members come from `roster`, the list this device trusts, never
   * from the server's view; the request carries the next list (`seq + 1`, the new key version), signed by
   * `signer`, and removes `removeUserIds` in the same request (they are left out of it, and the "passwords to
   * change" list gets them at once).
   */
  signed?: { roster: SignedRoster; signer: { userId: string; keys: SignKeys }; removeUserIds: readonly string[]; now: () => Date };
  /** Called with the server's answer and the new key once the rotation is accepted. */
  apply(r: { dto: TeamDto; teamKey: Uint8Array; sealed: string }): Promise<void>;
};

/**
 * One attempt at re-keying a team (admin):
 * 1. sync the team's vault;
 * 2. fetch the members (admin view): the confirmed ones' public keys, and the pending removals;
 * 3. check them against the team's roster (the keys admins confirmed, encrypted under the team key,
 *    so the server can't forge it): every member the server lists as confirmed must be in it with
 *    exactly that key, else nothing is sent (MEMBER_KEY_MISMATCH; a team without a roster is
 *    ROSTER_MISSING). The new key is sealed to the roster's keys only; a roster member the server no
 *    longer lists as confirmed is left out (removed). With `signed`, the roster is the signed list this
 *    device trusts (never the server's view), the members it removes in this request are left out, and
 *    the next signed list goes with the request;
 * 4. take every server row of the team, live and trashed (`Vault.serverRows`). Only the current key may open one. A
 *    row it doesn't open (a copy from before an earlier rotation that the server put back, or one a member wrote to
 *    nobody's key) goes along as it is: it stays unreadable, is never re-encrypted as if it were genuine, and can't
 *    stop the rotation;
 * 5. merge the pending removals into the notes, each with every live item id;
 * 6. `rotateTeam` (a fresh team key, fresh item keys, everything re-encrypted, sealed to each member,
 *    the new roster and the key chain link);
 * 7. post it, built on the synced revision.
 * "conflict" when the server answers 409 (the team changed since the sync); the new key is wiped.
 * Anything else that goes wrong throws.
 */
export async function rotateOnce(i: RotateInput): Promise<RotateOutcome> {
  // A copy: a lock wipes the caller's key, and under a wiped key every row would look like one nobody opens.
  const teamKey = i.teamKey && new Uint8Array(i.teamKey);
  try {
    return await rotateWith({ ...i, teamKey });
  } finally {
    teamKey?.fill(0);
  }
}

async function rotateWith(i: RotateInput): Promise<RotateOutcome> {
  const { api, teamId, vault, dto } = i;
  await vault.sync();
  const status = vault.status();
  if (status.consecutiveFailures > 0 && status.lastError) {
    throw new VaultError(status.lastError.code, status.lastError.message);
  }
  const key = i.teamKey;
  if (!key) throw new VaultError("team_key", "The team key is not available");
  const fromVersion = dto.keyVersion ?? 0;
  const ref: TeamRef = { teamId, keyVersion: fromVersion };
  let verified: Map<string, string>;
  if (i.signed) {
    verified = new Map(i.signed.roster.body.members.map((m) => [m.userId.toLowerCase(), m.publicKey]));
  } else {
    if (!dto.rosterEnc) {
      throw new VaultError(
        ROSTER_MISSING,
        "This team has no list of confirmed member keys yet, so its key can't be rotated safely. Re-confirm its members.",
      );
    }
    const roster = await decryptTeamRoster(key, ref, dto.rosterEnc);
    verified = new Map(roster.members.map((m) => [m.userId.toLowerCase(), m.publicKey]));
  }

  const members = await api.listMembers(teamId);
  const recipients: { userId: string; publicKey: Uint8Array }[] = [];
  const removed = new Set([...(i.removed ?? [])].map((u) => u.toLowerCase()));
  const removing = new Set((i.signed?.removeUserIds ?? []).map((u) => u.toLowerCase()));
  const removingEmails: string[] = [];
  for (const m of members.members) {
    if (m.status !== "confirmed") continue;
    if (m.userId && removing.has(m.userId.toLowerCase())) {
      // Removed by this very request: left out, and listed for the passwords to change.
      removingEmails.push(m.email);
      continue;
    }
    if (m.userId && removed.has(m.userId.toLowerCase())) {
      throw new VaultError(REMOVED_MEMBER_LISTED, "Someone you removed is still listed as a member of this team — key rotation stopped");
    }
    const confirmedKey = m.userId ? verified.get(m.userId.toLowerCase()) : undefined;
    if (!m.userId || !m.publicKey || confirmedKey === undefined || !sameKey(confirmedKey, m.publicKey)) {
      throw new VaultError(MEMBER_KEY_MISMATCH, "A member's key doesn't match the one confirmed — rotation stopped");
    }
    recipients.push({ userId: m.userId, publicKey: fromB64url(confirmedKey) });
  }
  // The admin must be in their own rotation, with their own key: a server that leaves them out (of
  // the members view or the roster) would otherwise get them to hand the team to the others only.
  const mine = verified.get(i.userId.toLowerCase());
  const listed = recipients.some((r) => r.userId.toLowerCase() === i.userId.toLowerCase());
  if (!listed || mine === undefined || !sameKey(mine, i.selfPublicKey)) {
    throw new VaultError(SELF_NOT_IN_ROTATION, "You are not listed as a confirmed member with your own key — rotation stopped");
  }
  if (i.signed) {
    // Members of the trusted list the server no longer lists as confirmed leave the next list. That is right for
    // someone who left or deleted their account (each recorded as a pending removal), never for someone the server
    // just hides: more missing than recorded departures stops the rotation.
    const listedNow = new Set(recipients.map((r) => r.userId.toLowerCase()));
    const missing = i.signed.roster.body.members.filter((m) => !listedNow.has(m.userId.toLowerCase()) && !removing.has(m.userId.toLowerCase()));
    if (missing.length > (members.pendingRemovals ?? []).length) {
      throw new VaultError(
        TRUSTED_MEMBER_MISSING,
        "A member in the team's signed list is missing from the server's member list without having left — rotation stopped",
      );
    }
  }

  const rows = vault.serverRows();
  const name = dto.nameEnc ? await decryptTeamName(key, ref, dto.nameEnc) : "";
  const notes: TeamNotes = dto.notesEnc ? await decryptTeamNotes(key, ref, dto.notesEnc) : { removals: [] };
  // Deliberately over-reports: every live item, not just those the removed person opened (which
  // can't be known), so nothing they could have seen is missed.
  const live = rows.items.filter((r) => r.deletedAt === null).map((r) => r.id);
  for (const r of members.pendingRemovals ?? []) {
    if (notes.removals.some((x) => x.email === r.email && x.at === r.at)) continue;
    notes.removals.push({ email: r.email, at: r.at, itemIds: [...live], done: [] });
  }
  if (i.signed) {
    const at = i.signed.now().toISOString();
    for (const email of removingEmails) notes.removals.push({ email, at, itemIds: [...live], done: [] });
  }

  const { teamKey, body } = await rotateTeam({
    teamId,
    fromVersion,
    fromKey: key,
    name,
    notes,
    members: recipients,
    items: [],
    folders: [],
  });
  try {
    const next: TeamRef = { teamId, keyVersion: body.keyVersion };
    const asIs = (e: unknown) => {
      if (e instanceof DecryptError) return null;
      throw e;
    };
    for (const r of rows.items) {
      const { id, wrappedItemKey, payloadEnc } = r;
      const enc = await rekeyTeamItem(key, ref, teamKey, next, id, wrappedItemKey, payloadEnc).catch(asIs);
      body.items.push({ id, ...(enc ?? { wrappedItemKey: wrappedItemKey as EncString, payloadEnc: payloadEnc as EncString }) });
    }
    for (const f of rows.folders) {
      const nameEnc = await rekeyTeamFolderName(key, ref, teamKey, next, f.id, f.nameEnc).catch(asIs);
      body.folders.push({ id: f.id, nameEnc: nameEnc ?? (f.nameEnc as EncString) });
    }
  } catch (e) {
    teamKey.fill(0);
    throw e;
  }
  let signedFields: { rosterSeq?: number; removeUserIds?: string[] } = {};
  if (i.signed) {
    const next = new Set(recipients.map((r) => r.userId.toLowerCase()));
    const entries: RosterMember[] = i.signed.roster.body.members.filter((m) => next.has(m.userId.toLowerCase()));
    const newRef: TeamRef = { teamId, keyVersion: body.keyVersion };
    try {
      const list = await nextRoster(i.signed.roster, entries, i.signed.signer, teamKey, newRef);
      body.rosterEnc = await encryptSignedRoster(teamKey, newRef, list);
      signedFields = { rosterSeq: list.body.seq, ...(removing.size > 0 ? { removeUserIds: [...i.signed.removeUserIds] } : {}) };
    } catch (e) {
      teamKey.fill(0);
      throw e;
    }
  }
  // The key sealed to us is the one we build here, never whatever the server hands back.
  const sealed = body.members.find((m) => m.userId.toLowerCase() === i.userId.toLowerCase())?.wrappedTeamKey;
  if (!sealed) {
    teamKey.fill(0);
    throw new VaultError(SELF_NOT_IN_ROTATION, "The rotation has no key for you — rotation stopped");
  }
  let res: TeamDto;
  try {
    // Locked meanwhile (throws): the signing keys are wiped, and there is nothing to apply the new key to.
    vault.serverRows();
    res = await api.rotateTeam(teamId, { ...body, ...signedFields, baseRevision: rows.revision });
  } catch (e) {
    teamKey.fill(0);
    if (e instanceof ApiError && e.code === "conflict") return "conflict";
    throw e;
  }
  // Its version and roster are the ones we built, too.
  await i.apply({ dto: { ...res, keyVersion: body.keyVersion, rosterEnc: body.rosterEnc }, teamKey, sealed });
  return "done";
}
