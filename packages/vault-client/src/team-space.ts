import { ApiError, type TeamDto, type TeamKeyLinkDto } from "@vault/api-client";
import {
  VaultError,
  checkTeamKeyAnchor,
  teamKeyAnchor,
  decryptTeamName,
  fromB64url,
  verifyEncryptionKey,
  openTeamKey,
  rosterHash,
  sealTeamKey,
  signKeyHash,
  unwrapTeamKeyLink,
  verifyRosterStep,
  verifyStartingList,
  type SignedRoster,
  type TeamKeyAnchor,
  type TeamRef,
  type TeamTrust,
  type UserKeys,
} from "@vault/core";
import {
  HANDOVER_CHANGED,
  ROSTER_UNTRUSTED,
  RosterTrust,
  SIGNER_LEFT_OUT,
  UNAVAILABLE,
  UNREADABLE,
  canonicalKey,
  listedEntry,
  openList,
  type RosterListDto,
  type RosterTrustResult,
} from "./roster-trust.js";
import { looksLike } from "./shown-name.js";
import { spaceApi, teamCrypto, type SpaceApiSource, type SpaceCrypto } from "./space.js";
import type { CachedVault, DroppedRow, ForkMark, HandoverMark, ListLinks, NameMark, RenamedMark, VaultStorage } from "./storage.js";
import { Vault, VaultLockedError, type SyncError } from "./vault.js";

/** How many lists back from the trusted one are remembered (TeamSpace.links): more than an admin plausibly adds in a row. */
const MAX_LINKS = 100;

/**
 * What a team's list says wrong about this user's own keys. `list`: the one that raised it, when no check vouches for the
 * team's lists: only a list that follows from it can clear it.
 */
export type OwnEntryError = SyncError & { list?: { seq: number; h: string } };

/** True when the entry's own signing key vouches for its encryption key: the user's, before an account-key change. */
function ownFormerKey(entry: { publicKey: string; signPublicKey: string; keySig: string }, userId: string): boolean {
  try {
    return verifyEncryptionKey(fromB64url(entry.signPublicKey), userId, fromB64url(entry.publicKey), entry.keySig);
  } catch {
    return false;
  }
}

/**
 * Whose keys a member-list entry for this user holds: their current ones; ones they replaced (an encryption key vouched
 * for by their signing key, or by one in `former`: account-key new keypair design §3.3); or someone else's. Without a
 * signing key of their own to compare with (the server hides it, or has another one), the encryption key decides: such a
 * server could turn the warning off that way (security review 2026-12-26, eleventh round).
 */
function whoseEntry(
  entry: { publicKey: string; signPublicKey: string; keySig: string; userId: string },
  me: { publicKey: string; signPublicKey: string },
  former: ReadonlySet<string>,
): "current" | "replaced" | "other" {
  const sign = canonicalKey(entry.signPublicKey);
  const same = sign !== null && sign === canonicalKey(me.signPublicKey);
  if (same && canonicalKey(entry.publicKey) === canonicalKey(me.publicKey)) return "current";
  if (me.signPublicKey === "" && canonicalKey(entry.publicKey) === canonicalKey(me.publicKey)) return "current";
  const own = same || [...former].some((k) => sign !== null && canonicalKey(k) === sign);
  return own && ownFormerKey(entry, entry.userId) ? "replaced" : "other";
}

/** What TeamSpace.activate needs from its account. */
export type ActivateContext = {
  me: UserKeys;
  userId: string;
  api: SpaceApiSource;
  storage: VaultStorage;
  clock: () => Date;
  /** The team's key chain links above version `since`, oldest first. */
  keyLinks(teamId: string, since: number): Promise<TeamKeyLinkDto[]>;
  /** True while the team list the server just answered is applied: it can be reached. */
  serverAnswered?: boolean;
  /** False once the account was locked (or its keys replaced) since the activation started. */
  stillUnlocked(): boolean;
  /**
   * The team key anchor the account's space list holds for the team (a real one or a reset;
   * undefined: none). A first key is only taken if it matches a real one (spec §5.3), and the keys
   * this device holds are checked against it (§5.3, held keys).
   */
  anchor(teamId: string): TeamKeyAnchor | undefined;
  /**
   * True once the account's space list came from a server that has it (or the server has no lists
   * at all): until then the anchor is unknown, and a first key waits.
   */
  listKnown(): boolean;
  /** True while the team's anchors disagreed in a merge on this device (TEAM_ANCHOR_CONFLICT). */
  anchorConflict(teamId: string): boolean;
  /** Set while signed member lists are on (`signedRosters`): a team key is only taken from a trusted list. */
  signed?: SignedContext;
  /**
   * True while this device's view of the account isn't vouched for (SpaceListSync.unvouched: a fresh device no other
   * device has answered, fresh-device rollback design): a team with no key held here takes none, and stays closed.
   * Absent: never (a caller that doesn't vouch).
   */
  unvouched?(): boolean;
  /** True while it only trusts itself because the server said the account had nothing (SpaceListSync.selfVouched). */
  selfVouched?(): boolean;
  /**
   * For a personal vault whose key may be known to someone else since an account-key change (SpaceListSync.vaultRekey):
   * a key above version `v` is taken only when it is in `keys`. Its key links prove nothing, nor does a member list.
   */
  vaultRekey?(teamId: string): { v: number; keys: ReadonlySet<string> } | undefined;
  /** True while this device still has to finish removing `userId` from the team (VaultAccount.remove). */
  removing?(teamId: string, userId: string): boolean;
  /** What was held of the team before it was dropped from this device (CachedTeams.droppedCounts). */
  droppedCounts?(teamId: string): readonly [string, DroppedRow][] | undefined;
  /** The team's vault is open with them, and saved them. */
  countsTaken?(teamId: string): void;
};

/** SyncError code: no other device confirmed this device's view of the account yet; the team waits (closed). */
export const DEVICE_UNVOUCHED = "device_unvouched";
/** How long a team's new name is said. */
const RENAMED_SHOWN_MS = 7 * 86_400_000;
const DEVICE_UNVOUCHED_MESSAGE =
  "This device hasn't been confirmed by another of your devices yet. Open the vault on another device (or confirm you have none) to open this team here.";

/** What a team needs to trust its signed member lists (design §5.2–§5.5). */
export type SignedContext = {
  /** This user's own keys, as a list must hold them. */
  me: { userId: string; publicKey: string; signPublicKey: string };
  /** The team's signed lists above `since`, oldest first. */
  rosters(teamId: string, since: number): Promise<RosterListDto[]>;
  /** The account's check for the team (the space list's `trust`; undefined: none). */
  trust(teamId: string): TeamTrust | undefined;
  /** The newest list verified before the trust was replaced (SpaceListSync.teamListFloor): a new one starts above it. */
  listFloor?: (teamId: string) => number;
  /** True while a trust conflict is recorded for the team (TEAM_TRUST_CONFLICT). */
  conflict(teamId: string): boolean;
  /** Records a trust conflict for the team (against the check the space list holds now). */
  noteConflict(teamId: string): void;
  /** Drops the team's recorded trust conflict: a list this account signed reached its `s` here (R44). */
  clearConflict(teamId: string): void;
  /** The newest list now trusted here, to record in the space list (`trust.s`/`h`). */
  verified(teamId: string, roster: SignedRoster): Promise<void>;
  /** The account came in by an invite: no list it signed itself counts without a check (SpaceListSync.invited). */
  invited?: (teamId: string) => boolean;
  /** After every walk over the lists, however it ended; `since` gives the trusted list and those before it, back to a number. */
  walked?(teamId: string, since: (seq: number) => Promise<SignedRoster[]>): Promise<void>;
  /**
   * The account had no check for the team and this device rooted it on a list the account signed itself
   * (`selfRoot`): records `trust` in the space list. False when it can't (the list doesn't hold the team as a
   * known team yet); the device then stays rooted on that list in memory only, and tries again next time.
   */
  selfRooted(teamId: string, trust: TeamTrust): boolean;
  /**
   * The signing keys this account replaced (b64url, the space list's former keys). Set only while signing-key rotation
   * is on (`rotateSignKey`): then an admin's hand-over waits for a check (RosterTrust), and this user's own entry under
   * a former key isn't someone else's.
   */
  ownFormer?: () => ReadonlySet<string>;
  /** The same keys whether or not signing-key rotation is on: only to tell this user's own replaced keys from a swap. */
  replacedSignKeys?: () => ReadonlySet<string>;
  /** The team's key version at the account's last account-key change (0: none known), see SENT_TO_OLD_KEY. */
  versionAtKeyChange?: (teamId: string) => number;
  /** The newest version of the team's key someone else may know (SpaceListSync.teamKeyKnown), see TEAM_KEY_STILL_KNOWN. */
  keyKnown?: (teamId: string) => number;
  /** Records in the space list that the team's keys up to `version` went to keys this user replaced. */
  noteKeyKnown?: (teamId: string, version: number) => void;
};

/**
 * How this device trusts a team (TeamView.trustState). "unverifiable": the account's own check (or lists this
 * account signed) can't be connected to anything this device can open, and there is nobody else to check
 * with: a key held here stays usable, nothing new is taken (R37).
 */
export type TrustState = "trusted" | "waiting_check" | "conflict" | "unverifiable" | "legacy";

/** SyncError code: the server offered a team key this device can't trust; it was not taken. */
export const TEAM_KEY_UNTRUSTED = "team_key_untrusted";

/** The held-key check couldn't be made (links missing, unopenable or unreachable); see `heldVerdict`. */
const CANT_TELL = Symbol("cant-tell");
/**
 * The check time of a trust this account gave itself from a list it signed (`selfRoot`): the earliest there is. No one
 * checked anything then, so it never replaces a real check made on another device (the later check wins a merge), and
 * two devices that rooted themselves hold the same "check", compared by their place in the chain.
 */
export const SELF_ROOT_AT = "1970-01-01T00:00:00.000Z";
const COULDNT_CHECK_KEY = "This team's key couldn't be checked yet";
/**
 * Shown (TEAM_KEY_UNTRUSTED) on a team that stays open: its anchors disagreed in a merge here, and the
 * key held here matches the one that won (the first).
 */
export const OTHER_DEVICE_KEY = "Another of your devices trusts a different key for this team. Check that device.";
/** A held key that can't be checked, taken after the anchor was written: it gets no trust from that. */
const UNCHECKABLE_KEY = "This team's key couldn't be checked against the one your account trusts, and this device took it after that was set";
/**
 * SyncError code: the team's key doesn't match the anchor in the account's space list (the key the
 * user's account trusts): a first key was not taken, or the key this device holds is no longer trusted
 * (another anchor, a reset after it was taken, or anchors that disagree). The team stays closed.
 */
export const TEAM_KEY_ANCHOR_MISMATCH = "team_key_anchor_mismatch";

/** Said when a team's list holds this user with keys that aren't theirs (warnIfListedWithOtherKeys). */
export const LISTED_WITH_OTHER_KEYS =
  "This team's member list has a key for you that isn't yours: someone may be reading this team in your place. Tell an admin, so they remove you and invite you again.";
/** Said when a team got a new key after this user's account-key change, but its list still has their replaced keys. */
export const SENT_TO_OLD_KEY =
  "This team's new key was made for the account key you replaced, so someone who has your old key may be able to read this team. Don't save anything here until an admin has checked your new key with you.";
/**
 * Said to a member whose new keys an admin checked, while the team is still on a key that whoever had their old account
 * key may know. An admin's own device makes the new key itself, and says what stops it.
 */
export const TEAM_KEY_STILL_KNOWN =
  "This team still uses a key that someone who has your old account key may know. Don't save anything here until an admin has opened the vault, so that the team gets a new key.";
/**
 * SyncError code: the account's devices saw two histories of this team's member list (design §5.5): the
 * team is closed until a new check with an admin.
 */
export const TEAM_TRUST_CONFLICT = "team_trust_conflict";
const TRUST_CONFLICT_MESSAGE = "This team's member list doesn't match on your devices — check again with an admin";

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/**
 * One team as this device knows it: its metadata as last accepted, every sealed team key accepted
 * (per key version; persisted), the opened keys (memory only) and its Vault. Used by VaultAccount.
 *
 * The server can't be trusted with the team key, so a team list entry is only `offer`ed:
 * - a key version lower than the highest seen is refused (no rollback);
 * - a different sealed key for a version already held is refused (the cached one stays);
 * - a newer key is taken only once it is verified: walking the key chain links from the newest
 *   key held must give exactly the same key (done in `activate`, which has the private key). Until
 *   then the team stays on the key it has;
 * - the first key of a team on this device is checked against the anchor in the account's space
 *   list, directly or by walking the key chain down to it (team key anchors spec §5.3); without an
 *   anchor it is taken on trust (teams spec §6.4), but only once the list was received (until then
 *   the anchor is unknown). Either way it waits in `pending` for `activate`;
 * - the keys held are checked against every anchor the list later holds (directly, or walking the
 *   chain down to its version). A mismatch, a reset made after the key was taken, or anchors that
 *   disagree close the team on this device (`anchorMismatch`) until the anchor matches again or the
 *   user resets it.
 */
export class TeamSpace {
  dto: TeamDto;
  /** Every sealed team key accepted, per key version (persisted in CachedTeams). */
  readonly sealed: Map<number, string>;
  /** The opened team keys, per key version (memory only; wiped by lock and wipe). */
  readonly keys = new Map<number, Uint8Array>();
  /** A team list entry with a newer key version, waiting to be verified against the key chain. */
  pending: TeamDto | null = null;
  /**
   * Whether the server's latest entry says this device is outside the team IP allowlist. Taken from every offer, also
   * one whose newer key waits in `pending` (a key changed while outside the list leaves `dto` on the older one).
   */
  ipRestricted: boolean;
  /**
   * The team was dropped from this device before (VaultAccount's tombstones): no key is taken on
   * trust, and the team stays closed, until the user acknowledges it.
   */
  rejoin = false;
  vault: Vault | null = null;
  /** The key version the vault was last handed (null: not since it was opened or unlocked). */
  vaultVersion: number | null = null;
  name = "";
  /**
   * The last name of the team that showed something, as it was encrypted: what a new one is compared with. A name that is
   * blank, or that nobody can open, doesn't take its place (security audit 2026-12-28, fourteenth round). Persisted
   * (CachedTeams.names), and kept when the team is dropped.
   */
  named: NameMark | null = null;
  /** The name in `named`; null until it was opened. */
  private lastName: string | null = null;
  /**
   * The name before an admin gave the team another one: said for a while (TeamView.renamedFrom), as the new one can be that of
   * another team of the user (security audit 2026-12-28, thirteenth round). Persisted (CachedTeams.renamed), encrypted as it was.
   */
  renamed: RenamedMark | null = null;
  /** The name in `renamed`; null when there is none or it can't be opened. */
  formerName: string | null = null;
  /** Why the last key rotation, or opening or verifying the team key, failed; null after a success. */
  lastError: SyncError | null = null;
  /**
   * What the team's list says about this user's own keys, when that is wrong: apart from `lastError`, so nothing else that
   * goes wrong or right here hides it. Judged again after every walk that ends trusted (`checkOwnEntry`), and without a
   * check for the team by the newest list that opens (`warnIfListedWithOtherKeys`). Persisted (CachedTeams.ownEntryErrors):
   * a server that shows no lists after a restart would make it go otherwise (security review 2026-12-23).
   */
  ownEntryError: OwnEntryError | null = null;
  /**
   * The team's key doesn't match the account's anchor (TEAM_KEY_ANCHOR_MISMATCH): a first key offered
   * that was refused (cleared when a key is taken), or the key held here no longer trusted (cleared
   * once the anchor matches it again). The team stays closed.
   */
  anchorMismatch = false;
  /**
   * When this device took the team's first key, the root of the keys it holds (later keys follow
   * from it through the chain); null: unknown, before any reset. Persisted (CachedTeams.trustedAt).
   */
  trustedAt: string | null = null;
  /**
   * That key was taken while this device trusted itself because the server said the account had nothing (SpaceListSync.
   * selfVouched). Not told from the times: the clock can be put back in between. Persisted (CachedTeams.trustedAt).
   */
  takenOnTrust = false;
  /** How often the keys were dropped here (`forgetKeys`): what was started before that puts none back. */
  forgets = 0;
  /**
   * The real anchor the keys held were last found to match (`v:h`). Persisted (CachedTeams.checkedAnchor),
   * so a key verified against the anchor through links that are withheld later stays trusted.
   */
  checkedAnchor: string | null = null;
  /**
   * Seen with signed member lists on this device (signed lists on): it stays on the signed rules even when the
   * server stops naming a list, so an unchecked member can't be put back on the old ones (design §5.6.4).
   * Persisted (CachedTeams.signedTeams).
   */
  seenSigned = false;
  /** In a trust conflict against the account's own check: shown as "unverifiable", closed all the same (R44). */
  private selfConflict = false;
  /**
   * Closed: the walk stopped at an admin's hand-over (design §4.4) and waits for the user's check with them. The key
   * held here stays, but nothing is synced or written until a check roots a list past it (`settleHandover`): lists that
   * can't be fetched, or that end before the hand-over again, don't open it. Persisted (CachedTeams.handovers).
   * Its `own` is this user's signing key (canonical) in the newest list this device opened on that walk, null when there
   * is none or it doesn't list this user. Shown only (VaultAccount.teamsAwaitingReconfirm): nothing is trusted from it.
   */
  handover: HandoverMark | null = null;
  /**
   * The trusted list and the ones before it by their hashes, each vouched for by the next one's `prevHash`: how this device
   * recognises where another list branches off (`forkedFrom`). Persisted (CachedTeams.listLinks).
   */
  links: ListLinks | null = null;
  /**
   * Closed ("conflict"): an admin signed another list in the place of one trusted here, as a removal does with the last
   * lists of the admin it removes. Neither history is taken over the other until the user's next check. Persisted
   * (CachedTeams.forks).
   */
  fork: ForkMark | null = null;
  /** Who a member without a check is told to check with, and the newest list and key offer that was worked out from. */
  private partner: { of: string; admin: string } | null = null;
  /** Requests for the member lists in a row that broke off right after the server had answered. */
  private listsDropped = 0;
  /**
   * The lists after the trusted one were added by this user's own account, and the next can't be opened: made with a
   * stolen session (no app sends one). A signed key change replaces them (security review 2026-12-25, eighth round).
   */
  ownListBroken = false;
  /** Closed: no key held here and the device isn't vouched for yet (ActivateContext.unvouched). */
  private unvouched = false;
  /** The signed member list trusted here (signed lists on; memory only, rebuilt from the space list's `trust`). */
  roster: RosterTrust | null = null;
  /**
   * How this device trusts the team: "legacy" while it has no signed list (or signed lists are off),
   * "trusted" on a list it verified, "waiting_check" until the user's check with an admin roots one, and
   * "conflict" (closed) while the account's devices saw two histories.
   */
  trustState: TrustState = "legacy";
  /** The admin to check with (waiting_check, conflict), when known. */
  checkAdmin: string | undefined;
  /** Who signed the first list holding this user (memory only; see `startingSigner`). */
  private firstSigner: string | undefined;

  /**
   * The lowest key version this device takes for the team: the highest it held before it was dropped (removed, then
   * invited again). The sealed keys were wiped with it, so without this a server could hand a rejoined member an
   * older key, one a member removed since holds (seventh review).
   */
  floor = 0;

  constructor(dto: TeamDto, sealed: Map<number, string> = new Map(), floor = 0) {
    this.dto = dto;
    this.ipRestricted = dto.ipRestricted ?? false;
    this.sealed = sealed;
    this.floor = floor;
  }

  get id(): string {
    return this.dto.id;
  }

  get confirmed(): boolean {
    return this.dto.status === "confirmed";
  }

  /** The key version in use (0 while not confirmed). */
  get version(): number {
    return this.dto.keyVersion ?? 0;
  }

  /** The highest key version this device has accepted. */
  highestVersion(): number {
    return this.highest();
  }

  private highest(): number {
    return Math.max(this.confirmed ? this.version : 0, this.floor, ...this.sealed.keys());
  }

  /** The current key and its ref, if opened. */
  currentKey(): { key: Uint8Array; ref: TeamRef } | null {
    const key = this.keys.get(this.version);
    return key ? { key, ref: { teamId: this.id, keyVersion: this.version } } : null;
  }

  /** Keeps an opened key of version `v` (a duplicate is wiped). */
  addKey(v: number, key: Uint8Array): void {
    if (this.keys.has(v)) key.fill(0);
    else this.keys.set(v, key);
  }

  /**
   * Older keys that were walked down to, sealed to this user as the server's own copies are (`sealed`). Held in memory
   * only, they were gone after a lock or a restart. After an account-key change nothing else opens the rows held here, and
   * those may be the last good copies until a pull was compared with them (security audit 2026-12-28, fourteenth round).
   */
  private async sealedCopies(ctx: ActivateContext, keys: readonly [number, Uint8Array][]): Promise<[number, string][]> {
    const out: [number, string][] = [];
    for (const [v, key] of keys) {
      if (!this.sealed.has(v)) out.push([v, await sealTeamKey(key, ctx.me.publicKey, { teamId: this.id, keyVersion: v }, ctx.userId)]);
    }
    return out;
  }

  private untrusted(message: string, at: string): void {
    this.lastError = { code: TEAM_KEY_UNTRUSTED, message, at };
  }

  /**
   * The server's current entry for this team (see the class comment). Takes it as is when it adds
   * no key, records a newer key as `pending`, and refuses (lastError, nothing changes) a rollback or
   * a replaced sealed key.
   */
  offer(entry: TeamDto, at: string): void {
    // Admin notes the server left out this time (notesLeftOut): the ones held, under the same key, still count.
    const kept = entry.notesLeftOut && entry.keyVersion === this.dto.keyVersion ? this.dto.notesEnc : null;
    const { notesLeftOut: _, ...withNotes } = entry;
    const d: TeamDto = kept ? { ...withNotes, notesEnc: kept } : entry;
    this.ipRestricted = d.ipRestricted ?? false;
    if (d.status !== "confirmed") {
      this.dto = d;
      this.pending = null;
      return;
    }
    const v = d.keyVersion ?? 0;
    if (v < this.highest()) {
      this.pending = null;
      this.untrusted(`The server offered an older team key (version ${v}); the current one is kept`, at);
      return;
    }
    const held = this.sealed.get(v);
    if (held !== undefined) {
      this.pending = null;
      if (d.wrappedTeamKey && d.wrappedTeamKey !== held) {
        // Everything else in the entry is still taken: only the key is the server's to forge.
        this.dto = { ...d, wrappedTeamKey: held };
        this.untrusted(`The server offered a different team key for version ${v}; the one held is kept`, at);
        return;
      }
      this.dto = d;
      if (this.lastError?.code === TEAM_KEY_UNTRUSTED) this.lastError = null;
      return;
    }
    if (this.sealed.size === 0) {
      this.pending = null;
      if (this.rejoin) {
        // Dropped from this device before: its key is not taken until the user acknowledges it.
        this.dto = d;
        return;
      }
      // The first key of this team on this device: checked against the anchor (or, without one,
      // taken on trust) in `activate`, which has the private key.
      this.dto = d;
      this.pending = d.wrappedTeamKey ? d : null;
      return;
    }
    this.pending = d;
  }

  /**
   * Opens the sealed keys, verifies a pending newer key, and hands the vault the current one, with
   * the older ones as `previous` (opening the vault from its cache if needed). A no-op when the
   * vault already has it. Failures are recorded in `lastError`.
   */
  async activate(ctx: ActivateContext): Promise<void> {
    if (!this.confirmed || this.rejoin) return;
    if (this.version < Math.max(0, ...this.sealed.keys())) {
      // Never back to an older key than one already taken here: a removed member may still have it.
      this.closeVault();
      this.untrusted(`This team is listed with an older key (version ${this.version}) than the one held here`, ctx.clock().toISOString());
      return;
    }
    this.unvouched = this.sealed.size === 0 && (ctx.unvouched?.() ?? false);
    if (this.unvouched) {
      // A first key here would rest on whatever state the server chose to replay (an older space list, member list
      // and key): nothing is taken until the device is vouched for. A key held here only ever moves forward.
      this.closeVault();
      this.trustState = "unverifiable";
      this.checkAdmin = undefined;
      this.lastError = { code: DEVICE_UNVOUCHED, message: DEVICE_UNVOUCHED_MESSAGE, at: ctx.clock().toISOString() };
      return;
    }
    if (this.lastError?.code === DEVICE_UNVOUCHED) this.lastError = null;
    try {
      await this.openKeys(ctx);
      const trust = ctx.signed?.trust(this.id);
      const rekey = ctx.vaultRekey?.(this.id);
      // A recorded key of a personal vault is the account's own word: no member list (a server's) comes into it.
      if (ctx.signed && !(rekey && this.offeredVersion() > rekey.v) && (this.isSigned(trust) || this.unanchoredFirstKey(ctx))) {
        await this.syncRoster(ctx, ctx.signed);
        // Remembered only on evidence a server without the team key can't fake (R42): a check, a verified list,
        // or a served list that opened under a key held here (`rootWithoutCheck`).
        if (trust !== undefined || ctx.signed.trust(this.id) !== undefined || this.roster?.current()) this.seenSigned = true;
      } else {
        this.trustState = "legacy";
        // Without signed lists there is no check that could end it (and none was asked for).
        if (!ctx.signed) this.handover = null;
        await this.verifyPending(ctx);
      }
      await this.checkHeld(ctx);
      const version = this.version;
      const ref = { teamId: this.id, keyVersion: version };
      const key = this.keys.get(version);
      if (this.anchorMismatch || this.trustState === "conflict" || this.selfConflict || this.handover !== null || this.closedForCheck()) {
        // Closed on this device: nothing is synced or written under a key the account doesn't trust.
        this.closeVault();
        await this.openName(key, version, ctx.clock()).catch(() => void (this.name = ""));
        return;
      }
      if (!key) {
        // A first key that waits for the space list or its links: lastError says why, if anything.
        if (this.pending && this.sealed.size === 0) return;
        throw new VaultError("team_key", "The team key could not be opened");
      }
      if (!ctx.stillUnlocked()) return;
      if (!this.vault) {
        const dropped = ctx.droppedCounts?.(this.id);
        this.vault = await Vault.open({
          api: spaceApi(ctx.api, this.id),
          storage: ctx.storage,
          crypto: teamCrypto(key, ref),
          spaceId: this.id,
          userId: ctx.userId,
          now: ctx.clock,
          holdWrites: (v) => v <= (ctx.vaultRekey?.(this.id)?.v ?? 0),
          ...(dropped ? { dropped } : {}),
        });
        if (dropped) ctx.countsTaken?.(this.id);
        this.vaultVersion = version;
        if (!ctx.stillUnlocked()) {
          // Locked while the vault was opening: it must not stay unlocked.
          this.vault.lock();
          this.vaultVersion = null;
          return;
        }
        const previous = this.previousCryptos(version);
        if (previous.length > 0) await this.vault.unlock(teamCrypto(key, ref), { previous });
      } else if (this.vaultVersion !== version) {
        // Fresh cryptos every time: the vault wipes what it is given.
        await this.vault.unlock(teamCrypto(key, ref), { previous: this.previousCryptos(version) });
        this.vaultVersion = version;
      }
      await this.openName(key, version, ctx.clock());
      if (this.lastError?.code === "team_key") this.lastError = null;
    } catch (err) {
      if (err instanceof VaultLockedError) return;
      const at = ctx.clock().toISOString();
      this.lastError =
        err instanceof VaultError
          ? { code: err.code, message: err.message, at }
          : { code: "client_error", message: err instanceof Error ? err.message : String(err), at };
    }
  }

  /** Opens the team's name, and notes what it was when it is another one than this device showed before. */
  private async openName(key: Uint8Array | undefined, keyVersion: number, now: Date): Promise<void> {
    const enc = this.dto.nameEnc;
    const name = key && enc ? await decryptTeamName(key, { teamId: this.id, keyVersion }, enc) : "";
    if (key && enc) {
      const last = this.named && (this.lastName ?? (await this.nameIn(this.named)));
      if (this.named && last !== null && name !== last) {
        // The first name the user knew stays the one that is said, also after more changes.
        if (this.renamed === null) {
          this.renamed = { ...this.named, at: now.toISOString() };
          this.formerName = last;
        } else this.renamed = { ...this.renamed, at: now.toISOString() };
      }
      // The very first one is noted whatever it is: from one that shows nothing to the name of another team is a change too.
      if (looksLike(name) !== "" || this.named === null) {
        this.named = { nameEnc: enc, keyVersion };
        this.lastName = name;
      }
    }
    this.name = name;
    if (this.renamed === null) return;
    this.formerName ??= await this.nameIn(this.renamed);
    if (this.formerName === name || !(Date.parse(this.renamed.at) > now.getTime() - RENAMED_SHOWN_MS)) this.nameKnown();
  }

  /** The name in `mark`; null when it can't be opened here. */
  private async nameIn(mark: NameMark): Promise<string | null> {
    const key = this.keys.get(mark.keyVersion);
    return key ? decryptTeamName(key, { teamId: this.id, keyVersion: mark.keyVersion }, mark.nameEnc).catch(() => null) : null;
  }

  /** Nothing to say about the name (any more). */
  nameKnown(): void {
    this.renamed = null;
    this.formerName = null;
  }

  /** The name this device itself gave the team. */
  setName(name: string, nameEnc: string): void {
    this.dto = { ...this.dto, nameEnc };
    this.name = name;
    this.named = { nameEnc, keyVersion: this.version };
    this.lastName = name;
    this.nameKnown();
  }

  /**
   * Waiting for the user's check (or unverifiable) while the team moved on to a newer key (design §5.6.4): the
   * key held here is no longer the team's, and the new one waits, so the team is closed until then.
   */
  /** Closed on this device for a reason `activate` closes it on besides the anchor and a list conflict. */
  closedHere(): boolean {
    return this.selfConflict || this.handover !== null || this.unvouched || this.closedForCheck();
  }

  private closedForCheck(): boolean {
    const waiting = this.trustState === "waiting_check" || this.trustState === "unverifiable";
    return waiting && !!this.pending?.wrappedTeamKey && this.sealed.size > 0;
  }

  /**
   * A team with signed lists, for this account: the server lists one, or the account checked an admin for it,
   * or a list is trusted here. A server that stops listing one can't turn the team back to the old rules.
   * (VaultAccount decides signed or not for changes with this too, never from `trustState`.)
   */
  isSigned(trust: TeamTrust | undefined): boolean {
    return this.seenSigned || (this.dto.rosterSeq ?? null) !== null || trust !== undefined || this.roster?.current() != null;
  }

  /**
   * Signed lists on and no team key held here, with no real anchor to check a first key against: the old rules
   * would take the server's first key on trust (`trustFirst`). Whether a team is signed rests partly on the
   * server's word (`rosterSeq`, the space list), which a new device or a new member can't check, so such a team
   * goes the signed way and waits for a trusted list (design §2: no device trusts a team before its user checked).
   */
  private unanchoredFirstKey(ctx: ActivateContext): boolean {
    if (this.keys.size > 0) return false;
    const anchor = ctx.anchor(this.id);
    return !anchor || "reset" in anchor;
  }

  /**
   * Signed lists on (design §5.2–§5.5): brings the trusted list up to date when something may have changed
   * (no list yet, a newer key offered, the server's or the account's `seq` ahead of it), then takes a pending
   * key only when a trusted list commits to it (`keyCommit`); the key links only open the versions between.
   * A list that fails §5.2 is not taken (ROSTER_UNTRUSTED) and the team stays on the list it trusts; a
   * conflict closes it (TEAM_TRUST_CONFLICT); without a check (or a starting list yet) it waits, keeping any
   * key it holds. Fetch failures leave everything as it is (reported when a key waits).
   *
   * Self-root (R37): with no check stored, or the account's own check (`trust.a` is this user) that doesn't root
   * here, the earliest list holding this user that verifies under this device's own signing key roots the team
   * (only this account can make one), and without a check stored it is recorded as `{ a: me, k, s, h, at }`. So
   * a reply lost after `createTeam` or `signFirstList` doesn't lock the admin out. Under a stored check with an
   * `s`, the self-root is kept only when the walk from it ends trusted at or past `s`, through the list of that
   * `seq` with hash `h` (R41, `selfRootReaches`); otherwise no list is trusted here (signed changes refused) and
   * nothing is recorded as a conflict. When nothing roots and the one to check with would be this user, the
   * team is "unverifiable", never waiting for a check with oneself.
   */
  private async syncRoster(ctx: ActivateContext, sc: SignedContext): Promise<void> {
    const at = () => ctx.clock().toISOString();
    this.roster ??= new RosterTrust(this.id, sc.me, sc.ownFormer ?? null);
    this.selfConflict = false;
    let trust = sc.trust(this.id);
    const d = this.pending?.wrappedTeamKey ? this.pending : null;
    const derived = new Map<number, Uint8Array>();
    const keyFor = (v: number) => this.keyFor(ctx, v, d, derived);
    // The account's own check, or none: a list this account signed itself can root the team (R37).
    const mine = !trust || trust.a === ctx.userId;
    try {
      if (this.fork) {
        if (trust?.at === this.fork.at) return this.setForked(this.fork, at());
        this.fork = null;
      }
      if (sc.conflict(this.id)) {
        // Against the account's own check, a list it signed itself that reaches `s` clears it (R44).
        if (!(trust && mine && (await this.selfRootClears(ctx, sc, trust, keyFor)))) return this.trustConflict(trust, at(), ctx.userId);
        sc.clearConflict(this.id);
      }
      if (!trust) {
        const rooted = await this.rootWithoutCheck(ctx, sc, keyFor);
        if (!rooted) return;
        trust = rooted;
      }
      await this.walkRoster(ctx, sc, trust, d, derived, keyFor, mine);
    } finally {
      for (const k of derived.values()) k.fill(0);
      this.settleHandover(ctx.userId, sc.trust(this.id));
    }
  }

  /**
   * After a walk: a team closed at a hand-over stays closed and waiting for that admin, whatever the walk ended on, until
   * a list at or past the hand-over is trusted here or the account made another check since (here or on another device).
   */
  private settleHandover(me: string, trust: TeamTrust | undefined): void {
    const h = this.handover;
    if (!h) return;
    if ((this.roster?.current()?.body.seq ?? 0) >= h.seq || (trust !== undefined && trust.at !== h.at)) {
      this.handover = null;
      return;
    }
    if (this.trustState !== "conflict" && !this.selfConflict) this.setWaiting(h.with ?? h.admin, me);
  }

  /**
   * Who this user checks with again on the team's `newest` list, which the check roots the team on: `waitsFor` (the admin
   * whose hand-over closed the team, or the one checked before), else the signer of the first list with this user, else
   * the signer of `newest`; the first of them that is still an admin in it. One rule for the name shown, the check itself
   * and the members the admin's app offers it for (VaultAccount.membersAwaitingMyCheck): they each had their own, so a
   * member was sent to an admin whose app didn't offer the check (security review 2026-12-25, seventh round). The code is
   * tied to `newest` by its hash, so whoever it is vouches for that very list.
   */
  async checkPartner(ctx: ActivateContext, newest: SignedRoster, waitsFor: string | undefined): Promise<string> {
    const isAdmin = (u: string | undefined): u is string =>
      u !== undefined && u !== ctx.userId && newest.body.members.some((m) => m.userId === u && m.role === "admin");
    if (isAdmin(waitsFor)) return waitsFor;
    const first = ctx.signed ? await this.startingSigner(ctx, ctx.signed) : undefined;
    return isAdmin(first) ? first : newest.body.signer;
  }

  /**
   * True when `admin` signed every list of `lists` from `seq` on that opens here. One that doesn't open under its key is
   * theirs or another admin's, which only the server can tell: it refuses a key change in the place of a list by someone who
   * stays. Counted as someone else's, one unreadable list kept its admin from ever being removed (security review
   * 2026-12-25, eighth round).
   */
  private async allSignedBy(admin: string, lists: readonly RosterListDto[], seq: number, keyFor: (v: number) => Promise<Uint8Array | null>): Promise<boolean> {
    for (const l of lists) {
      if (l.seq < seq) continue;
      const key = await keyFor(l.keyVersion);
      if (!key) return false;
      const list = await openList(this.id, l, key);
      if (list && list.body.signer !== admin) return false;
    }
    return true;
  }

  /** Closed at another history an admin signed (`fork`). */
  private setForked(fork: ForkMark, at: string): void {
    this.trustState = "conflict";
    this.checkAdmin = fork.with;
    if (this.lastError?.code !== TEAM_TRUST_CONFLICT) this.lastError = { code: TEAM_TRUST_CONFLICT, message: TRUST_CONFLICT_MESSAGE, at };
  }

  /** Keeps where the trusted list came from (`links`), as far back as `lists` and what was kept before show it. */
  private async keepLinks(trust: TeamTrust, lists: readonly RosterListDto[], keyFor: (v: number) => Promise<Uint8Array | null>): Promise<void> {
    const now = this.roster?.current();
    if (!now) return;
    const { seq, prevHash, signer } = now.body;
    const hash = await rosterHash(now);
    const old = this.links?.at === trust.at ? this.links : null;
    if (old?.seq === seq && old.lists[0]?.h === hash) return;
    const links: ListLinks["lists"] = [{ h: hash, by: signer }];
    for (let k = seq - 1, h = prevHash; h !== null && k > 0 && links.length < MAX_LINKS; k--) {
      const i = old ? old.seq - k : -1;
      if (i >= 0 && old!.lists[i]?.h === h) {
        links.push(...old!.lists.slice(i, i + MAX_LINKS - links.length));
        break;
      }
      const l = lists.find((x) => x.seq === k);
      const key = l && (await keyFor(l.keyVersion));
      const list = l && key ? await openList(this.id, l, key) : null;
      if (!list || (await rosterHash(list)) !== h) {
        links.push({ h });
        break;
      }
      links.push({ h, by: list.body.signer });
      h = list.body.prevHash;
    }
    this.links = { at: trust.at, seq, lists: links };
  }

  /** `keepLinks` for a list just rooted by a check, from the `lists` it was made on (VaultAccount.checkAgain). */
  async linksFrom(ctx: ActivateContext, trust: TeamTrust, lists: readonly RosterListDto[]): Promise<void> {
    const d = this.pending?.wrappedTeamKey ? this.pending : null;
    const derived = new Map<number, Uint8Array>();
    try {
      await this.keepLinks(trust, lists, (v) => this.keyFor(ctx, v, d, derived).catch(() => null));
    } finally {
      for (const k of derived.values()) k.fill(0);
    }
  }

  /**
   * Whether the server has another list than one trusted here, signed by an admin of the list both come from: the mark to
   * close the team with, else null. The server lets a removal take the place of the removed admin's last lists, and a device
   * that had taken those stayed on the old team key for good, without a word (security review 2026-12-25, eighth round).
   * Only a list that opens and is a valid step from one this device knows by its hash (`links`) counts, which nobody can
   * make without an admin's signing key: junk, or a list that follows from nothing, closes no team (R43, R44). And only one
   * that changes the team key and leaves out who signed the list it replaces, as the server lets nothing else take its place:
   * a list a removed admin still signs can't take the place of the one that removed them.
   */
  private async forkedFrom(
    ctx: ActivateContext,
    sc: SignedContext,
    trust: TeamTrust,
    keyFor: (v: number) => Promise<Uint8Array | null>,
  ): Promise<ForkMark | null> {
    const links = this.links;
    if (!links || links.at !== trust.at) return null;
    const lists = await sc.rosters(this.id, Math.max(0, links.seq - links.lists.length)).catch(() => null);
    if (!ctx.stillUnlocked()) throw new VaultLockedError();
    let before: SignedRoster | null = null;
    for (const l of [...(lists ?? [])].sort((x, y) => x.seq - y.seq)) {
      const trusted = links.lists[links.seq - l.seq];
      if (trusted === undefined) continue;
      const key = await keyFor(l.keyVersion);
      const list = key ? await openList(this.id, l, key) : null;
      if (!list) return null;
      if ((await rosterHash(list)) === trusted.h) {
        before = list;
        continue;
      }
      if (!before || trusted.by === undefined || listedEntry(list, trusted.by) || list.body.keyVersion === before.body.keyVersion) return null;
      if (!(await verifyRosterStep(before, list, key!)).ok) return null;
      const newest = await this.openListOf(ctx, lists!, "newest");
      newest?.key.fill(0);
      const admin = await this.checkPartner(ctx, newest?.list ?? list, trust.a);
      return { seq: l.seq, at: trust.at, ...(admin === ctx.userId ? {} : { with: admin }) };
    }
    return null;
  }

  /**
   * No check for the team yet. A list this account signed itself roots it (`selfRoot`): the trust it gives is
   * recorded (`selfRooted`, at SELF_ROOT_AT) and returned. Else (design §5.6.3–§5.6.4, a member of a team switched over): a key
   * held here stays usable, nothing new is taken, and the admin to check with signed the first list that holds
   * this user, or, once that one is no admin any more, the newest (`checkPartner`; named here only to be shown, the
   * check itself verifies the lists). When that admin would be this
   * user, there is nobody to check with: "unverifiable". Returns undefined when the team isn't rooted.
   */
  private async rootWithoutCheck(
    ctx: ActivateContext,
    sc: SignedContext,
    keyFor: (v: number) => Promise<Uint8Array | null>,
  ): Promise<TeamTrust | undefined> {
    const rt = this.roster!;
    let lists: RosterListDto[] | null = null;
    // Once the first list holding this user is known to be someone else's, no list of its own comes before it. A warning
    // about the user's own entry is looked at again every time: an admin may have put it right.
    if (this.firstSigner === undefined || this.firstSigner === ctx.userId || this.ownEntryError !== null) {
      try {
        lists = await sc.rosters(this.id, 0);
      } catch {
        lists = null; // Offline or refused: tried again on the next activation.
      }
      if (!ctx.stillUnlocked()) throw new VaultLockedError();
      if (lists && (await this.opensUnderHeldKey(lists))) this.seenSigned = true;
      if (lists) await this.warnIfListedWithOtherKeys(lists, sc.me, sc.replacedSignKeys?.() ?? new Set(), ctx.clock().toISOString());
      const self = lists && !sc.invited?.(this.id) ? await this.selfRoot(ctx, sc, lists, keyFor) : null;
      if (self) {
        const trust: TeamTrust = { a: ctx.userId, k: self.k, s: self.list.body.seq, h: await rosterHash(self.list), at: SELF_ROOT_AT };
        sc.selfRooted(this.id, trust);
        rt.rootAt(self.list, trust);
        return trust;
      }
    }
    rt.clear();
    const signer = await this.startingSigner(ctx, sc, lists);
    this.setWaiting(await this.firstPartner(ctx, sc, signer, lists), ctx.userId);
    return undefined;
  }

  /**
   * `checkPartner` for a member who never checked, whose first list `signer` signed: a member whose first admin was gone
   * was sent to them all the same, while the app of the admin who is left offered the check (security review 2026-12-25,
   * eighth round). Worked out again when the server names a newer list; `signer` while that can't be read.
   */
  private async firstPartner(ctx: ActivateContext, sc: SignedContext, signer: string | undefined, fetched: RosterListDto[] | null): Promise<string | undefined> {
    if (signer === undefined || (signer === ctx.userId && !sc.invited?.(this.id))) return signer;
    const of = `${this.dto.rosterSeq ?? 0}:${this.pending?.keyVersion ?? 0}`;
    if (this.partner?.of === of) return this.partner.admin;
    const lists = fetched ?? (await sc.rosters(this.id, 0).catch(() => null));
    if (!ctx.stillUnlocked()) throw new VaultLockedError();
    const newest = lists && (await this.openListOf(ctx, lists, "newest"));
    if (!newest) return signer;
    newest.key.fill(0);
    const admin = await this.checkPartner(ctx, newest.list, signer);
    if (admin === ctx.userId) return signer;
    this.partner = { of, admin };
    return admin;
  }

  /**
   * A list under a team key held here that lists this user with keys that aren't theirs: someone swapped their key
   * (before the team's lists were signed, the server could), and whoever holds it gets the team's keys. The user is
   * told to tell an admin; this device never trusts such a list (verifyStartingList: not_me). An entry under a signing
   * key this account replaced (`former`), with the encryption key that key vouched for, is the user's own from before
   * an account-key change, not a swap.
   *
   * The newest such list that holds this user decides, and without one the warning stays as it is (`ownEntryError`,
   * which a sync doesn't clear): the server can't make it go away by showing nothing (security review 2026-12-23). Nor by
   * showing an older list, or a made-up one (whoever has the team key can encrypt one): only a list that follows, step by
   * signed step, from the one that raised the warning clears it.
   */
  private async warnIfListedWithOtherKeys(
    lists: readonly RosterListDto[],
    me: { userId: string; publicKey: string; signPublicKey: string },
    former: ReadonlySet<string>,
    at: string,
  ): Promise<void> {
    for (const l of [...lists].sort((x, y) => y.seq - x.seq)) {
      const key = this.keys.get(l.keyVersion);
      const list = key ? await openList(this.id, l, key) : null;
      const mine = listedEntry(list, me.userId);
      if (!mine) continue;
      if (whoseEntry(mine, me, former) === "other") {
        if (this.ownEntryError?.message !== LISTED_WITH_OTHER_KEYS) {
          this.ownEntryError = { code: TEAM_KEY_UNTRUSTED, message: LISTED_WITH_OTHER_KEYS, at, list: { seq: l.seq, h: await rosterHash(list!) } };
        }
      } else if (this.ownEntryError && (await this.followsFrom(this.ownEntryError.list, list!, lists))) {
        this.ownEntryError = null;
      }
      return;
    }
  }

  /** True when `list` is reached from `from` through `lists`, every step signed by an admin of the list before it. */
  private async followsFrom(from: { seq: number; h: string } | undefined, list: SignedRoster, lists: readonly RosterListDto[]): Promise<boolean> {
    if (!from) return false;
    let cur = list;
    while (cur.body.seq > from.seq) {
      const before = await this.stepBefore(cur, lists, (v) => this.keys.get(v));
      if (!before) return false;
      cur = before;
    }
    return cur.body.seq === from.seq && (await rosterHash(cur)) === from.h;
  }

  /** The list in `lists` just before `cur`, when `cur` is a valid step from it; null otherwise. */
  private async stepBefore(
    cur: SignedRoster,
    lists: readonly RosterListDto[],
    keyFor: (v: number) => Uint8Array | null | undefined | Promise<Uint8Array | null | undefined>,
  ): Promise<SignedRoster | null> {
    const l = lists.find((x) => x.seq === cur.body.seq - 1);
    const key = l && (await keyFor(l.keyVersion));
    const curKey = await keyFor(cur.body.keyVersion);
    const before = l && key ? await openList(this.id, l, key) : null;
    return before && curKey && (await verifyRosterStep(before, cur, curKey)).ok ? before : null;
  }

  /**
   * True when `lists` show that this user was put on the team above `floor`: a list that adds them, from which the newest
   * list that opens follows. A user who was on the team before has older lists that hold them too, and an honest admin
   * signed those as well (security review 2026-12-23).
   */
  async addedAbove(ctx: ActivateContext, lists: readonly RosterListDto[], floor: number): Promise<boolean> {
    const newest = await this.openListOf(ctx, lists, "newest");
    if (!newest) return false;
    newest.key.fill(0);
    const d = this.pending?.wrappedTeamKey ? this.pending : null;
    const derived = new Map<number, Uint8Array>();
    const holdsMe = (l: SignedRoster) => l.body.members.some((m) => m.userId === ctx.userId);
    try {
      let cur = newest.list;
      while (cur.body.seq > floor) {
        const before = await this.stepBefore(cur, lists, (v) => this.keyFor(ctx, v, d, derived).catch(() => null));
        if (!before) return false;
        if (holdsMe(cur) && !holdsMe(before)) return true;
        cur = before;
      }
      return false;
    } finally {
      for (const k of derived.values()) k.fill(0);
    }
  }

  /** True when `list` holds this user's replaced keys on a team key made since the change; that version is recorded (see checkOwnEntry). */
  private sentToOldKey(sc: SignedContext, list: SignedRoster): boolean {
    const mine = listedEntry(list, sc.me.userId);
    const before = sc.versionAtKeyChange?.(this.id) ?? 0;
    const version = list.body.keyVersion;
    if (!mine || before === 0 || version <= before) return false;
    if (whoseEntry(mine, sc.me, sc.replacedSignKeys?.() ?? new Set()) !== "replaced") return false;
    sc.noteKeyKnown?.(this.id, version);
    return true;
  }

  /**
   * This user's own entry in the list `now` that this device trusts. A walk accepts any change an admin signed, so
   * whether that entry still holds this user's keys is checked here. False when it holds someone else's: an admin put
   * them there, and whoever has them gets every new team key in this user's place, also after that admin was removed. The
   * user is told, and nothing new is taken. An entry with keys this user replaced is normal until an admin checked the
   * new ones, unless the team got a newer key since the change: an admin's device that saw the new keys would have
   * stopped, so the server kept serving it the old ones, and that team key went to those (SENT_TO_OLD_KEY). That
   * version is recorded: once an admin checked the new keys the team is still on it, until it gets the next one
   * (TEAM_KEY_STILL_KNOWN; security review 2026-12-23).
   */
  private checkOwnEntry(sc: SignedContext, now: SignedRoster, at: string): boolean {
    const mine = listedEntry(now, sc.me.userId);
    const whose = mine ? whoseEntry(mine, sc.me, sc.replacedSignKeys?.() ?? new Set()) : "current";
    const version = now.body.keyVersion;
    const sentToOld = this.sentToOldKey(sc, now);
    const stillKnown = whose === "current" && mine?.role === "member" && version <= (sc.keyKnown?.(this.id) ?? 0);
    const message = whose === "other" ? LISTED_WITH_OTHER_KEYS : sentToOld ? SENT_TO_OLD_KEY : stillKnown ? TEAM_KEY_STILL_KNOWN : null;
    if (message === null) this.ownEntryError = null;
    else if (this.ownEntryError?.message !== message) this.ownEntryError = { code: TEAM_KEY_UNTRUSTED, message, at };
    return whose !== "other";
  }

  /** True when one of `lists` opens under a team key this device holds (not one only offered or derived). */
  private async opensUnderHeldKey(lists: readonly RosterListDto[]): Promise<boolean> {
    for (const l of lists) {
      const key = this.keys.get(l.keyVersion);
      if (key && (await openList(this.id, l, key))) return true;
    }
    return false;
  }

  /**
   * A recorded conflict against the account's own check: true (rooted here) when a list this account signed
   * itself roots the team and the walk from it reaches the check's `s` (`selfRootReaches`).
   */
  private async selfRootClears(
    ctx: ActivateContext,
    sc: SignedContext,
    trust: TeamTrust,
    keyFor: (v: number) => Promise<Uint8Array | null>,
  ): Promise<boolean> {
    const rt = this.roster!;
    let lists: RosterListDto[];
    try {
      lists = await sc.rosters(this.id, 0);
    } catch {
      return false; // Offline or refused: tried again on the next activation.
    }
    if (!ctx.stillUnlocked()) throw new VaultLockedError();
    const self = await this.selfRoot(ctx, sc, lists, keyFor);
    if (!self) return false;
    rt.rootAt(self.list, trust);
    if (await this.selfRootReaches(self.list, await rt.adopt(lists, keyFor, trust, this.held, sc.listFloor?.(this.id)), trust)) return true;
    rt.clear();
    return false;
  }

  /** True when `key` is the team key of version `v` held here (not one only offered or derived from it). */
  private readonly held = (v: number, key: Uint8Array): boolean => this.keys.get(v) === key;

  /** "waiting_check" with `admin`, or "unverifiable" when that is this user (never a check with oneself). */
  private setWaiting(admin: string | undefined, me: string): void {
    if (admin !== undefined && admin === me) {
      this.trustState = "unverifiable";
      this.checkAdmin = undefined;
    } else {
      this.trustState = "waiting_check";
      this.checkAdmin = admin;
    }
  }

  /**
   * The earliest of `lists` that holds this user and verifies as signed by this user's own signing key (the one
   * this device opened; only this account can make such a list), as `verifyStartingList` with this user as the
   * checked admin: listed as an admin with that key, the signature, `keyCommit`, everyone's `keySig`, and this
   * user's own keys. Null when there is none (or no signing key here).
   */
  private async selfRoot(
    ctx: ActivateContext,
    sc: SignedContext,
    lists: readonly RosterListDto[],
    keyFor: (v: number) => Promise<Uint8Array | null>,
  ): Promise<{ list: SignedRoster; k: string } | null> {
    let mine: Uint8Array;
    try {
      mine = fromB64url(sc.me.signPublicKey);
    } catch {
      return null;
    }
    if (mine.length === 0) return null;
    for (const l of [...lists].sort((x, y) => x.seq - y.seq)) {
      const key = await keyFor(l.keyVersion).catch(() => null);
      if (!ctx.stillUnlocked()) throw new VaultLockedError();
      if (!key) continue;
      const list = await openList(this.id, l, key);
      if (!list || list.body.signer !== ctx.userId || !list.body.members.some((m) => m.userId === ctx.userId)) continue;
      const ok = await verifyStartingList(list, null, key, { checkedAdmin: { userId: ctx.userId, signPublicKey: mine }, me: sc.me, mustAddMe: false });
      if (ok.ok) return { list, k: await signKeyHash(mine) };
    }
    return null;
  }

  /**
   * A self-root under a stored check is kept only when the walk from it ends `trusted` at or past the check's
   * `s`, through the list of that `seq` with hash `h` (R41). Otherwise the server could withhold or garble the
   * list at `s` and have this device trust an older list (a rolled-back change), or, from a list below `s`,
   * record a conflict that closes the team until a check with oneself. Such a walk never reports a conflict.
   */
  private async selfRootReaches(root: SignedRoster, walked: RosterTrustResult, trust: TeamTrust): Promise<boolean> {
    if (walked.state !== "trusted") return false;
    if (trust.s === undefined) return true;
    if (root.body.seq > trust.s || walked.roster.body.seq < trust.s) return false;
    // Passing `s` on the walk compares its hash (`adopt`: another one is a conflict); rooting on it doesn't.
    return root.body.seq < trust.s || (await rosterHash(root)) === trust.h;
  }

  /** `syncRoster` once the team has a check (or rooted on a list of its own): see there. */
  private async walkRoster(
    ctx: ActivateContext,
    sc: SignedContext,
    trust: TeamTrust,
    d: TeamDto | null,
    derived: Map<number, Uint8Array>,
    keyFor: (v: number) => Promise<Uint8Array | null>,
    mine: boolean,
  ): Promise<void> {
    const at = () => ctx.clock().toISOString();
    const rt = this.roster!;
    const cur = rt.rootedOn(trust) ? rt.current() : null;
    const need = !cur || d !== null || (this.dto.rosterSeq ?? 0) > cur.body.seq || (trust.s ?? 0) > cur.body.seq;
    if (need) {
      let result;
      let lists: RosterListDto[];
      try {
        lists = await sc.rosters(this.id, cur ? cur.body.seq : 0);
        this.listsDropped = 0;
        if (!ctx.stillUnlocked()) throw new VaultLockedError();
        result = await rt.adopt(lists, keyFor, trust, this.held, sc.listFloor?.(this.id));
        if (mine && !rt.current() && (result.state === "broken" || result.state === "waiting_check")) {
          // The account's own check doesn't root here: a list it signed itself still can (R37), but only when
          // the walk from it reaches what the account verified (R41).
          const self = await this.selfRoot(ctx, sc, lists, keyFor);
          if (self) {
            rt.rootAt(self.list, trust);
            const walked = await rt.adopt(lists, keyFor, trust, this.held, sc.listFloor?.(this.id));
            if (await this.selfRootReaches(self.list, walked, trust)) result = walked;
            else rt.clear();
          }
        }
      } catch (err) {
        if (err instanceof VaultLockedError) throw err;
        // Offline or refused: the team stays as it is, and the next activation tries again.
        if (!rt.current()) {
          this.trustState = this.keys.size > 0 ? "trusted" : "waiting_check";
          if (this.checkAdmin === ctx.userId) this.checkAdmin = undefined;
        }
        const code = err instanceof ApiError || err instanceof VaultError ? err.code : "client_error";
        // A broken connection right after the server answered can be chance once, not twice in a row (security review
        // 2026-12-23, third round): only this request has to be dropped to keep the lists from being checked.
        if (code === "network" && ctx.serverAnswered) this.listsDropped++;
        if (!rt.current() && (code !== "network" || this.listsDropped >= 2)) {
          // After a restart nothing is checked until a list is read: a server that refuses them all doesn't get to do so
          // unseen (security review 2026-12-23).
          const message = `This team's member lists can't be checked now (${code}); they are asked for again on the next sync`;
          this.lastError = { code: ROSTER_UNTRUSTED, message, at: at() };
        } else if (d) {
          this.lastError = { code, message: err instanceof Error ? err.message : String(err), at: at() };
        }
        return;
      }
      if (!ctx.stillUnlocked()) throw new VaultLockedError();
      await sc.walked?.(this.id, (seq) => this.listsBefore(ctx, lists, seq));
      await this.keepLinks(trust, lists, keyFor);
      // Nothing here follows from what is trusted, or commits to the key offered: another list may have taken its place.
      const stuck =
        result.state === "broken"
          ? result.reason !== UNREADABLE && result.reason !== SIGNER_LEFT_OUT && result.reason !== HANDOVER_CHANGED
          : result.state === "trusted" && d !== null && rt.commitFor(d.keyVersion ?? 0) === undefined;
      if (stuck) this.fork = await this.forkedFrom(ctx, sc, trust, keyFor);
      const seq = rt.current()?.body.seq ?? null;
      const after = seq === null ? [] : lists.filter((l) => l.seq > seq);
      // Not below the list the account verified on another device: then this one is behind, or the server garbles a real
      // list, and a key change from here could bring back someone removed since.
      this.ownListBroken =
        result.state === "broken" && result.reason === UNREADABLE && seq !== null && seq >= (trust.s ?? 0) && after.length > 0 && after.every((l) => l.mine === true);
      // However the walk ended, and also a list that isn't the newest any more: the team's key of that time went to the
      // keys it held.
      for (const l of rt.lastTaken()) this.sentToOldKey(sc, l);
      if (this.fork) return this.setForked(this.fork, at());
      if (result.state === "conflict") {
        sc.noteConflict(this.id);
        this.trustConflict(trust, at(), ctx.userId);
        const newest = this.selfConflict ? null : await this.openListOf(ctx, lists, "newest");
        newest?.key.fill(0);
        if (newest) this.checkAdmin = await this.checkPartner(ctx, newest.list, trust.a);
        return;
      }
      if (result.state === "waiting_check") {
        this.setWaiting(mine ? ctx.userId : result.admin, ctx.userId);
        return;
      }
      if (result.state === "handover") {
        // The re-check path (`checkWithAdmin`): the user checks the admin's new key, which roots the newest list.
        const mark: HandoverMark = { admin: result.admin, seq: rt.current()!.body.seq + 1, at: trust.at, own: null };
        // With a newer team key offered, no key change can follow from the list trusted here any more.
        const replaceable = !d && (await this.allSignedBy(mark.admin, lists, mark.seq, keyFor));
        this.handover = mark;
        this.setWaiting(result.admin, ctx.userId);
        // When this user's own key changed too, the newest list may still name the key it replaced: then the admin
        // has to re-confirm this user before the check can pass (VaultAccount.teamsAwaitingReconfirm).
        const newest = await this.openListOf(ctx, lists, "newest");
        newest?.key.fill(0);
        const checkWith = newest ? await this.checkPartner(ctx, newest.list, mark.admin) : mark.admin;
        if (!ctx.stillUnlocked()) throw new VaultLockedError();
        if (!replaceable || !ctx.removing?.(this.id, mark.admin)) {
          const own = listedEntry(newest?.list, ctx.userId);
          this.handover = {
            ...mark,
            own: canonicalKey(own?.signPublicKey),
            ...(checkWith === mark.admin ? {} : { with: checkWith }),
            ...(replaceable ? { replaceable: true as const } : {}),
          };
          this.setWaiting(checkWith, ctx.userId);
          return;
        }
        // This user is removing them, so their word on their own key doesn't matter: the team goes on from the list
        // trusted here, which the key change without them builds on. Waiting for a check with them instead let any admin
        // keep the others from ever removing them (security review 2026-12-25, seventh round).
        this.handover = null;
      }
      if (result.state === "broken") {
        const message =
          result.reason === UNAVAILABLE
            ? `A member list for this team isn't available yet (${UNAVAILABLE}); it is tried again on the next sync`
            : `A member list for this team was refused (${result.reason}); it was not taken`;
        this.lastError = { code: ROSTER_UNTRUSTED, message, at: at() };
        if (!rt.current()) {
          // Nothing rooted yet (after a reload): as when offline, held keys stay usable; nothing new is taken.
          // With nothing held, the account's own check can't be connected to anything here: unverifiable.
          if (this.keys.size > 0) {
            this.trustState = "trusted";
            this.checkAdmin = undefined;
          } else this.setWaiting(trust.a, ctx.userId);
          return;
        }
      } else if (this.lastError?.code === ROSTER_UNTRUSTED || this.lastError?.code === TEAM_TRUST_CONFLICT) {
        this.lastError = null;
      }
    }
    const now = rt.current();
    if (!now) {
      this.setWaiting(trust.a, ctx.userId);
      return;
    }
    this.trustState = "trusted";
    this.checkAdmin = undefined;
    if (this.lastError?.code === TEAM_TRUST_CONFLICT) this.lastError = null;
    await sc.verified(this.id, now);
    if (!this.checkOwnEntry(sc, now, at())) {
      this.pending = null;
      return;
    }
    if (d) await this.takeCovered(ctx, d, derived);
  }

  /**
   * Closes the team for a trust conflict. Against the account's own check (`trust.a` is this user) it is shown
   * as "unverifiable": nobody to check with, never a check with oneself (R44); closed all the same.
   */
  private trustConflict(trust: TeamTrust | undefined, at: string, me: string): void {
    if (trust?.a === me) {
      this.trustState = "unverifiable";
      this.checkAdmin = undefined;
      this.selfConflict = true;
    } else {
      this.trustState = "conflict";
      this.checkAdmin = trust?.a;
    }
    if (this.lastError?.code !== TEAM_TRUST_CONFLICT) this.lastError = { code: TEAM_TRUST_CONFLICT, message: TRUST_CONFLICT_MESSAGE, at };
  }

  /**
   * The team key of version `v` to open a list with: one held, or one derived from the offered key `d`
   * (opened, then walked down the key links); kept in `derived`, not trusted until a list commits to it.
   * Null when there is none.
   */
  private async keyFor(ctx: ActivateContext, v: number, d: TeamDto | null, derived: Map<number, Uint8Array>): Promise<Uint8Array | null> {
    const held = this.keys.get(v) ?? derived.get(v);
    if (held) return held;
    const target = d?.keyVersion ?? 0;
    if (!d?.wrappedTeamKey || v > target) return null;
    let top = derived.get(target);
    if (!top) {
      try {
        top = await openTeamKey(ctx.me, d.wrappedTeamKey, { teamId: this.id, keyVersion: target }, ctx.userId);
      } catch {
        return null;
      }
      if (!ctx.stillUnlocked()) {
        top.fill(0);
        throw new VaultLockedError();
      }
      derived.set(target, top);
    }
    if (v === target) return top;
    const links = new Map((await ctx.keyLinks(this.id, v)).map((l) => [l.keyVersion, l.linkEnc]));
    if (!ctx.stillUnlocked()) throw new VaultLockedError();
    let k = top;
    for (let u = target; u > v; u--) {
      const below = derived.get(u - 1);
      if (below) {
        k = below;
        continue;
      }
      const link = links.get(u);
      if (!link) return null;
      try {
        k = await unwrapTeamKeyLink(k, link, { teamId: this.id, keyVersion: u });
      } catch {
        return null;
      }
      derived.set(u - 1, k);
    }
    return derived.get(v) ?? null;
  }

  /**
   * The pending key `d`, taken only when the trusted list (or one verified on the way to it) commits to it;
   * the versions between that were opened on the way are kept too when a list commits to them. The team's
   * first key on this device still goes through the anchor rules (`verifyFirst`, `trustFirst`).
   */
  private async takeCovered(ctx: ActivateContext, d: TeamDto, derived: Map<number, Uint8Array>): Promise<void> {
    if (this.pending !== d) return;
    const rt = this.roster!;
    const target = d.keyVersion ?? 0;
    const at = () => ctx.clock().toISOString();
    let offered = derived.get(target) ?? null;
    if (!offered) {
      try {
        offered = await openTeamKey(ctx.me, d.wrappedTeamKey!, { teamId: this.id, keyVersion: target }, ctx.userId);
        derived.set(target, offered);
      } catch {
        offered = null;
      }
    }
    if (!offered || !(await rt.covers(target, offered))) {
      if (offered === null && this.sealed.size === 0) return; // `activate` reports a first key that won't open
      this.pending = null;
      this.untrusted(
        offered === null
          ? "The team's new key could not be opened"
          : `The team's new key (version ${target}) isn't in a member list signed by an admin; it was not taken`,
        at(),
      );
      return;
    }
    if (!ctx.stillUnlocked()) throw new VaultLockedError();
    if (this.sealed.size === 0) {
      const anchor = ctx.anchor(this.id);
      if (anchor && !("reset" in anchor)) return this.verifyFirst(ctx, d, anchor);
      if (!ctx.listKnown()) return;
      return this.trustFirst(ctx, d);
    }
    const taken: [number, Uint8Array][] = [];
    for (const [v, k] of derived) if (v === target || (!this.keys.has(v) && (await rt.covers(v, k)))) taken.push([v, k]);
    const older = await this.sealedCopies(ctx, taken.filter(([v]) => v !== target));
    if (!ctx.stillUnlocked()) throw new VaultLockedError();
    if (this.pending !== d) return; // replaced meanwhile; the next activation looks at that one
    this.pending = null;
    this.sealed.set(target, d.wrappedTeamKey!);
    for (const [v, s] of older) this.sealed.set(v, s);
    for (const [v, k] of taken) {
      derived.delete(v);
      this.addKey(v, k);
    }
    this.dto = d;
    if (this.lastError?.code === TEAM_KEY_UNTRUSTED) this.lastError = null;
  }

  /**
   * A list of `lists` this device can open (with a key held, or one derived from the offered one), and that
   * key (a copy: the caller wipes it): the newest one, or with `"first_with_me"` the oldest one that lists this
   * user. Null when there is none. Nothing about it is verified here.
   */
  async openListOf(
    ctx: ActivateContext,
    lists: readonly RosterListDto[],
    pick: "newest" | "first_with_me",
  ): Promise<{ list: SignedRoster; key: Uint8Array } | null> {
    const d = this.pending?.wrappedTeamKey ? this.pending : null;
    const derived = new Map<number, Uint8Array>();
    const order = pick === "newest" ? (x: RosterListDto, y: RosterListDto) => y.seq - x.seq : (x: RosterListDto, y: RosterListDto) => x.seq - y.seq;
    try {
      for (const l of [...lists].sort(order)) {
        const key = await this.keyFor(ctx, l.keyVersion, d, derived).catch(() => null);
        if (!key) continue;
        const list = await openList(this.id, l, key);
        if (!list || (pick === "first_with_me" && !list.body.members.some((m) => m.userId === ctx.userId))) continue;
        return { list, key: new Uint8Array(key) };
      }
      return null;
    } finally {
      for (const k of derived.values()) k.fill(0);
    }
  }

  /**
   * The newest list of `lists` that opens here, when it follows from `first` by steps a device would take (`walk`, an
   * empty RosterTrust of this team); null otherwise.
   */
  async newestFrom(ctx: ActivateContext, lists: readonly RosterListDto[], first: SignedRoster, walk: RosterTrust): Promise<SignedRoster | null> {
    const newest = await this.openListOf(ctx, lists, "newest");
    if (!newest) return null;
    newest.key.fill(0);
    const d = this.pending?.wrappedTeamKey ? this.pending : null;
    const derived = new Map<number, Uint8Array>();
    const from: TeamTrust = { a: first.body.signer, k: "", at: "" };
    try {
      walk.rootAt(first, from);
      const got = await walk.adopt(lists, (v) => this.keyFor(ctx, v, d, derived).catch(() => null), from, () => false);
      return got.state === "trusted" && got.roster.body.seq === newest.list.body.seq ? got.roster : null;
    } finally {
      for (const k of derived.values()) k.fill(0);
    }
  }

  /**
   * The list trusted here and those it came from, oldest first, back to number `from` or as far as `lists` has them and they
   * open: every step checked, so nobody but the admins of the time can have made them.
   */
  async listsBefore(ctx: ActivateContext, lists: readonly RosterListDto[], from = 0): Promise<SignedRoster[]> {
    const derived = new Map<number, Uint8Array>();
    const d = this.pending?.wrappedTeamKey ? this.pending : null;
    const out: SignedRoster[] = [];
    try {
      for (let cur = this.roster?.current() ?? null; cur; ) {
        out.unshift(cur);
        cur = cur.body.seq > from ? await this.stepBefore(cur, lists, (v) => this.keyFor(ctx, v, d, derived).catch(() => null)) : null;
      }
      return out;
    } finally {
      for (const k of derived.values()) k.fill(0);
    }
  }

  /**
   * Who signed the first of `lists` holding each member (user id -> signer), opened with the keys held here (older
   * versions through the key links from the current one). Nothing is verified: it is shown only (R38).
   */
  async firstSigners(ctx: ActivateContext, lists: readonly RosterListDto[]): Promise<Map<string, string>> {
    const d = this.dto.wrappedTeamKey ? this.dto : null;
    const derived = new Map<number, Uint8Array>();
    const out = new Map<string, string>();
    try {
      for (const l of [...lists].sort((x, y) => x.seq - y.seq)) {
        const key = await this.keyFor(ctx, l.keyVersion, d, derived).catch(() => null);
        if (!key) continue;
        const list = await openList(this.id, l, key);
        if (!list) continue;
        for (const m of list.body.members) if (!out.has(m.userId)) out.set(m.userId, list.body.signer);
      }
      return out;
    } finally {
      for (const k of derived.values()) k.fill(0);
    }
  }

  /**
   * The members (not `userId`) of the list just before `userId`'s newest own hand-over in `lists` (signing-key rotation
   * design §4.4: a list signed by them whose own entry holds another signing key than the list before it), opened with
   * the keys held here; empty without one. Their devices wait for a check with `userId` on the new key. Nothing is
   * verified: it is shown only.
   */
  async beforeOwnHandover(ctx: ActivateContext, lists: readonly RosterListDto[], userId: string): Promise<Set<string>> {
    const d = this.dto.wrappedTeamKey ? this.dto : null;
    const derived = new Map<number, Uint8Array>();
    const id = userId.toLowerCase();
    const own = (l: SignedRoster) => canonicalKey(l.body.members.find((m) => m.userId.toLowerCase() === id)?.signPublicKey);
    let prev: SignedRoster | null = null;
    let out = new Set<string>();
    try {
      for (const l of [...lists].sort((x, y) => x.seq - y.seq)) {
        const key = await this.keyFor(ctx, l.keyVersion, d, derived).catch(() => null);
        const list = key ? await openList(this.id, l, key) : null;
        if (list && prev && prev.body.seq === list.body.seq - 1 && list.body.signer.toLowerCase() === id && own(prev) !== own(list)) {
          out = new Set(prev.body.members.map((m) => m.userId).filter((u) => u.toLowerCase() !== id));
        }
        prev = list;
      }
      return out;
    } finally {
      for (const k of derived.values()) k.fill(0);
    }
  }

  /**
   * Who signed the first list holding this user (`openListOf` "first_with_me"), to show while the user hasn't
   * checked; kept once found. Undefined when it can't be told (yet).
   */
  private async startingSigner(ctx: ActivateContext, sc: SignedContext, fetched: RosterListDto[] | null = null): Promise<string | undefined> {
    if (this.firstSigner !== undefined) return this.firstSigner;
    try {
      const lists = fetched ?? (await sc.rosters(this.id, 0));
      if (!ctx.stillUnlocked()) throw new VaultLockedError();
      // Every fetch whose lists open under a held key marks the team signed (R42, R43).
      if (!fetched && (await this.opensUnderHeldKey(lists))) this.seenSigned = true;
      const found = await this.openListOf(ctx, lists, "first_with_me");
      if (!found) return undefined;
      found.key.fill(0);
      return (this.firstSigner = found.list.body.signer);
    } catch (err) {
      if (err instanceof VaultLockedError) throw err;
      return undefined; // Offline or refused: tried again on the next activation.
    }
  }

  /**
   * Takes the pending newer key only if the key chain, walked back from it, ends in exactly the
   * newest key held; otherwise it is dropped (TEAM_KEY_UNTRUSTED) and the team keeps its key. A
   * failure to fetch the links keeps it pending for the next try.
   */
  private async verifyPending(ctx: ActivateContext): Promise<void> {
    const d = this.pending;
    if (!d || !d.wrappedTeamKey) return;
    const target = d.keyVersion ?? 0;
    const at = () => ctx.clock().toISOString();
    if (!(await this.recorded(ctx, d))) {
      // Kept pending: the record may still be on its way (this device's space list is behind).
      this.untrusted("The server offered a key for this vault that none of your devices made; it was not taken", at());
      return;
    }
    const opened = [...this.keys.keys()].filter((v) => v < target);
    if (opened.length === 0) {
      // Also with an anchor known: after an account-key change it can be from before it, when this device doesn't know
      // yet which keys someone else may have (SpaceListSync.outdate).
      if (!ctx.listKnown()) return;
      const anchor = ctx.anchor(this.id);
      if (anchor && !("reset" in anchor)) return this.verifyFirst(ctx, d, anchor);
      if (this.sealed.size === 0) {
        return this.trustFirst(ctx, d);
      }
      this.pending = null;
      this.untrusted("The team's new key can't be checked: no earlier key could be opened", at());
      return;
    }
    const from = Math.max(...opened);
    let links: Map<number, string>;
    try {
      links = new Map((await ctx.keyLinks(this.id, from)).map((l) => [l.keyVersion, l.linkEnc]));
    } catch (err) {
      // Offline or refused: the team keeps working on the key it has, and the next try checks again.
      const code = err instanceof ApiError || err instanceof VaultError ? err.code : "client_error";
      this.lastError = { code, message: err instanceof Error ? err.message : String(err), at: at() };
      return;
    }
    if (!ctx.stillUnlocked()) throw new VaultLockedError();
    if (this.pending !== d) return; // replaced meanwhile; the next activation looks at that one
    this.pending = null;
    const ref = { teamId: this.id, keyVersion: target };
    let offered: Uint8Array;
    try {
      offered = await openTeamKey(ctx.me, d.wrappedTeamKey, ref, ctx.userId);
    } catch {
      this.untrusted("The team's new key could not be opened", at());
      return;
    }
    // The links point backwards (each key wraps the one before it): walk down from the offered key
    // and it must end in the key held. An old key never opens a newer one.
    let walked: Uint8Array | null = new Uint8Array(offered);
    for (let v = target; v > from && walked; v--) {
      const link = links.get(v);
      const next: Uint8Array = walked;
      try {
        walked = link ? await unwrapTeamKeyLink(next, link, { teamId: this.id, keyVersion: v }) : null;
      } catch {
        walked = null;
      }
      next.fill(0);
    }
    const ok = walked !== null && sameBytes(walked, this.keys.get(from)!);
    walked?.fill(0);
    if (!ok || !ctx.stillUnlocked()) {
      offered.fill(0);
      if (!ok) this.untrusted(`The team's new key (version ${target}) doesn't follow from the key held; it was not taken`, at());
      else throw new VaultLockedError();
      return;
    }
    this.sealed.set(target, d.wrappedTeamKey);
    this.addKey(target, offered);
    this.dto = d;
    if (this.lastError?.code === TEAM_KEY_UNTRUSTED) this.lastError = null;
  }

  /** The key version the server offers now, or else the one in use. */
  private offeredVersion(): number {
    return this.pending?.keyVersion ?? this.version;
  }

  /** False for a key of a personal vault that must be recorded in the space list (ActivateContext.vaultRekey) and isn't. */
  private async recorded(ctx: ActivateContext, d: TeamDto): Promise<boolean> {
    const rekey = ctx.vaultRekey?.(this.id);
    const ref = { teamId: this.id, keyVersion: d.keyVersion ?? 0 };
    if (!rekey || ref.keyVersion <= rekey.v) return true;
    const key = await openTeamKey(ctx.me, d.wrappedTeamKey!, ref, ctx.userId).catch(() => null);
    if (!key) return false;
    try {
      return rekey.keys.has(`${ref.keyVersion}:${await teamKeyAnchor(key, ref)}`);
    } finally {
      key.fill(0);
    }
  }

  /**
   * No anchor for the team's first key on this device (none, or a reset): it is taken on trust (teams
   * spec §6.4), as it always was. A key that doesn't open is kept sealed; `activate` reports it.
   */
  private async trustFirst(ctx: ActivateContext, d: TeamDto): Promise<void> {
    const target = d.keyVersion ?? 0;
    this.pending = null;
    this.sealed.set(target, d.wrappedTeamKey!);
    this.dto = d;
    this.anchorMismatch = false;
    // Taken after the reset the list shows (if any), even when this device's clock is behind it.
    const now = ctx.clock().toISOString();
    const a = ctx.anchor(this.id);
    this.trustedAt = a && "reset" in a && a.at > now ? a.at : now;
    this.takenOnTrust = ctx.selfVouched?.() ?? false;
    let key: Uint8Array;
    try {
      key = await openTeamKey(ctx.me, d.wrappedTeamKey!, { teamId: this.id, keyVersion: target }, ctx.userId);
    } catch {
      return;
    }
    if (!ctx.stillUnlocked()) {
      key.fill(0);
      throw new VaultLockedError();
    }
    this.addKey(target, key);
  }

  /**
   * The team's first key on this device, checked against the account's anchor (spec §5.3): a version
   * below the anchor is refused; at the anchor the key must match it; above it, the key chain walked
   * down from the offered key must reach a key that matches it (the keys passed on the way are kept
   * as the older versions). On a mismatch nothing is kept (TEAM_KEY_ANCHOR_MISMATCH); a failure to
   * fetch the links keeps it pending for the next try.
   */
  private async verifyFirst(ctx: ActivateContext, d: TeamDto, anchor: { v: number; h: string }): Promise<void> {
    const target = d.keyVersion ?? 0;
    const at = () => ctx.clock().toISOString();
    const mismatch = (message: string) => {
      this.anchorMismatch = true;
      this.lastError = { code: TEAM_KEY_ANCHOR_MISMATCH, message, at: at() };
    };
    if (target < anchor.v) {
      this.pending = null;
      mismatch(`The server offered an older team key (version ${target}) than the one your account trusts`);
      return;
    }
    let links = new Map<number, string>();
    if (target > anchor.v) {
      try {
        links = new Map((await ctx.keyLinks(this.id, anchor.v)).map((l) => [l.keyVersion, l.linkEnc]));
      } catch (err) {
        // Offline or refused: the team stays closed, and the next try checks again.
        const code = err instanceof ApiError || err instanceof VaultError ? err.code : "client_error";
        this.lastError = { code, message: err instanceof Error ? err.message : String(err), at: at() };
        return;
      }
      if (!ctx.stillUnlocked()) throw new VaultLockedError();
      if (this.pending !== d) return; // replaced meanwhile; the next activation looks at that one
    }
    this.pending = null;
    let offered: Uint8Array;
    try {
      offered = await openTeamKey(ctx.me, d.wrappedTeamKey!, { teamId: this.id, keyVersion: target }, ctx.userId);
    } catch {
      // Not openable: `activate` reports that the team key could not be opened (not an earlier mismatch).
      this.anchorMismatch = false;
      if (this.lastError?.code === TEAM_KEY_ANCHOR_MISMATCH) this.lastError = null;
      return;
    }
    // Walk down from the offered key to the anchored version; every key on the way is kept only if
    // the last one matches the anchor.
    const chain: [number, Uint8Array][] = [[target, offered]];
    let ok = true;
    for (let v = target; v > anchor.v; v--) {
      const link = links.get(v);
      try {
        if (!link) throw new Error("missing link");
        chain.push([v - 1, await unwrapTeamKeyLink(chain[chain.length - 1]![1], link, { teamId: this.id, keyVersion: v })]);
      } catch {
        ok = false;
        break;
      }
    }
    if (ok) {
      const [v, reached] = chain[chain.length - 1]!;
      ok = v === anchor.v && (await checkTeamKeyAnchor(reached, { teamId: this.id, keyVersion: v }, anchor.h));
    }
    const older = ok ? await this.sealedCopies(ctx, chain.slice(1)) : [];
    if (!ok || !ctx.stillUnlocked()) {
      for (const [, k] of chain) k.fill(0);
      if (!ok) mismatch(`This team's key (version ${target}) doesn't match the one your account trusts; it was not taken`);
      else throw new VaultLockedError();
      return;
    }
    this.sealed.set(target, d.wrappedTeamKey!);
    for (const [v, s] of older) this.sealed.set(v, s);
    for (const [v, k] of chain) this.addKey(v, k);
    this.dto = d;
    this.anchorMismatch = false;
    this.trustedAt = at();
    this.takenOnTrust = ctx.selfVouched?.() ?? false;
    this.checkedAnchor = `${anchor.v}:${anchor.h}`;
    this.lastError = null;
  }

  /**
   * Checks the keys this device holds against the account's anchor (spec §5.3, held keys) and sets
   * `anchorMismatch` from it: a real anchor must match the key held at its version (or the key the
   * chain gives, walked down from the oldest key held above it); a reset must be older than the key
   * (`trustedAt`). Anchors that disagreed in a merge here don't close the team by themselves: the key is
   * checked against the anchor that won (the first), and a match stays open with a warning
   * (OTHER_DEVICE_KEY, TEAM_KEY_UNTRUSTED) about the device that wrote the other. When it can't be checked
   * (the anchor is newer than every key held, or the links it needs are missing, unopenable or
   * unreachable), a key this device held before the anchor was written keeps its trust (nothing changes,
   * or only `lastError` says so: TEAM_KEY_UNTRUSTED); any other key is a mismatch.
   */
  private async checkHeld(ctx: ActivateContext): Promise<void> {
    if (this.keys.size === 0) return;
    const verdict = await this.heldVerdict(ctx);
    if (verdict === null) return;
    if (verdict === CANT_TELL) {
      // Neither trusted nor refuted: the team stays as it is (an open team open, a mismatched one
      // mismatched, with its mismatch error) and the next activation checks again.
      if (this.lastError?.code !== TEAM_KEY_ANCHOR_MISMATCH) {
        this.untrusted(COULDNT_CHECK_KEY, ctx.clock().toISOString());
      }
      return;
    }
    if (verdict === true) {
      const warning = ctx.anchorConflict(this.id) ? OTHER_DEVICE_KEY : null;
      const shown = this.lastError?.code === TEAM_KEY_UNTRUSTED ? this.lastError.message : null;
      if (shown === COULDNT_CHECK_KEY || (shown === OTHER_DEVICE_KEY && warning === null)) this.lastError = null;
      if (this.anchorMismatch) {
        this.anchorMismatch = false;
        if (this.lastError?.code === TEAM_KEY_ANCHOR_MISMATCH) this.lastError = null;
      }
      if (warning !== null && shown !== warning) this.untrusted(warning, ctx.clock().toISOString());
      return;
    }
    if (this.anchorMismatch && this.lastError?.code === TEAM_KEY_ANCHOR_MISMATCH && this.lastError.message === verdict) return;
    this.anchorMismatch = true;
    this.lastError = { code: TEAM_KEY_ANCHOR_MISMATCH, message: verdict, at: ctx.clock().toISOString() };
  }

  /**
   * True: the keys held are trusted; a string: why not; CANT_TELL: the check needs the key links and
   * they are missing, unopenable or unreachable (reported, not a mismatch); null: nothing to check yet
   * (silent).
   */
  private async heldVerdict(ctx: ActivateContext): Promise<true | string | typeof CANT_TELL | null> {
    // Under a conflict this is the anchor that won the merge here (the first real one).
    const a = ctx.anchor(this.id);
    if (!a) return true;
    if ("reset" in a) {
      return this.trustedAt !== null && this.trustedAt >= a.at
        ? true
        : "This team's trusted key was reset; the key this device took before that is no longer trusted";
    }
    const memo = `${a.v}:${a.h}`;
    if (this.checkedAnchor === memo) return true;
    // Can't tell gives no trust to a key this device took after the anchor was written: the anchor (or
    // the links down to it) should have vetted it, so a server that withholds them must not keep it open.
    // Only a key held from before the anchor existed (or of unknown age) keeps its trust meanwhile.
    const heldBefore = this.trustedAt === null || this.trustedAt < a.at;
    const ref = { teamId: this.id, keyVersion: a.v };
    let ok: boolean;
    const held = this.keys.get(a.v);
    if (held) {
      ok = await checkTeamKeyAnchor(held, ref, a.h);
    } else {
      const above = [...this.keys.keys()].filter((v) => v > a.v);
      if (above.length === 0) return heldBefore ? null : UNCHECKABLE_KEY;
      const from = Math.min(...above);
      let links: Map<number, string>;
      try {
        links = new Map((await ctx.keyLinks(this.id, a.v)).map((l) => [l.keyVersion, l.linkEnc]));
      } catch {
        // Offline or refused: checked again on the next activation.
        return heldBefore ? CANT_TELL : UNCHECKABLE_KEY;
      }
      if (!ctx.stillUnlocked()) throw new VaultLockedError();
      const start = this.keys.get(from);
      if (!start) return null;
      let walked: Uint8Array | null = new Uint8Array(start);
      for (let v = from; v > a.v && walked; v--) {
        const link = links.get(v);
        const next: Uint8Array = walked;
        try {
          walked = link ? await unwrapTeamKeyLink(next, link, { teamId: this.id, keyVersion: v }) : null;
        } catch {
          walked = null;
        }
        next.fill(0);
      }
      // A link that is missing or doesn't open leaves the anchor unchecked: can't tell, not a mismatch.
      if (walked === null) return heldBefore ? CANT_TELL : UNCHECKABLE_KEY;
      ok = await checkTeamKeyAnchor(walked, ref, a.h);
      walked.fill(0);
    }
    if (ok) {
      this.checkedAnchor = memo;
      return true;
    }
    return "This team's key doesn't match the one your account trusts";
  }

  /** Closes the vault (it writes and syncs nothing more); `activate` opens a fresh one once trusted. */
  private closeVault(): void {
    if (!this.vault) return;
    this.vault.close();
    this.vault = null;
    this.vaultVersion = null;
  }

  /** Fresh cryptos of every opened key older than `version`. */
  private previousCryptos(version: number): SpaceCrypto[] {
    return [...this.keys]
      .filter(([v]) => v < version)
      .map(([v, k]) => teamCrypto(k, { teamId: this.id, keyVersion: v }));
  }

  private async openKeys(ctx: ActivateContext): Promise<void> {
    for (const [v, sealed] of this.sealed) {
      if (this.keys.has(v)) continue;
      let key: Uint8Array;
      try {
        key = await openTeamKey(ctx.me, sealed, { teamId: this.id, keyVersion: v }, ctx.userId);
      } catch {
        continue; // Not openable (corrupt, or not sealed to this key): activate checks the current one.
      }
      if (!ctx.stillUnlocked()) {
        key.fill(0);
        throw new VaultLockedError();
      }
      this.addKey(v, key);
    }
  }

  /**
   * Drops the keys held and what was trusted with them, as if the team was never opened here: the next one is taken as a
   * first key. The cached rows stay, with the changes that weren't sent yet.
   */
  forgetKeys(): void {
    this.forgets++;
    this.closeVault();
    for (const k of this.keys.values()) k.fill(0);
    this.keys.clear();
    this.sealed.clear();
    this.pending = this.dto.wrappedTeamKey ? this.dto : null;
    this.trustedAt = null;
    this.takenOnTrust = false;
    this.checkedAnchor = null;
    this.links = null;
    this.partner = null;
    this.selfConflict = false;
    this.roster = null;
    this.trustState = "legacy";
    this.checkAdmin = undefined;
    this.firstSigner = undefined;
  }

  /** Locks the vault and wipes the opened keys (the sealed ones stay). */
  lock(): void {
    this.vault?.lock();
    this.vaultVersion = null;
    for (const k of this.keys.values()) k.fill(0);
    this.keys.clear();
  }

  /**
   * Wipes this team from the device once the account has dropped it from its list: the cached space
   * first, then the vault (closed: it writes nothing more) and the keys. Storage is cleared before
   * the vault is closed, so even the vault's own listeners only ever see it gone. `kept`: what stays there instead.
   */
  async wipe(storage: VaultStorage, userId: string, kept: CachedVault | null = null): Promise<void> {
    const clear = () => (kept ? storage.save(userId, this.id, kept) : storage.removeSpace(userId, this.id));
    await clear();
    const vault = this.vault;
    vault?.close();
    this.lock();
    this.sealed.clear();
    this.pending = null;
    this.trustedAt = null;
    this.takenOnTrust = false;
    this.checkedAnchor = null;
    this.seenSigned = false;
    this.handover = null;
    this.links = null;
    this.fork = null;
    this.renamed = null;
    this.named = null;
    this.partner = null;
    this.selfConflict = false;
    this.roster = null;
    this.trustState = "legacy";
    this.checkAdmin = undefined;
    this.firstSigner = undefined;
    if (vault) {
      // A save already in flight may have recreated the slot.
      await vault.idle();
      await clear();
    }
  }

  /** The sealed keys as CachedTeams stores them. */
  cachedKeys(): { teamId: string; keyVersion: number; wrappedTeamKey: string }[] {
    return [...this.sealed].map(([keyVersion, wrappedTeamKey]) => ({ teamId: this.id, keyVersion, wrappedTeamKey }));
  }
}
