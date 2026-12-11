import { ApiError, type TeamDto, type TeamKeyLinkDto } from "@vault/api-client";
import {
  VaultError,
  checkTeamKeyAnchor,
  decryptTeamName,
  openTeamKey,
  unwrapTeamKeyLink,
  type SignedRoster,
  type TeamKeyAnchor,
  type TeamRef,
  type TeamTrust,
  type UserKeys,
} from "@vault/core";
import { ROSTER_UNTRUSTED, RosterTrust, UNAVAILABLE, openList, type RosterListDto } from "./roster-trust.js";
import { spaceApi, teamCrypto, type SpaceApiSource, type SpaceCrypto } from "./space.js";
import type { VaultStorage } from "./storage.js";
import { Vault, VaultLockedError, type SyncError } from "./vault.js";

/** What TeamSpace.activate needs from its account. */
export type ActivateContext = {
  me: UserKeys;
  userId: string;
  api: SpaceApiSource;
  storage: VaultStorage;
  clock: () => Date;
  /** The team's key chain links above version `since`, oldest first. */
  keyLinks(teamId: string, since: number): Promise<TeamKeyLinkDto[]>;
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
};

/** What a team needs to trust its signed member lists (design §5.2–§5.5). */
export type SignedContext = {
  /** This user's own keys, as a list must hold them. */
  me: { userId: string; publicKey: string; signPublicKey: string };
  /** The team's signed lists above `since`, oldest first. */
  rosters(teamId: string, since: number): Promise<RosterListDto[]>;
  /** The account's check for the team (the space list's `trust`; undefined: none). */
  trust(teamId: string): TeamTrust | undefined;
  /** True while a trust conflict is recorded for the team (TEAM_TRUST_CONFLICT). */
  conflict(teamId: string): boolean;
  /** Records a trust conflict for the team (against the check the space list holds now). */
  noteConflict(teamId: string): void;
  /** The newest list now trusted here, to record in the space list (`trust.s`/`h`). */
  verified(teamId: string, roster: SignedRoster): Promise<void>;
};

/** How this device trusts a team (TeamView.trustState). */
export type TrustState = "trusted" | "waiting_check" | "conflict" | "legacy";

/** SyncError code: the server offered a team key this device can't trust; it was not taken. */
export const TEAM_KEY_UNTRUSTED = "team_key_untrusted";

/** The held-key check couldn't be made (links missing, unopenable or unreachable); see `heldVerdict`. */
const CANT_TELL = Symbol("cant-tell");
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
   * The team was dropped from this device before (VaultAccount's tombstones): no key is taken on
   * trust, and the team stays closed, until the user acknowledges it.
   */
  rejoin = false;
  vault: Vault | null = null;
  /** The key version the vault was last handed (null: not since it was opened or unlocked). */
  vaultVersion: number | null = null;
  name = "";
  /** Why the last key rotation, or opening or verifying the team key, failed; null after a success. */
  lastError: SyncError | null = null;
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
   * The real anchor the keys held were last found to match (`v:h`). Persisted (CachedTeams.checkedAnchor),
   * so a key verified against the anchor through links that are withheld later stays trusted.
   */
  checkedAnchor: string | null = null;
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

  constructor(dto: TeamDto, sealed: Map<number, string> = new Map()) {
    this.dto = dto;
    this.sealed = sealed;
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
    return Math.max(this.confirmed ? this.version : 0, ...this.sealed.keys());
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

  private untrusted(message: string, at: string): void {
    this.lastError = { code: TEAM_KEY_UNTRUSTED, message, at };
  }

  /**
   * The server's current entry for this team (see the class comment). Takes it as is when it adds
   * no key, records a newer key as `pending`, and refuses (lastError, nothing changes) a rollback or
   * a replaced sealed key.
   */
  offer(d: TeamDto, at: string): void {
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
    try {
      await this.openKeys(ctx);
      if (ctx.signed && this.isSigned(ctx.signed.trust(this.id))) {
        await this.syncRoster(ctx, ctx.signed);
      } else {
        this.trustState = "legacy";
        await this.verifyPending(ctx);
      }
      await this.checkHeld(ctx);
      const version = this.version;
      const ref = { teamId: this.id, keyVersion: version };
      const key = this.keys.get(version);
      if (this.anchorMismatch || this.trustState === "conflict" || this.closedForCheck()) {
        // Closed on this device: nothing is synced or written under a key the account doesn't trust.
        this.closeVault();
        this.name = key && this.dto.nameEnc ? await decryptTeamName(key, ref, this.dto.nameEnc).catch(() => "") : "";
        return;
      }
      if (!key) {
        // A first key that waits for the space list or its links: lastError says why, if anything.
        if (this.pending && this.sealed.size === 0) return;
        throw new VaultError("team_key", "The team key could not be opened");
      }
      if (!ctx.stillUnlocked()) return;
      if (!this.vault) {
        this.vault = await Vault.open({
          api: spaceApi(ctx.api, this.id),
          storage: ctx.storage,
          crypto: teamCrypto(key, ref),
          spaceId: this.id,
          userId: ctx.userId,
          now: ctx.clock,
        });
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
      this.name = this.dto.nameEnc ? await decryptTeamName(key, ref, this.dto.nameEnc) : "";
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

  /**
   * Waiting for the user's check while the team moved on to a newer key (design §5.6.4): the key held here
   * is no longer the team's, and the new one waits for the check, so the team is closed until then.
   */
  private closedForCheck(): boolean {
    return this.trustState === "waiting_check" && !!this.pending?.wrappedTeamKey && this.sealed.size > 0;
  }

  /**
   * A team with signed lists, for this account: the server lists one, or the account checked an admin for it,
   * or a list is trusted here. A server that stops listing one can't turn the team back to the old rules.
   * (VaultAccount decides signed or not for changes with this too, never from `trustState`.)
   */
  isSigned(trust: TeamTrust | undefined): boolean {
    return (this.dto.rosterSeq ?? null) !== null || trust !== undefined || this.roster?.current() != null;
  }

  /**
   * Signed lists on (design §5.2–§5.5): brings the trusted list up to date when something may have changed
   * (no list yet, a newer key offered, the server's or the account's `seq` ahead of it), then takes a pending
   * key only when a trusted list commits to it (`keyCommit`); the key links only open the versions between.
   * A list that fails §5.2 is not taken (ROSTER_UNTRUSTED) and the team stays on the list it trusts; a
   * conflict closes it (TEAM_TRUST_CONFLICT); without a check (or a starting list yet) it waits, keeping any
   * key it holds. Fetch failures leave everything as it is (reported when a key waits).
   */
  private async syncRoster(ctx: ActivateContext, sc: SignedContext): Promise<void> {
    const at = () => ctx.clock().toISOString();
    const rt = (this.roster ??= new RosterTrust(this.id, sc.me));
    const trust = sc.trust(this.id);
    if (sc.conflict(this.id)) return this.trustConflict(trust, at());
    if (!trust) {
      // Not checked yet (a member of a team switched over, design §5.6.3–§5.6.4): a key held here stays
      // usable, nothing new is taken. The admin to check with signed the first list that holds this user
      // (`seq 1` for the team's members at the switch-over); named here only to be shown, the check itself
      // verifies that list.
      rt.clear();
      this.trustState = "waiting_check";
      this.checkAdmin = await this.startingSigner(ctx, sc);
      return;
    }
    const d = this.pending?.wrappedTeamKey ? this.pending : null;
    const cur = rt.rootedOn(trust) ? rt.current() : null;
    const need = !cur || d !== null || (this.dto.rosterSeq ?? 0) > cur.body.seq || (trust.s ?? 0) > cur.body.seq;
    const derived = new Map<number, Uint8Array>();
    try {
      if (need) {
        let result;
        try {
          const lists = await sc.rosters(this.id, cur ? cur.body.seq : 0);
          if (!ctx.stillUnlocked()) throw new VaultLockedError();
          result = await rt.adopt(lists, (v) => this.keyFor(ctx, v, d, derived), trust);
        } catch (err) {
          if (err instanceof VaultLockedError) throw err;
          // Offline or refused: the team stays as it is, and the next activation tries again.
          if (!rt.current()) this.trustState = this.keys.size > 0 ? "trusted" : "waiting_check";
          if (d) {
            const code = err instanceof ApiError || err instanceof VaultError ? err.code : "client_error";
            this.lastError = { code, message: err instanceof Error ? err.message : String(err), at: at() };
          }
          return;
        }
        if (!ctx.stillUnlocked()) throw new VaultLockedError();
        if (result.state === "conflict") {
          sc.noteConflict(this.id);
          return this.trustConflict(trust, at());
        }
        if (result.state === "waiting_check") {
          this.trustState = "waiting_check";
          this.checkAdmin = result.admin;
          return;
        }
        if (result.state === "broken") {
          const message =
            result.reason === UNAVAILABLE
              ? `A member list for this team isn't available yet (${UNAVAILABLE}); it is tried again on the next sync`
              : `A member list for this team was refused (${result.reason}); it was not taken`;
          this.lastError = { code: ROSTER_UNTRUSTED, message, at: at() };
          if (!rt.current()) {
            // Nothing rooted yet (after a reload): as when offline, held keys stay usable; nothing new is taken.
            this.trustState = this.keys.size > 0 ? "trusted" : "waiting_check";
            this.checkAdmin = this.keys.size > 0 ? undefined : trust.a;
            return;
          }
        } else if (this.lastError?.code === ROSTER_UNTRUSTED || this.lastError?.code === TEAM_TRUST_CONFLICT) {
          this.lastError = null;
        }
      }
      const now = rt.current();
      if (!now) {
        this.trustState = "waiting_check";
        this.checkAdmin = trust.a;
        return;
      }
      this.trustState = "trusted";
      this.checkAdmin = undefined;
      if (this.lastError?.code === TEAM_TRUST_CONFLICT) this.lastError = null;
      await sc.verified(this.id, now);
      if (d) await this.takeCovered(ctx, d, derived);
    } finally {
      for (const k of derived.values()) k.fill(0);
    }
  }

  private trustConflict(trust: TeamTrust | undefined, at: string): void {
    this.trustState = "conflict";
    this.checkAdmin = trust?.a;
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
    this.pending = null;
    this.sealed.set(target, d.wrappedTeamKey!);
    for (const [v, k] of [...derived]) {
      if (v !== target && (this.keys.has(v) || !(await rt.covers(v, k)))) continue;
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
   * Who signed the first list holding this user (`openListOf` "first_with_me"), to show while the user hasn't
   * checked; kept once found. Undefined when it can't be told (yet).
   */
  private async startingSigner(ctx: ActivateContext, sc: SignedContext): Promise<string | undefined> {
    if (this.firstSigner !== undefined) return this.firstSigner;
    try {
      const lists = await sc.rosters(this.id, 0);
      if (!ctx.stillUnlocked()) throw new VaultLockedError();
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
    const opened = [...this.keys.keys()].filter((v) => v < target);
    if (opened.length === 0) {
      const anchor = ctx.anchor(this.id);
      if (anchor && !("reset" in anchor)) return this.verifyFirst(ctx, d, anchor);
      if (this.sealed.size === 0) {
        // No anchor known yet: the space list hasn't come. The key waits for it.
        if (!ctx.listKnown()) return;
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
    if (!ok || !ctx.stillUnlocked()) {
      for (const [, k] of chain) k.fill(0);
      if (!ok) mismatch(`This team's key (version ${target}) doesn't match the one your account trusts; it was not taken`);
      else throw new VaultLockedError();
      return;
    }
    this.sealed.set(target, d.wrappedTeamKey!);
    for (const [v, k] of chain) this.addKey(v, k);
    this.dto = d;
    this.anchorMismatch = false;
    this.trustedAt = at();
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
   * the vault is closed, so even the vault's own listeners only ever see it gone.
   */
  async wipe(storage: VaultStorage, userId: string): Promise<void> {
    await storage.removeSpace(userId, this.id);
    const vault = this.vault;
    vault?.close();
    this.lock();
    this.sealed.clear();
    this.pending = null;
    this.trustedAt = null;
    this.checkedAnchor = null;
    this.roster = null;
    this.trustState = "legacy";
    this.checkAdmin = undefined;
    this.firstSigner = undefined;
    if (vault) {
      // A save already in flight may have recreated the slot.
      await vault.idle();
      await storage.removeSpace(userId, this.id);
    }
  }

  /** The sealed keys as CachedTeams stores them. */
  cachedKeys(): { teamId: string; keyVersion: number; wrappedTeamKey: string }[] {
    return [...this.sealed].map(([keyVersion, wrappedTeamKey]) => ({ teamId: this.id, keyVersion, wrappedTeamKey }));
  }
}
