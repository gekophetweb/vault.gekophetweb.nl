import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { KdfParams } from "@vault/core";
import type { CachedVault, VaultStorage } from "@vault/vault-client";

/**
 * What this device remembers about a signed-in user so the vault can be unlocked offline:
 * public KDF parameters and the password-wrapped account key (ciphertext). No key material.
 */
export type AccountRecord = {
  userId: string;
  email: string;
  kdf: KdfParams;
  salt: string;
  wrappedAccountKey: string;
};

export interface AccountCache {
  getAccount(userId: string): Promise<AccountRecord | null>;
  putAccount(rec: AccountRecord): Promise<void>;
}

interface VaultDb extends DBSchema {
  vaults: { key: string; value: CachedVault };
  accounts: { key: string; value: AccountRecord };
}

/**
 * The offline cache on IndexedDB: one `vaults` slot and one `accounts` record per user id.
 * Holds ciphertext and public parameters only. `clear(userId)` removes both for that user.
 */
export class IdbStorage implements VaultStorage, AccountCache {
  private db: Promise<IDBPDatabase<VaultDb>> | null = null;

  constructor(private readonly name = "vault") {}

  private open(): Promise<IDBPDatabase<VaultDb>> {
    this.db ??= openDB<VaultDb>(this.name, 1, {
      upgrade(db) {
        db.createObjectStore("vaults");
        db.createObjectStore("accounts");
      },
    });
    return this.db;
  }

  async load(userId: string): Promise<CachedVault | null> {
    return (await (await this.open()).get("vaults", userId)) ?? null;
  }

  async save(userId: string, v: CachedVault): Promise<void> {
    await (await this.open()).put("vaults", v, userId);
  }

  async clear(userId: string): Promise<void> {
    const tx = (await this.open()).transaction(["vaults", "accounts"], "readwrite");
    await Promise.all([tx.objectStore("vaults").delete(userId), tx.objectStore("accounts").delete(userId), tx.done]);
  }

  async listUsers(): Promise<string[]> {
    return (await (await this.open()).getAllKeys("vaults")).map(String);
  }

  async getAccount(userId: string): Promise<AccountRecord | null> {
    return (await (await this.open()).get("accounts", userId)) ?? null;
  }

  async putAccount(rec: AccountRecord): Promise<void> {
    await (await this.open()).put("accounts", rec, rec.userId);
  }
}
