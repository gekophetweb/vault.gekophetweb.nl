import { ApiError, type TeamDto, type TeamKeyLinkDto } from "@vault/api-client";
import { VaultError, decryptTeamName, openTeamKey, unwrapTeamKeyLink, type TeamRef, type UserKeys } from "@vault/core";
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
};

/** SyncError code: the server offered a team key this device can't trust; it was not taken. */
export const TEAM_KEY_UNTRUSTED = "team_key_untrusted";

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
 * - the first key of a team (a newly confirmed member) is taken on trust (spec §6.4).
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
      // The first key of this team on this device: trust on first use.
      this.dto = d;
      this.pending = null;
      if (d.wrappedTeamKey) this.sealed.set(v, d.wrappedTeamKey);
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
      await this.verifyPending(ctx);
      const version = this.version;
      const ref = { teamId: this.id, keyVersion: version };
      const key = this.keys.get(version);
      if (!key) throw new VaultError("team_key", "The team key could not be opened");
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
