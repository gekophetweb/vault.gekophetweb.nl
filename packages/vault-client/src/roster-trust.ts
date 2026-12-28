import {
  VaultError,
  checkTeamKeyAnchor,
  decryptAnyRoster,
  fromB64url,
  rosterHash,
  rosterIdCanonical,
  signKeyHash,
  signRoster,
  toB64url,
  verifyRosterStep,
  verifyStartingList,
  type RosterMember,
  type SignKeys,
  type SignedRoster,
  type TeamRef,
  type TeamTrust,
} from "@vault/core";

/** One signed list as the server keeps it (`GET …/rosters`); `mine`: this account added it. */
export type RosterListDto = { seq: number; keyVersion: number; rosterEnc: string; mine?: boolean | undefined };

export type RosterTrustResult =
  | { state: "trusted"; roster: SignedRoster }
  | { state: "waiting_check"; admin?: string }
  | { state: "conflict" }
  | { state: "broken"; reason: string }
  /** The next list is `admin`'s hand-over (design §4.4): not taken until the user checks with them on the new key. */
  | { state: "handover"; admin: string };

/**
 * Who put the signing key `sign` in a member's entry of a team's list, when it took the place of another one: the admin who
 * signed that list, and before them whoever had put that admin's own key there. Empty: nobody but the member.
 */
export type KeyNote = { sign: string; by: string[] };
/** The KeyNotes of a team by (lower-case) user id, as of the list `seq`; members without one kept the key they came with. */
export type KeyNotes = { seq: number; members: Map<string, KeyNote> };

/**
 * Notes who changed whose signing key in `steps`, lists that each follow from the one before. Someone taken out and put back
 * with another key counts as changed. An encryption key alone isn't looked at: the member's own signing key vouches for it.
 * Between two lists that don't follow each other (a check rooted the team on the later one) any admin of either can have done it.
 * True when a note changed.
 */
export function noteKeys(notes: KeyNotes, steps: readonly SignedRoster[]): boolean {
  const id = (u: string) => u.toLowerCase();
  let changed = false;
  for (let i = 1; i < steps.length; i++) {
    const before = steps[i - 1]!.body;
    const now = steps[i]!.body;
    if (now.seq <= notes.seq) continue;
    const signer = id(now.signer);
    const next = now.seq === before.seq + 1;
    const admins = [...before.members, ...now.members].flatMap((m) => (m.role === "admin" ? [id(m.userId)] : []));
    const signers = next ? [signer] : [signer, ...admins];
    // Whoever put the keys of one of them there can have done it under that name.
    const signersBy = signers.flatMap((x) => notes.members.get(x)?.by ?? []);
    const had = new Map(before.members.map((m) => [id(m.userId), canonicalKey(m.signPublicKey) ?? ""]));
    for (const m of now.members) {
      const u = id(m.userId);
      const sign = canonicalKey(m.signPublicKey) ?? "";
      const note = notes.members.get(u);
      const was = had.get(u) ?? note?.sign;
      had.delete(u);
      if (was === undefined || was === sign) continue;
      notes.members.set(u, { sign, by: next && u === signer ? (note?.by ?? []) : [...new Set([...signers, ...signersBy])].filter((x) => next || x !== u) });
      changed = true;
    }
    // Who left: their key stays known, for when they are put back.
    for (const [u, sign] of had) {
      if (notes.members.get(u)?.sign === sign) continue;
      notes.members.set(u, { sign, by: [] });
      changed = true;
    }
  }
  notes.seq = Math.max(notes.seq, steps.at(-1)?.body.seq ?? 0);
  return changed;
}

/** `VaultError` code: the team's member list can't be read or trusted here, or the next one wouldn't follow from it. */
export const ROSTER_INVALID = "roster_invalid";
/** `SyncError` code: a signed list was refused (it doesn't follow from the one trusted here); it was not taken. */
export const ROSTER_UNTRUSTED = "roster_untrusted";

/** `broken` reason: a list (or the key to open it) that the walk needs isn't there now; tried again later. */
export const UNAVAILABLE = "unavailable";
/** `broken` reason: a list doesn't open under its key: garbage, from the server or from whoever added it. */
export const UNREADABLE = "unreadable";
/** `broken` reason: this account's own hand-over list changes more than this user's own entry; it was not taken. */
export const HANDOVER_CHANGED = "handover_changed";
/** `broken` reason: the admin who signed the list isn't in it; it was not taken. */
export const SIGNER_LEFT_OUT = "signer_left_out";

/** The check a list was rooted on: the same check is the same `a`, `k` and `at` (design §5.5). */
const sameCheck = (x: TeamTrust, y: TeamTrust): boolean => x.a === y.a && x.k === y.k && x.at === y.at;

/**
 * The signed member list one team's device trusts (design §5.2–§5.5), in memory: rooted on the account's
 * check (`trust` in the space list) and moved forward one list at a time, each checked against the one
 * before it (`verifyRosterStep`). It decides nothing about keys itself: `commitFor` gives the `keyCommit` a
 * verified list holds for a key version, and a team key is only taken when it matches one.
 *
 * Rooting (`adopt` without a current list, or after the check changed):
 * - `trust.s`/`trust.h`: the list of that `seq` whose hash is `h` (one this account verified before);
 *   another hash is a conflict; no such list (or no key to open it) is `broken` "unavailable".
 * - only `trust.a`/`trust.k`: the starting list of §5.4, the newest one that passes `verifyStartingList`
 *   with `mustAddMe` (signed by the checked admin with the key whose hash is `k`, adding this member with
 *   their own keys). None yet: waiting for the check (or for the admin to confirm).
 */
export class RosterTrust {
  private cur: SignedRoster | null = null;
  private root: TeamTrust | null = null;
  /** `keyCommit` per key version, of every list verified since the root. */
  private readonly commits = new Map<number, string>();
  /**
   * The lists trusted here one after the other since `takeSteps` was last asked, the one it ended on first. Kept when the
   * team is rooted anew: what changed before that still has to be noted.
   */
  private steps: SignedRoster[] = [];
  /** The lists the last `adopt` took, oldest first. */
  private taken: SignedRoster[] = [];
  /** Who a step of the last `adopt` took off the list under a new team key (lower-case ids), and the `seq` of that list. */
  private readonly left = new Map<string, number>();
  /** The `seq` the last `adopt` (or `rootAt`) started from: every step after it was seen here, none before it. */
  private from = 0;

  /**
   * `ownFormer`: the signing keys this account replaced (the space list's former keys), while signing-key rotation is
   * on; null while it is off, and a change of the signer's own key then passes the walk as before.
   */
  constructor(
    readonly teamId: string,
    private readonly me: { userId: string; publicKey: string; signPublicKey: string },
    private readonly ownFormer: (() => ReadonlySet<string>) | null = null,
  ) {}

  /** The newest list trusted here (null: none yet). */
  current(): SignedRoster | null {
    return this.cur;
  }

  /** The lists the last `adopt` took, oldest first: each was the team's member list for a while. */
  lastTaken(): readonly SignedRoster[] {
    return this.taken;
  }

  /**
   * The lists trusted here since the last call, each following from the one before (the first: where that call ended),
   * except the one a new check rooted the team on.
   */
  takeSteps(): readonly SignedRoster[] {
    const steps = this.steps;
    this.steps = steps.slice(-1);
    return steps;
  }

  /**
   * Who the last `adopt` saw taken off the list with a key change, and in which list: a removal from before that list is
   * done, also when they are back since.
   */
  lastLeft(): ReadonlyMap<string, number> {
    return this.left;
  }

  /** The `seq` from which the last `adopt` saw every step (see `lastLeft`). */
  seenFrom(): number {
    return this.from;
  }

  /** True when the current list was rooted on this check (same `a`, `k` and `at`). */
  rootedOn(trust: TeamTrust | undefined): boolean {
    return !!trust && !!this.root && !!this.cur && sameCheck(this.root, trust);
  }

  /** The `keyCommit` a verified list holds for key version `v` (undefined: none). */
  commitFor(v: number): string | undefined {
    return this.commits.get(v);
  }

  /** True when `key` is the team key a verified list commits to for version `v`. */
  async covers(v: number, key: Uint8Array): Promise<boolean> {
    const commit = this.commits.get(v);
    return commit !== undefined && (await checkTeamKeyAnchor(key, { teamId: this.teamId, keyVersion: v }, commit));
  }

  /**
   * Roots trust at `list`, already verified by the caller (the creator's own `seq 1`, or a re-check's
   * starting list) under the check `trust`.
   */
  rootAt(list: SignedRoster, trust: TeamTrust): void {
    this.clear();
    this.cur = list;
    const last = this.steps.at(-1);
    // The very list the walk had got to: nothing in between.
    if (last?.body.seq === list.body.seq) this.steps.pop();
    this.steps.push(list);
    this.root = trust;
    this.from = list.body.seq;
    this.commits.set(list.body.keyVersion, list.body.keyCommit);
  }

  /** Forgets the trusted list (the team was dropped, or the check changed). */
  clear(): void {
    this.cur = null;
    this.root = null;
    this.commits.clear();
  }

  /**
   * Takes what `lists` (oldest first) add, opened with `keyFor` (null: that key isn't available here):
   * roots on `trust` when needed (see the class comment), then walks forward one list at a time. A list
   * that fails §5.2 stops the walk and is not taken (`broken`), unless it opens and lies below the `s` the
   * account verified elsewhere, or the walk meets that `s` with another hash: those are a `conflict` (the
   * account's own evidence of two histories). A list that doesn't open is `broken` "unreadable", never a
   * conflict. Only a list opened under a key `held` here, or one a list already trusted commits to, is such
   * evidence: one that opens only under a key the server offered (it can seal any key to this user) is
   * `broken` "unavailable" (R44). A gap or a missing key just stops the walk; one that stops
   * below `s` is `broken` "unavailable" (the team stays on what it trusts and tries again). Without
   * `trust`: waiting for the check. An admin's hand-over (`handoverStep`) stops the walk before it: `handover`, or
   * `broken` "handover_changed" for this account's own one that changes more than its entry, or "signer_left_out". A trust that names no list
   * yet is only rooted at a list above `floor`: where the walk ends says nothing, as a list from before the user left
   * may be one this account never saw.
   */
  async adopt(
    lists: readonly RosterListDto[],
    keyFor: (v: number) => Promise<Uint8Array | null>,
    trust: TeamTrust | undefined,
    held: (v: number, key: Uint8Array) => boolean,
    floor = 0,
  ): Promise<RosterTrustResult> {
    this.taken = [];
    this.left.clear();
    // Evidence of two histories needs a key the server can't have made up (R44).
    const vouched = async (v: number, key: Uint8Array) => held(v, key) || (await this.covers(v, key));
    const conflictIf = async (v: number, key: Uint8Array): Promise<RosterTrustResult> =>
      (await vouched(v, key)) ? { state: "conflict" } : { state: "broken", reason: UNAVAILABLE };
    if (!trust) {
      this.clear();
      return { state: "waiting_check" };
    }
    const rooted0 = this.rootedOn(trust);
    if (!rooted0) this.clear();
    const sorted = [...lists].sort((x, y) => x.seq - y.seq);
    if (sorted.some((l, i) => i > 0 && l.seq === sorted[i - 1]!.seq)) return { state: "broken", reason: "duplicate" };
    if (!rooted0) {
      const rooted = await this.findRoot(sorted, keyFor, trust, conflictIf, floor);
      if (rooted.state !== "trusted") return rooted;
      this.taken.push(this.cur!);
    }
    this.from = this.cur!.body.seq;
    const s = trust.s ?? 0;
    for (const l of sorted) {
      const cur = this.cur!;
      if (l.seq <= cur.body.seq) continue;
      // A gap or a missing key: the walk stops here (unavailable, not evidence of another history).
      if (l.seq !== cur.body.seq + 1) break;
      const key = await keyFor(l.keyVersion);
      if (!key) break;
      const next = await this.open(l, key);
      // A list that doesn't open is no evidence of anything (anyone can serve garbage, no team key needed):
      // the walk stops and the team stays on what it trusts (R43).
      if (!next) return { state: "broken", reason: UNREADABLE };
      const step = await verifyRosterStep(cur, next, key);
      // Below the account's own `s`, a list that opens but fails the step means another device verified a
      // different history.
      if (!step.ok) return cur.body.seq < s ? conflictIf(l.keyVersion, key) : { state: "broken", reason: step.reason };
      // Signed by an admin of the list trusted here: evidence no server can make, whichever key it opens under. A removal
      // that takes the place of the removed admin's last list always comes under a new one (security review 2026-12-25,
      // eighth round).
      if (next.body.seq === s && (await rosterHash(next)) !== trust.h) return { state: "conflict" };
      const handover = this.handoverStep(cur, next);
      if (handover === "refused") return { state: "handover", admin: next.body.signer };
      if (handover === "changed") return { state: "broken", reason: HANDOVER_CHANGED };
      if (handover === "left_out") return { state: "broken", reason: SIGNER_LEFT_OUT };
      if (next.body.keyVersion > cur.body.keyVersion) {
        const still = new Set(next.body.members.map((m) => m.userId.toLowerCase()));
        for (const m of cur.body.members) if (!still.has(m.userId.toLowerCase())) this.left.set(m.userId.toLowerCase(), next.body.seq);
      }
      this.cur = next;
      this.steps.push(next);
      this.taken.push(next);
      this.commits.set(next.body.keyVersion, next.body.keyCommit);
    }
    // Another device of this account verified further than the lists served here reach: they are
    // unavailable for now (the team stays on what it trusts, and tries again), not a conflict.
    if (this.cur!.body.seq < s) return { state: "broken", reason: UNAVAILABLE };
    return { state: "trusted", roster: this.cur! };
  }

  private async findRoot(
    sorted: readonly RosterListDto[],
    keyFor: (v: number) => Promise<Uint8Array | null>,
    trust: TeamTrust,
    conflictIf: (v: number, key: Uint8Array) => Promise<RosterTrustResult>,
    floor: number,
  ): Promise<RosterTrustResult> {
    if (trust.s !== undefined && trust.h !== undefined) {
      const l = sorted.find((x) => x.seq === trust.s);
      if (!l) return { state: "broken", reason: UNAVAILABLE };
      const key = await keyFor(l.keyVersion);
      if (!key) return { state: "broken", reason: UNAVAILABLE };
      const list = await this.open(l, key);
      if (!list) return { state: "broken", reason: UNREADABLE };
      if ((await rosterHash(list)) !== trust.h) return conflictIf(l.keyVersion, key);
      this.rootAt(list, trust);
      return { state: "trusted", roster: list };
    }
    // The starting list (§5.4): the newest one that adds me, signed by the checked admin. One the account had verified
    // before this check, or an older one, added me the time before (security review 2026-12-23).
    for (let i = sorted.length - 1; i >= 0; i--) {
      const l = sorted[i]!;
      if (l.seq <= floor) break;
      const key = await keyFor(l.keyVersion);
      if (!key) continue;
      const list = await this.open(l, key);
      if (!list || list.body.signer !== trust.a || !list.body.members.some((m) => m.userId === this.me.userId)) continue;
      const p = sorted.find((x) => x.seq === l.seq - 1);
      const pKey = p ? await keyFor(p.keyVersion) : null;
      const prev = p && pKey ? await this.open(p, pKey) : null;
      const admin = (prev ?? list).body.members.find((m) => m.userId === trust.a);
      if (!admin || !(await keyHashIs(admin.signPublicKey, trust.k))) continue;
      const ok = await verifyStartingList(list, prev, key, {
        checkedAdmin: { userId: trust.a, signPublicKey: fromB64url(admin.signPublicKey) },
        me: this.me,
        mustAddMe: true,
      });
      if (!ok.ok) continue;
      this.rootAt(list, trust);
      return { state: "trusted", roster: list };
    }
    return { state: "waiting_check", admin: trust.a };
  }

  /**
   * A hand-over (design §4.4): `next`'s signer has another signing key in its own entry than in `cur`. The step
   * verifies under the old key, which whoever had the old account key holds too, so it is never taken on the list's
   * word ("refused": a check with the signer on the new key roots a list past it). Only this account's own hand-over
   * is taken, from a key it replaced (`ownFormer`) to the keys this device holds now, and only when it changes that
   * entry and nothing else ("changed" otherwise: the old key could put anything else in it). A signer who isn't in
   * their own list hands over to nobody ("left_out"): there is no key to check with them, so waiting for that closed the
   * team for good (security review 2026-12-25, seventh round). Null: no hand-over, or one that is taken.
   */
  private handoverStep(cur: SignedRoster, next: SignedRoster): "refused" | "changed" | "left_out" | null {
    if (!this.ownFormer) return null;
    const signer = next.body.signer;
    const before = canonicalKey(cur.body.members.find((m) => m.userId === signer)?.signPublicKey);
    const after = canonicalKey(next.body.members.find((m) => m.userId === signer)?.signPublicKey);
    if (before === after) return null;
    if (!next.body.members.some((m) => m.userId === signer)) return "left_out";
    if (signer !== this.me.userId || before === null || after === null || after !== canonicalKey(this.me.signPublicKey)) return "refused";
    if (![...this.ownFormer()].some((k) => canonicalKey(k) === before)) return "refused";
    return this.onlyOwnEntryChanged(cur, next) ? null : "changed";
  }

  /**
   * True when `next` is `cur` with only this user's own entry moved to this device's keys: the same key version and
   * commit, the same members and roles in the same order, every other entry unchanged, and this user's entry holding
   * this device's encryption key (its signing key is checked by the caller; `keySig` by `verifyRosterStep`). Entries
   * of `cur` under another spelling of an id don't count: `nextRoster` leaves them out.
   */
  private onlyOwnEntryChanged(cur: SignedRoster, next: SignedRoster): boolean {
    const a = cur.body;
    const b = next.body;
    if (a.keyVersion !== b.keyVersion || a.keyCommit !== b.keyCommit) return false;
    const before = a.members.filter((m) => rosterIdCanonical(m.userId));
    if (before.length !== b.members.length) return false;
    return before.every((x, i) => {
      const y = b.members[i]!;
      if (x.userId !== y.userId || x.role !== y.role) return false;
      if (x.userId !== this.me.userId) return x.publicKey === y.publicKey && x.signPublicKey === y.signPublicKey && x.keySig === y.keySig;
      const mine = canonicalKey(y.publicKey);
      return mine !== null && mine === canonicalKey(this.me.publicKey);
    });
  }

  private open(l: RosterListDto, key: Uint8Array): Promise<SignedRoster | null> {
    return openList(this.teamId, l, key);
  }
}

/** The entry of `userId` in `list`: never one under another spelling of the id, which someone else may have put there. */
export function listedEntry(list: SignedRoster | null | undefined, userId: string): RosterMember | undefined {
  const id = userId.toLowerCase();
  return list?.body.members.find((m) => m.userId === id);
}

/** The signed list `l` holds, opened with `key` (null: it doesn't open, isn't signed, or doesn't match `l`). */
export async function openList(teamId: string, l: RosterListDto, key: Uint8Array): Promise<SignedRoster | null> {
  const ref: TeamRef = { teamId, keyVersion: l.keyVersion };
  const list = await decryptAnyRoster(key, ref, l.rosterEnc).catch(() => null);
  if (!list || !("body" in list)) return null;
  const b = list.body;
  return b.seq === l.seq && b.keyVersion === l.keyVersion && b.teamId === teamId ? list : null;
}

/**
 * A b64url signing key in one spelling (null: none, or not b64url). Two strings can decode to the same 32 bytes,
 * so keys are compared this way, never as given.
 */
export function canonicalKey(k: string | undefined): string | null {
  if (k === undefined) return null;
  try {
    return toB64url(fromB64url(k));
  } catch {
    return null;
  }
}

async function keyHashIs(signPublicKey: string, k: string): Promise<boolean> {
  try {
    return (await signKeyHash(fromB64url(signPublicKey))) === k;
  } catch {
    return false;
  }
}

/**
 * The list after `current` with `members` (design §5.3), signed by `signer` under the team key `key` of
 * `ref` (the current one, or the next one for a rotation). Throws ROSTER_INVALID unless it passes
 * `verifyRosterStep` against `current` (e.g. the signer isn't an admin there, with this signing key). An entry under
 * another spelling of a user id, which a list from before that was refused may hold, isn't carried over; a new one is
 * refused, as whoever it names would get the team key without being in the list.
 */
export async function nextRoster(
  current: SignedRoster,
  members: RosterMember[],
  signer: { userId: string; keys: SignKeys },
  key: Uint8Array,
  ref: TeamRef,
): Promise<SignedRoster> {
  const dropped = new Set(current.body.members.flatMap((m) => (rosterIdCanonical(m.userId) ? [] : [m.userId])));
  const next = await signRoster(
    { teamId: ref.teamId, seq: current.body.seq + 1, keyVersion: ref.keyVersion, prevHash: await rosterHash(current), members: members.filter((m) => !dropped.has(m.userId)), signer: signer.userId },
    key,
    signer.keys,
  );
  const step = await verifyRosterStep(current, next, key);
  if (!step.ok) throw new VaultError(ROSTER_INVALID, `The team's member list can't be changed here (${step.reason})`);
  return next;
}
