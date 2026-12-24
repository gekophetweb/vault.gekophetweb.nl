import { ed25519 } from "@noble/curves/ed25519.js";
import { z } from "zod";
import { decrypt, encrypt, type EncString } from "./crypto/aead.js";
import { canonicalJson } from "./canonical-json.js";
import { fromB64url, fromUtf8, toB64url, utf8 } from "./crypto/encoding.js";
import { DecryptError } from "./crypto/errors.js";
import { verifyEncryptionKey, type SignKeys } from "./sign-keys.js";
import { TeamRosterSchema, checkTeamKeyAnchor, teamKeyAnchor, teamRosterAad, type TeamRef, type TeamRoster } from "./team.js";

/** Domain label of the roster signature. Changing it locks users out. */
const ROSTER_SIG_PREFIX = "vault/team-roster/v1\n";

export const RosterMemberSchema = z.object({
  userId: z.string(),
  publicKey: z.string(),
  signPublicKey: z.string(),
  keySig: z.string(),
  role: z.enum(["admin", "member"]),
});
export type RosterMember = z.infer<typeof RosterMemberSchema>;

export const SignedRosterBodySchema = z.object({
  v: z.literal(2),
  teamId: z.string(),
  seq: z.number().int().positive().safe(),
  keyVersion: z.number().int().positive().safe(),
  keyCommit: z.string(),
  prevHash: z.string().nullable(),
  members: z.array(RosterMemberSchema),
  signer: z.string(),
});
export type SignedRosterBody = z.infer<typeof SignedRosterBodySchema>;

export const SignedRosterSchema = z.object({ body: SignedRosterBodySchema, sig: z.string() });
export type SignedRoster = z.infer<typeof SignedRosterSchema>;

export type RosterCheck =
  | { ok: true }
  | {
      ok: false;
      reason: "signature" | "members" | "not_admin" | "seq" | "prev_hash" | "key_commit" | "key_version" | "key_sig" | "team";
    };

function signedMessage(body: SignedRosterBody): Uint8Array {
  const head = utf8(ROSTER_SIG_PREFIX);
  const json = canonicalJson(body);
  const msg = new Uint8Array(head.length + json.length);
  msg.set(head, 0);
  msg.set(json, head.length);
  return msg;
}

export async function signRoster(
  body: Omit<SignedRosterBody, "keyCommit" | "v">,
  teamKey: Uint8Array,
  sign: SignKeys,
): Promise<SignedRoster> {
  const full: SignedRosterBody = {
    v: 2,
    teamId: body.teamId,
    seq: body.seq,
    keyVersion: body.keyVersion,
    keyCommit: await teamKeyAnchor(teamKey, { teamId: body.teamId, keyVersion: body.keyVersion }),
    prevHash: body.prevHash,
    members: [...body.members].sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0)),
    signer: body.signer,
  };
  return { body: full, sig: toB64url(ed25519.sign(signedMessage(full), sign.privateKey)) };
}

/** b64url SHA-256 of the canonical `{ body, sig }`. */
export async function rosterHash(r: SignedRoster): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new Uint8Array(canonicalJson({ body: r.body, sig: r.sig })));
  return toB64url(new Uint8Array(digest));
}

function verifySig(r: SignedRoster, signPublicKeyB64: string): boolean {
  try {
    // zip215 off: RFC 8032 rules, so a small-order public key (one that "signs" every message) never verifies.
    return ed25519.verify(fromB64url(r.sig), signedMessage(r.body), fromB64url(signPublicKeyB64), { zip215: false });
  } catch {
    return false;
  }
}

/**
 * True for a user id in its one spelling. Ids are compared without case where people are looked for, so the same id in
 * capitals was a second entry nobody saw, which kept its role (security review 2026-12-23, third round).
 */
export const rosterIdCanonical = (userId: string): boolean => userId === userId.toLowerCase();

/** True when members are strictly ascending by userId, each in its one spelling: sorted canonical form, and nobody twice. */
function membersCanonical(members: RosterMember[]): boolean {
  return members.every((m, i) => rosterIdCanonical(m.userId) && (i === 0 || members[i - 1]!.userId < m.userId));
}

function keySigsValid(members: RosterMember[]): boolean {
  return members.every((m) => {
    try {
      return verifyEncryptionKey(fromB64url(m.signPublicKey), m.userId, fromB64url(m.publicKey), m.keySig);
    } catch {
      return false;
    }
  });
}

/** Checks of §5.2 for `next` as the successor of the trusted `prev`. */
export async function verifyRosterStep(prev: SignedRoster, next: SignedRoster, nextTeamKey: Uint8Array): Promise<RosterCheck> {
  if (next.body.teamId !== prev.body.teamId) return { ok: false, reason: "team" };
  if (!membersCanonical(next.body.members)) return { ok: false, reason: "members" };
  if (next.body.seq !== prev.body.seq + 1) return { ok: false, reason: "seq" };
  if (next.body.prevHash !== (await rosterHash(prev))) return { ok: false, reason: "prev_hash" };
  const signer = prev.body.members.find((m) => m.userId === next.body.signer);
  // Also in a list trusted before ids had one spelling: such an entry signs nothing any more.
  if (!signer || signer.role !== "admin" || !rosterIdCanonical(signer.userId)) return { ok: false, reason: "not_admin" };
  // The key is the one listed in prev, never the one next claims for the signer.
  if (!verifySig(next, signer.signPublicKey)) return { ok: false, reason: "signature" };
  const dv = next.body.keyVersion - prev.body.keyVersion;
  if (dv !== 0 && dv !== 1) return { ok: false, reason: "key_version" };
  // Same key version, same key: the fingerprint can't change without a key change.
  if (dv === 0 && next.body.keyCommit !== prev.body.keyCommit) return { ok: false, reason: "key_commit" };
  const ref: TeamRef = { teamId: next.body.teamId, keyVersion: next.body.keyVersion };
  if (!(await checkTeamKeyAnchor(nextTeamKey, ref, next.body.keyCommit))) return { ok: false, reason: "key_commit" };
  if (!keySigsValid(next.body.members)) return { ok: false, reason: "key_sig" };
  return { ok: true };
}

export type StartingListOpts = {
  checkedAdmin: { userId: string; signPublicKey: Uint8Array };
  me: { userId: string; publicKey: string; signPublicKey: string };
  mustAddMe: boolean;
};

/**
 * §5.4: the list a device starts trusting from, signed by the admin whose safety number was checked.
 * Both lists must have members strictly ascending by userId (no duplicates); entries under another spelling of an id,
 * which a `prev` from before that was refused may hold, are left out of it: they never count. When `mustAddMe` is true
 * the list must add me: a missing `prev` fails as `not_added` (fail closed), as does me already being in `prev`.
 * `mustAddMe` is false for a re-check and for seq 1.
 */
export async function verifyStartingList(
  list: SignedRoster,
  prev: SignedRoster | null,
  teamKey: Uint8Array,
  opts: StartingListOpts,
): Promise<RosterCheck | { ok: false; reason: "not_checked_admin" | "not_me" | "not_added" }> {
  const { checkedAdmin, me, mustAddMe } = opts;
  const checkedB64 = toB64url(checkedAdmin.signPublicKey);
  if (list.body.signer !== checkedAdmin.userId) return { ok: false, reason: "not_checked_admin" };

  if (!membersCanonical(list.body.members) || (prev && !membersCanonical(prev.body.members.filter((m) => rosterIdCanonical(m.userId))))) {
    return { ok: false, reason: "members" };
  }

  if (prev) {
    const prevSigner = prev.body.members.find((m) => m.userId === checkedAdmin.userId);
    if (prevSigner && prevSigner.signPublicKey !== checkedB64) return { ok: false, reason: "not_checked_admin" };
    const step = await verifyRosterStep(prev, list, teamKey);
    if (!step.ok) return step;
  } else {
    const listed = list.body.members.find((m) => m.userId === checkedAdmin.userId);
    if (!listed || listed.role !== "admin" || listed.signPublicKey !== checkedB64) {
      return { ok: false, reason: "not_checked_admin" };
    }
    if (!verifySig(list, checkedB64)) return { ok: false, reason: "signature" };
    const ref: TeamRef = { teamId: list.body.teamId, keyVersion: list.body.keyVersion };
    if (!(await checkTeamKeyAnchor(teamKey, ref, list.body.keyCommit))) return { ok: false, reason: "key_commit" };
    if (!keySigsValid(list.body.members)) return { ok: false, reason: "key_sig" };
  }

  const mine = list.body.members.find((m) => m.userId === me.userId);
  // My signing key is what makes the entry mine. Its encryption key may be one I had before an account-key change
  // (account-key new keypair design §3.3): keySigsValid above showed my signing key vouched for it, which nobody
  // without that key can do. A key change by an admin then brings the current one.
  if (!mine || mine.signPublicKey !== me.signPublicKey) {
    return { ok: false, reason: "not_me" };
  }
  // Fail closed: with nothing to compare against, "I was added" cannot be shown.
  if (mustAddMe && (!prev || prev.body.members.some((m) => m.userId === me.userId))) {
    return { ok: false, reason: "not_added" };
  }
  return { ok: true };
}

export async function encryptSignedRoster(teamKey: Uint8Array, ref: TeamRef, r: SignedRoster): Promise<EncString> {
  return encrypt(teamKey, utf8(JSON.stringify(SignedRosterSchema.parse(r))), teamRosterAad(ref));
}

/** Opens a roster of either shape: the signed v2 list or the old v1 `{ members }`. */
export async function decryptAnyRoster(teamKey: Uint8Array, ref: TeamRef, rosterEnc: string): Promise<SignedRoster | TeamRoster> {
  const plaintext = await decrypt(teamKey, rosterEnc, teamRosterAad(ref));
  let json: unknown;
  try {
    json = JSON.parse(fromUtf8(plaintext));
  } catch {
    throw new DecryptError("invalid roster");
  }
  const signed = SignedRosterSchema.safeParse(json);
  if (signed.success) return signed.data;
  const old = TeamRosterSchema.safeParse(json);
  if (!old.success) throw new DecryptError("invalid roster");
  return old.data;
}
