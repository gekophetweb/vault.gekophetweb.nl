import type { TeamDto } from "@vault/api-client";
import { VaultError, decryptTeamName, openTeamKey, type TeamRef, type UserKeys } from "@vault/core";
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
  /** False once the account was locked (or its keys replaced) since the activation started. */
  stillUnlocked(): boolean;
};

/**
 * One team as this device knows it: its metadata as last seen, every sealed team key received (per
 * key version; persisted), the opened keys (memory only) and its Vault. Used by VaultAccount.
 */
export class TeamSpace {
  dto: TeamDto;
  /** Every sealed team key received, per key version (persisted in CachedTeams). */
  readonly sealed: Map<number, string>;
  /** The opened team keys, per key version (memory only; wiped by lock and wipe). */
  readonly keys = new Map<number, Uint8Array>();
  vault: Vault | null = null;
  /** The key version the vault was last handed (null: not since it was opened or unlocked). */
  vaultVersion: number | null = null;
  name = "";
  /** Why the last key rotation, or opening the team key, failed; null after a success. */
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

  /** The current key and its ref, if opened. */
  currentKey(): { key: Uint8Array; ref: TeamRef } | null {
    const key = this.keys.get(this.dto.keyVersion);
    return key ? { key, ref: { teamId: this.id, keyVersion: this.dto.keyVersion } } : null;
  }

  /** Keeps an opened key of version `v` (a duplicate is wiped). */
  addKey(v: number, key: Uint8Array): void {
    if (this.keys.has(v)) key.fill(0);
    else this.keys.set(v, key);
  }

  /**
   * Opens the sealed keys and hands the vault the current one, with the older ones as `previous`
   * (opening the vault from its cache if needed). A no-op when the vault already has it. Failures
   * are recorded in `lastError`.
   */
  async activate(ctx: ActivateContext): Promise<void> {
    if (!this.confirmed) return;
    const version = this.dto.keyVersion;
    const ref = { teamId: this.id, keyVersion: version };
    try {
      await this.openKeys(ctx);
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
