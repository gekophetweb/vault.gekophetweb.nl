import type { TeamMemberDto } from "@vault/api-client";
import { VaultError, decryptAnyRoster, fromB64url, verifyEncryptionKey, type RosterMember, type TeamRef } from "@vault/core";
import { ROSTER_INVALID } from "./roster-trust.js";

/** A confirmed member who can't go into a team's first signed list yet (design §5.6.2). */
export type BlockedMember = {
  userId: string;
  email: string;
  /**
   * "no_sign_key": the server has no signing key (or no `keySig`) for them: they haven't updated and unlocked
   * yet. "key_unsigned": their `keySig` doesn't vouch for the key in the team's old member list (or the old list
   * doesn't hold them): the key may have been swapped under the old optional check.
   */
  reason: "no_sign_key" | "key_unsigned";
};

/** What an admin signs as an existing team's `seq 1` (`members`), and who stops it (`blocked`). */
export type FirstListDraft = { members: RosterMember[]; blocked: BlockedMember[] };

/** `VaultError` code: `signFirstList` while a member is blocked (see `FirstListDraft.blocked`). */
export const FIRST_LIST_BLOCKED = "first_list_blocked";

/**
 * The first signed list of an existing team (design §5.6.2), as this admin would sign it: every member the
 * server lists as confirmed, with the role the server gives them (the admin vouches for those by signing), the
 * encryption key from the team's **old member list** (opened with the team key, so the server can't choose
 * it) and the signing key and `keySig` from the server's members view. The `keySig` must vouch for that old
 * key (`verifyEncryptionKey`), else the member is blocked: a key the server swapped in earlier has none. This
 * admin goes in with their own keys, as known on this device. A member of the old list the server no longer
 * lists as confirmed is left out.
 */
export async function draftFirstList(i: {
  teamKey: Uint8Array;
  ref: TeamRef;
  /** The team's current (old, unsigned) member list; null for a team made before member lists existed. */
  rosterEnc: string | null;
  /** The server's members view, as an admin gets it. */
  view: readonly TeamMemberDto[];
  self: Omit<RosterMember, "role">;
}): Promise<FirstListDraft> {
  const old = i.rosterEnc ? await decryptAnyRoster(i.teamKey, i.ref, i.rosterEnc) : { members: [] };
  if ("body" in old) throw new VaultError(ROSTER_INVALID, "This team's member list is already signed");
  const oldKeys = new Map(old.members.map((m) => [m.userId.toLowerCase(), m.publicKey]));
  const me = i.self.userId.toLowerCase();
  const members: RosterMember[] = [];
  const blocked: BlockedMember[] = [];
  for (const m of i.view) {
    if (m.status !== "confirmed") continue;
    if (!m.userId) throw new VaultError(ROSTER_INVALID, "Only an admin can sign this team's member list");
    if (m.userId.toLowerCase() === me) {
      if (m.role !== "admin") throw new VaultError(ROSTER_INVALID, "Only an admin can sign this team's member list");
      members.push({ ...i.self, role: "admin" });
      continue;
    }
    const block = (reason: BlockedMember["reason"]) => blocked.push({ userId: m.userId!, email: m.email, reason });
    if (!m.signPublicKey || !m.keySig) {
      block("no_sign_key");
      continue;
    }
    const publicKey = oldKeys.get(m.userId.toLowerCase());
    if (!publicKey || !vouches(m.signPublicKey, m.userId, publicKey, m.keySig)) {
      block("key_unsigned");
      continue;
    }
    members.push({ userId: m.userId, publicKey, signPublicKey: m.signPublicKey, keySig: m.keySig, role: m.role });
  }
  if (!members.some((m) => m.userId.toLowerCase() === me)) {
    throw new VaultError(ROSTER_INVALID, "You're not listed as a confirmed admin of this team");
  }
  const byId = (x: { userId: string }, y: { userId: string }) => (x.userId < y.userId ? -1 : x.userId > y.userId ? 1 : 0);
  return { members: members.sort(byId), blocked: blocked.sort(byId) };
}

function vouches(signPublicKey: string, userId: string, publicKey: string, keySig: string): boolean {
  try {
    return verifyEncryptionKey(fromB64url(signPublicKey), userId, fromB64url(publicKey), keySig);
  } catch {
    return false;
  }
}
