import { ApiError, MAX_TEAM_MEMBERS, type TeamDto } from "@vault/api-client";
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
  rosterIdCanonical,
  rotateTeam,
  toB64url,
  verifyEncryptionKey,
  type EncString,
  type RosterMember,
  type SignKeys,
  type SignedRoster,
  type TeamNotes,
  type TeamRef,
} from "@vault/core";
import type { AccountApi } from "./account.js";
import { listedEntry, nextRoster } from "./roster-trust.js";
import { assertSealable } from "./sealable.js";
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
/**
 * VaultError code (signed lists on): members of the trusted list left, as far as the server says (each missing from
 * the members view with a recorded departure). Both come from the server, which could make them up to have an admin's
 * device sign someone out: an admin confirms each departure (`VaultAccount.confirmDepartures`), and the key change
 * runs with them removed then.
 */
export const DEPARTURE_UNCONFIRMED = "departure_unconfirmed";
/** VaultError code: an admin stopped a member's access and the removal isn't finished (or called off) yet. */
export const REMOVAL_UNFINISHED = "removal_unfinished";
/** Team lastError code: someone removed here while only invited is in a list this device trusts now. */
export const REMOVED_MEMBER_BACK = "removed_member_back";
export const REMOVED_BACK_MESSAGE = "Someone you removed from this team is a member now. If no admin invited them again, remove them.";
/** VaultError code: the team has no roster (made before rosters existed), so nobody's key is verified. */
export const ROSTER_MISSING = "roster_missing";
/**
 * VaultError code (signed lists on): a member's encryption key changed, vouched for by the signing key the trusted list
 * holds for them, but nobody checked that signing key (a member a team's first signed list took from the server,
 * design §5.6.2): the server could have made it. The key change stops until an admin checks with them (`checkMember`).
 */
export const MEMBER_CHECK_NEEDED = "member_check_needed";

/** MEMBER_CHECK_NEEDED, naming the member (`userId` as the trusted list has it). */
export class MemberCheckNeededError extends VaultError {
  constructor(
    readonly userId: string,
    email: string,
  ) {
    super(
      MEMBER_CHECK_NEEDED,
      `${email} has a new account key, and nobody has checked the safety number with them yet. Check with ${email} under Members; the team key is changed after that.`,
    );
  }
}

/**
 * VaultError code (`rotateSignKey` on): a member's account key changed together with their signing key. Their new
 * keys are taken only after an admin checked the safety number with them again (`reconfirm`).
 */
export const RECONFIRM_NEEDED = "reconfirm_needed";
/**
 * VaultError code (`rotateSignKey` on): a member's encryption key changed under the signing key the trusted list
 * holds, so nothing proves the member made it (a change by an older app, or a forgery by the old account key).
 */
export const MEMBER_REKEY_NEEDED = "member_rekey_needed";

/** RECONFIRM_NEEDED, naming the member (`userId` as the trusted list has it). */
export class ReconfirmNeededError extends VaultError {
  constructor(
    readonly userId: string,
    email: string,
  ) {
    super(
      RECONFIRM_NEEDED,
      `${email} has a new account key. Check the safety number with them again under Members; the team key is changed after that.`,
    );
  }
}

/**
 * RECONFIRM_NEEDED for members whose keys in the list were put there by someone this key change removes: with a changed app
 * those could be keys of their own, and the new team key would go to them (security audit 2026-12-27, twelfth round).
 */
export class KeysInDoubtError extends VaultError {
  constructor(
    readonly userIds: readonly string[],
    emails: readonly string[],
  ) {
    super(
      RECONFIRM_NEEDED,
      `The key of ${emails.join(" and ")} in this team's member list was changed by someone you are removing, or who has left. Check the safety number with them again under Members, or remove them too if it doesn't match; the team key is changed after that.`,
    );
  }
}

/** The warning for a member whose key in the list was put there by someone who has left since (`VaultAccount.membersInDoubt`). */
export const KEYS_LEFT_BEHIND_MESSAGE =
  "Someone who has left this team had changed another member's key in the member list, so they may still be able to read the team. Check the safety number with that member again under Members, or remove them if it doesn't match.";

/** True when `signPublicKey` (b64url) signed `publicKey` as `userId`'s encryption key (keySig). */
const vouched = (signPublicKey: string, userId: string, publicKey: string, keySig: string): boolean => {
  try {
    return verifyEncryptionKey(fromB64url(signPublicKey), userId, fromB64url(publicKey), keySig);
  } catch {
    return false;
  }
};

const sameKey = (a: string, b: string): boolean => {
  try {
    const x = fromB64url(a);
    const y = fromB64url(b);
    return x.length === y.length && x.every((v, i) => v === y[i]);
  } catch {
    return false;
  }
};

/** VaultError code: the server lists someone else as a member of a personal vault. */
export const PERSONAL_VAULT_SHARED = "personal_vault_shared";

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
  signed?: {
    roster: SignedRoster;
    signer: { userId: string; keys: SignKeys };
    removeUserIds: readonly string[];
    /** The list may take the place of ones this account added after `roster` that nobody can open (`ownListBroken`). */
    replaceOwn?: true;
    now: () => Date;
    /** Addresses of members being removed, by lowercased user id, for one the server no longer lists. */
    labels?: ReadonlyMap<string, string>;
    /**
     * True when an admin checked the signing key `entry` (of the trusted list) holds: asked only for a member whose
     * encryption key changed. Absent: nobody's, so no key change is taken.
     */
    signKeyChecked?: (entry: RosterMember) => Promise<boolean>;
    /** Members (lower-case ids) whose listed keys someone being removed put there, and nobody checked since. */
    inDoubt?: ReadonlySet<string>;
    /**
     * AccountOptions.rotateSignKey: a member's changed encryption key is never taken from the members view. It comes
     * only through a re-confirm (a new signing key) or after the member re-encrypts (the same one).
     */
    rotateSignKey?: boolean;
  };
  /**
   * A personal vault (by the account's own space list): it is only this user's, so the new key is sealed to
   * `selfPublicKey` alone. The unsigned member list proves nothing (whoever knows the key can write one, and it still
   * names the user's former key after an account-key change), and any other confirmed member stops the rotation
   * (PERSONAL_VAULT_SHARED). `record` puts the new key in the space list before it goes to the server.
   */
  personal?: { record(teamKey: Uint8Array, ref: TeamRef): Promise<void> };
  /** Throws once the keys this rotation was started with are gone (a lock): called right before anything is sent. */
  ready?: () => void;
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
 * 5. merge the pending removals into the notes, with every live item id (`addRemovals`);
 * 6. `rotateTeam` (a fresh team key, fresh item keys, everything re-encrypted, sealed to each member,
 *    the new roster and the key chain link);
 * 7. post it, built on the synced revision.
 * "conflict" when the server answers 409 (the team changed since the sync); the new key is wiped.
 * Anything else that goes wrong throws.
 */
/** The "passwords to change" list exists but wasn't sent (TeamDto.notesLeftOut), and this device has no copy. */
export const notesUnavailable = (): VaultError =>
  new VaultError("notes_unavailable", "The list of passwords to change can't be loaded right now. Try again later.");

export async function rotateOnce(i: RotateInput): Promise<RotateOutcome> {
  // A copy: a lock wipes the caller's key, and under a wiped key every row would look like one nobody opens.
  const teamKey = i.teamKey && new Uint8Array(i.teamKey);
  try {
    return await rotateWith({ ...i, teamKey });
  } finally {
    teamKey?.fill(0);
  }
}

/**
 * The "passwords to change" list with `added` removals, each naming every live item. An item is listed once, under
 * the last removal it is due for: changing its password once is enough, whoever left before. What was ticked off, is
 * gone for good, or is empty after that, goes. So the list never outgrows the team's items, and always fits the
 * server's limit (MAX_NOTES_CHARS): a list that doesn't would keep the next person from being removed.
 */
export function addRemovals(
  notes: TeamNotes,
  added: readonly { email: string; at: string }[],
  live: readonly string[],
  all: readonly string[],
): TeamNotes {
  const left = new Set(all);
  const removals: TeamNotes["removals"] = [];
  const entries = [...notes.removals, ...added.map((r) => ({ email: r.email, at: r.at, itemIds: [...live], done: [] as string[] }))];
  for (const r of entries.reverse()) {
    const done = new Set(r.done);
    const itemIds = r.itemIds.filter((id) => !done.has(id) && left.delete(id));
    if (itemIds.length > 0) removals.push({ email: r.email, at: r.at, itemIds, done: [] });
  }
  return { removals: removals.reverse() };
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * The members of `removing` that go in the request: the ones the server lists first, then those who left, then the rest, as
 * far as the request can name them. The next list leaves out all of them either way. An admin with a changed app could put
 * entries in the list the server refuses to remove (an id that is no UUID, or more than it takes at once), and the team's
 * key could then never change again (security review 2026-12-26, tenth round).
 */
function sentRemovals(removing: ReadonlySet<string>, known: Awaited<ReturnType<AccountApi["listMembers"]>>): string[] {
  const listed = [...known.members, ...(known.pendingRemovals ?? [])].flatMap((m) => (m.userId ? [m.userId.toLowerCase()] : []));
  return [...new Set([...listed.filter((id) => removing.has(id)), ...removing])].filter((id) => UUID.test(id)).slice(0, MAX_TEAM_MEMBERS);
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
    // Not an entry under another spelling of an id, which a list from before 0.1.32 may hold: the next list drops it, so
    // whoever it names would get the new key without being in a list. The key change stops on them instead (security
    // review 2026-12-24, fifth round).
    verified = new Map(i.signed.roster.body.members.flatMap((m) => (rosterIdCanonical(m.userId) ? [[m.userId, m.publicKey] as const] : [])));
  } else if (i.personal) {
    verified = new Map([[i.userId.toLowerCase(), i.selfPublicKey]]);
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
  /** Members whose new encryption key their own signing key vouches for: the next list carries it. */
  const changedKeys = new Map<string, { publicKey: string; keySig: string }>();
  const inDoubt: { userId: string; email: string }[] = [];
  for (const m of members.members) {
    if (m.status !== "confirmed") continue;
    if (i.personal && m.userId?.toLowerCase() !== i.userId.toLowerCase()) {
      throw new VaultError(PERSONAL_VAULT_SHARED, "Someone else is listed as a member of this vault, so its key was not changed. Move your items to a new vault.");
    }
    if (m.userId && removing.has(m.userId.toLowerCase())) {
      // Removed by this very request: left out, and listed for the passwords to change.
      removingEmails.push(m.email);
      continue;
    }
    if (m.suspended) {
      // Removing them is the admin's decision, not something the server can ask for: nothing is done on its word.
      throw new VaultError(REMOVAL_UNFINISHED, `Finish removing ${m.email} from this team first, or give them their access back`);
    }
    if (m.userId && removed.has(m.userId.toLowerCase())) {
      throw new VaultError(REMOVED_MEMBER_LISTED, "Someone you removed is still listed as a member of this team — key rotation stopped");
    }
    const confirmedKey = m.userId ? verified.get(m.userId.toLowerCase()) : undefined;
    if (!m.userId || !m.publicKey || confirmedKey === undefined) {
      throw new VaultError(MEMBER_KEY_MISMATCH, "A member's key doesn't match the one confirmed — rotation stopped");
    }
    if (!sameKey(confirmedKey, m.publicKey)) {
      // A member who changed their encryption key (account-key new keypair design §3.4): taken only when their own
      // signing key, the one in the list this device trusts, vouches for it. Never on the server's word.
      const entry = listedEntry(i.signed?.roster, m.userId);
      const ownEntry = !!entry && entry.userId.toLowerCase() === i.userId.toLowerCase();
      if (i.signed?.rotateSignKey && ownEntry && m.signPublicKey && !sameKey(m.signPublicKey, entry!.signPublicKey)) {
        // This admin's own key change, in a team with another admin (no hand-over): the list still holds the former
        // signing key, so nothing this device signs verifies until another admin re-confirms the new one.
        throw new VaultError(
          RECONFIRM_NEEDED,
          "Your account key changed. Another admin of this team has to check your new key with you first; the team key is changed after that.",
        );
      }
      if (i.signed?.rotateSignKey && entry && !ownEntry) {
        // The old account key could vouch for any encryption key under the listed signing key, so it is never enough.
        // A new signing key needs the safety number checked again; the same one means a change by an older app.
        if (m.signPublicKey && !sameKey(m.signPublicKey, entry.signPublicKey)) throw new ReconfirmNeededError(entry.userId, m.email);
        throw new VaultError(
          MEMBER_REKEY_NEEDED,
          `${m.email} changed their account key with an older app. Ask them to re-encrypt their vault again; the team key is changed after that.`,
        );
      }
      if (!entry || !m.keySig || !vouched(entry.signPublicKey, entry.userId, m.publicKey, m.keySig)) {
        throw new VaultError(MEMBER_KEY_MISMATCH, "A member's key doesn't match the one confirmed — rotation stopped");
      }
      // ...and only when that signing key is one an admin checked: a team's first signed list takes every member's
      // signing key from the server, which could have made one of its own to vouch for a key of its own now. This
      // admin's own entry is checked against this device's keys (SELF_NOT_IN_ROTATION, below).
      const own = entry.userId.toLowerCase() === i.userId.toLowerCase();
      if (!own && !(await i.signed!.signKeyChecked?.(entry))) throw new MemberCheckNeededError(entry.userId, m.email);
      assertSealable(fromB64url(m.publicKey), m.email);
      changedKeys.set(entry.userId.toLowerCase(), { publicKey: m.publicKey, keySig: m.keySig });
      recipients.push({ userId: m.userId, publicKey: fromB64url(m.publicKey) });
      continue;
    }
    if (i.signed?.inDoubt?.has(m.userId.toLowerCase())) inDoubt.push({ userId: m.userId, email: m.email });
    assertSealable(fromB64url(confirmedKey), m.email);
    recipients.push({ userId: m.userId, publicKey: fromB64url(confirmedKey) });
  }
  if (inDoubt.length > 0) throw new KeysInDoubtError(inDoubt.map((m) => m.userId), inDoubt.map((m) => m.email));
  // Someone this request removes that the server doesn't list (it hides them, or they left) is still listed for the
  // passwords to change: they held the key. Their address isn't known here, so a label stands in for it.
  const seen = new Set(members.members.flatMap((m) => (m.userId && m.status === "confirmed" ? [m.userId.toLowerCase()] : [])));
  for (const id of removing) {
    if (!seen.has(id) && i.signed?.roster.body.members.some((m) => m.userId.toLowerCase() === id)) {
      removingEmails.push(i.signed.labels?.get(id) ?? `a removed member (${id.slice(0, 8)})`);
    }
  }
  // The admin must be in their own rotation, with their own key: a server that leaves them out (of
  // the members view or the roster) would otherwise get them to hand the team to the others only.
  // The key this rotation seals to for me: the listed one, or a new one of mine my signing key vouches for.
  const mine = recipients.find((r) => r.userId.toLowerCase() === i.userId.toLowerCase());
  if (!mine || verified.get(i.userId.toLowerCase()) === undefined || !sameKey(toB64url(mine.publicKey), i.selfPublicKey)) {
    throw new VaultError(SELF_NOT_IN_ROTATION, "You are not listed as a confirmed member with your own key — rotation stopped");
  }
  if (i.signed) {
    // Members of the trusted list the server no longer lists as confirmed only leave the next list when this admin
    // removes them (`removing`): never on the server's word alone. A recorded departure (they left, or deleted their
    // account) is the server's word too, so it stops the rotation until an admin confirms it (DEPARTURE_UNCONFIRMED,
    // `confirmDepartures`); a member missing without one is hidden (TRUSTED_MEMBER_MISSING).
    const listedNow = new Set(recipients.map((r) => r.userId.toLowerCase()));
    const missing = i.signed.roster.body.members.filter((m) => !listedNow.has(m.userId.toLowerCase()) && !removing.has(m.userId.toLowerCase()));
    const departed = new Map((members.pendingRemovals ?? []).flatMap((r) => (r.userId ? [[r.userId.toLowerCase(), r.email] as const] : [])));
    if (missing.some((m) => !departed.has(m.userId.toLowerCase()))) {
      throw new VaultError(
        TRUSTED_MEMBER_MISSING,
        "A member in the team's signed list is missing from the server's member list without having left — rotation stopped",
      );
    }
    if (missing.length > 0) {
      const who = missing.map((m) => departed.get(m.userId.toLowerCase()) || `a member (${m.userId.slice(0, 8)})`).join(", ");
      throw new VaultError(
        DEPARTURE_UNCONFIRMED,
        `${who} left the team. Confirm the removal under Members; the team key is changed after that.`,
      );
    }
  }

  const rows = vault.serverRows();
  // Notes the server didn't send now: a key change writes them again, so it waits for them.
  if (dto.notesLeftOut) throw notesUnavailable();
  // A name or notes nobody can open (an admin could store such) must not keep the team from ever changing its key:
  // they are written again, empty, under the new one; the server's pending removals refill the notes.
  const name = dto.nameEnc ? await decryptTeamName(key, ref, dto.nameEnc).catch(() => "") : "";
  const notes: TeamNotes = dto.notesEnc ? await decryptTeamNotes(key, ref, dto.notesEnc).catch(() => ({ removals: [] })) : { removals: [] };
  // Deliberately over-reports: every item, those in the trash too (they could read them, and they can be restored),
  // not just those the removed person opened (which can't be known), so nothing they could have seen is missed.
  const live = rows.items.map((r) => r.id);
  const added = (members.pendingRemovals ?? []).filter((r) => !notes.removals.some((x) => x.email === r.email && x.at === r.at));
  if (i.signed) {
    const at = i.signed.now().toISOString();
    for (const email of removingEmails) added.push({ email, at });
  }
  const merged = addRemovals(notes, added, live, rows.items.map((r) => r.id));

  const { teamKey, body } = await rotateTeam({
    teamId,
    fromVersion,
    fromKey: key,
    name,
    notes: merged,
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
  let signedFields: { rosterSeq?: number; removeUserIds?: string[]; replaceOwnRosters?: boolean } = {};
  if (i.signed) {
    const next = new Set(recipients.map((r) => r.userId.toLowerCase()));
    const entries: RosterMember[] = i.signed.roster.body.members
      .filter((m) => next.has(m.userId.toLowerCase()))
      .map((m) => ({ ...m, ...changedKeys.get(m.userId.toLowerCase()) }));
    const newRef: TeamRef = { teamId, keyVersion: body.keyVersion };
    try {
      const list = await nextRoster(i.signed.roster, entries, i.signed.signer, teamKey, newRef);
      // Whoever gets the key is in the list, and the other way round.
      const inList = new Set(list.body.members.map((m) => m.userId));
      if (inList.size !== next.size || [...next].some((id) => !inList.has(id))) {
        throw new VaultError(MEMBER_KEY_MISMATCH, "The new member list doesn't match who gets the new key — rotation stopped");
      }
      body.rosterEnc = await encryptSignedRoster(teamKey, newRef, list);
      signedFields = { rosterSeq: list.body.seq, ...(removing.size > 0 ? { removeUserIds: sentRemovals(removing, members) } : {}), ...(i.signed.replaceOwn ? { replaceOwnRosters: true } : {}) };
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
    i.ready?.();
    await i.personal?.record(teamKey, { teamId, keyVersion: body.keyVersion });
    i.ready?.();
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
