import type { TeamMemberDto, TeamRole } from "@vault/api-client";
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

/**
 * One member of a first list as the admin reviews it: `role` is the one the list gives them. `adminOnServer`: the
 * server makes them an admin, but the list makes them a member (design §5.6.2): check with them, then make them
 * admin (`setRole` after `checkMember`).
 */
export type FirstListEntry = { userId: string; email: string; role: TeamRole; adminOnServer: boolean };

/**
 * What an admin signs as an existing team's `seq 1` (`members`), who stops it (`blocked`), and the members as the
 * admin reviews them (`listed`, in the same order as `members`, with emails).
 */
export type FirstListDraft = { members: RosterMember[]; blocked: BlockedMember[]; listed: FirstListEntry[] };

/** `VaultError` code: `signFirstList` while a member is blocked (see `FirstListDraft.blocked`). */
export const FIRST_LIST_BLOCKED = "first_list_blocked";

/**
 * The first signed list of an existing team (design §5.6.2), as this admin would sign it: every member the
 * server lists as confirmed, with the encryption key from the team's **old member list** (opened with the team
 * key, so the server can't choose it) and the signing key and `keySig` from the server's members view. The
 * `keySig` must vouch for that old key (`verifyEncryptionKey`), else the member is blocked. That stops a swapped key
 * only when the server didn't make a signing key of its own to vouch for it, which it can: a key the server swapped
 * in earlier can reach seq 1 and then gets every new team key until an admin checks that member. The member's own
 * device says so (TeamSpace: a list that holds them with keys that aren't theirs), and never trusts that list.
 * A signing key that came in this way is never taken as vouching for a **new** encryption key: a rotation seals to
 * the encryption key this list holds, and stops (MEMBER_CHECK_NEEDED) when the server reports another one, until an
 * admin has checked that member (`checkMember`; see `signKeyFromConfirm`). Otherwise the server could make a signing
 * key for a member's genuine old key here, and later hand over a key of its own "vouched for" by it.
 * This admin goes in with their own keys, as known on this device, and is the
 * list's **only admin**: everyone else goes in as a member, admins on the server included (`adminOnServer`).
 * Their signing key comes from the server and nobody checked it yet; `keySig` only shows that key vouches for
 * the X25519 key, so a key the server made itself would pass, and as an admin it could sign the next list. A
 * check with them (`checkMember`) comes before they are made admin. A member of the old list the server no
 * longer lists as confirmed is left out.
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
  const listed: FirstListEntry[] = [];
  for (const m of i.view) {
    if (m.status !== "confirmed") continue;
    if (!m.userId) throw new VaultError(ROSTER_INVALID, "Only an admin can sign this team's member list");
    if (m.userId.toLowerCase() === me) {
      if (m.role !== "admin") throw new VaultError(ROSTER_INVALID, "Only an admin can sign this team's member list");
      members.push({ ...i.self, role: "admin" });
      listed.push({ userId: i.self.userId, email: m.email, role: "admin", adminOnServer: false });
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
    // Only this admin is an admin in it (R35): a signing key nobody checked must never sign lists others accept.
    members.push({ userId: m.userId, publicKey, signPublicKey: m.signPublicKey, keySig: m.keySig, role: "member" });
    listed.push({ userId: m.userId, email: m.email, role: "member", adminOnServer: m.role === "admin" });
  }
  if (!members.some((m) => m.userId.toLowerCase() === me)) {
    throw new VaultError(ROSTER_INVALID, "You're not listed as a confirmed admin of this team");
  }
  const byId = (x: { userId: string }, y: { userId: string }) => (x.userId < y.userId ? -1 : x.userId > y.userId ? 1 : 0);
  return { members: members.sort(byId), blocked: blocked.sort(byId), listed: listed.sort(byId) };
}

function vouches(signPublicKey: string, userId: string, publicKey: string, keySig: string): boolean {
  try {
    return verifyEncryptionKey(fromB64url(signPublicKey), userId, fromB64url(publicKey), keySig);
  } catch {
    return false;
  }
}
