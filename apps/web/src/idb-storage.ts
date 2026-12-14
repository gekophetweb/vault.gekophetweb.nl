import { openDB, type DBSchema, type IDBPDatabase, type IDBPTransaction } from "idb";
import type { UserKeysDto } from "@vault/api-client";
import type { KdfParams } from "@vault/core";
import { PERSONAL_SPACE, type CachedTeams, type CachedVault, type VaultStorage } from "@vault/vault-client";

/**
 * What this device remembers about a signed-in user so the vault can be unlocked offline:
 * public KDF parameters, the password-wrapped account key and the keypair upload (public key and
 * the account-key-encrypted private key). Ciphertext and public values only, no key material.
 */
export type AccountRecord = {
  userId: string;
  email: string;
  kdf: KdfParams;
  salt: string;
  wrappedAccountKey: string;
  /** The account key's version (one higher with every rotation). Absent in records from before versions: 1. */
  accountKeyVersion?: number;
  /** Fingerprints of the account keys this device has had, the current one last (see `compareAccountKey`). */
  keyIds?: string[];
  /** Null: the account had no keypair at login. Absent: a record written before keypairs existed. */
  keys?: UserKeysDto | null;
};

export interface AccountCache {
  getAccount(userId: string): Promise<AccountRecord | null>;
  putAccount(rec: AccountRecord): Promise<void>;
}

/** A `vaults` slot: one per user and space ("personal" or a team id). */
type SlotKey = [userId: string, spaceId: string];

interface VaultDb extends DBSchema {
  vaults: { key: SlotKey; value: CachedVault };
  accounts: { key: string; value: AccountRecord };
  teams: { key: string; value: CachedTeams };
}

/**
 * Why this tab's storage is held up: `blocked` while an older tab keeps the database open at the
 * old version (the upgrade waits for it); `reload` once a newer tab upgraded it (this tab's code
 * is out of date and has closed its connection).
 */
export type StorageNotice = "blocked" | "reload";
export const BLOCKED_NOTICE = "Close other Vault tabs to finish the update.";
export const RELOAD_NOTICE = "Vault was updated in another tab. Reload this tab to keep using it.";

/** Every slot of one user: array keys sort after `[userId]` and before `[userId, []]`. */
const userSlots = (userId: string) => IDBKeyRange.bound([userId], [userId, []]);

/**
 * Version 1 kept one `vaults` slot per user, keyed by the user id alone: each becomes that user's
 * personal space. Runs inside the upgrade transaction (any failure aborts the upgrade).
 */
async function migrateV1Slots(tx: IDBPTransaction<VaultDb, ("vaults" | "accounts" | "teams")[], "versionchange">) {
  const store = tx.objectStore("vaults");
  for (const k of (await store.getAllKeys()) as unknown[]) {
    if (typeof k !== "string") continue;
    const legacy = k as unknown as SlotKey;
    const v = await store.get(legacy);
    if (v) await store.put(v, [k, PERSONAL_SPACE]);
    await store.delete(legacy);
  }
}

/**
 * The offline cache on IndexedDB: one `vaults` slot per user and space, and one `accounts` record
 * and one `teams` record (CachedTeams) per user id. Holds ciphertext and public parameters only. `clear(userId)` removes all of them for
 * that user.
 */
export class IdbStorage implements VaultStorage, AccountCache {
  private db: Promise<IDBPDatabase<VaultDb>> | null = null;
  private current: StorageNotice | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly name = "vault") {}

  /** What the UI should tell the user about this storage (see StorageNotice); null when all is well. */
  notice(): StorageNotice | null {
    return this.current;
  }

  subscribeNotice(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private setNotice(n: StorageNotice | null): void {
    if (this.current === n) return;
    this.current = n;
    for (const fn of [...this.listeners]) {
      try {
        fn();
      } catch {
        // A listener's failure must not break the storage.
      }
    }
  }

  private open(): Promise<IDBPDatabase<VaultDb>> {
    if (this.current === "reload") return Promise.reject(new Error(RELOAD_NOTICE));
    if (this.db) return this.db;
    const opening = openDB<VaultDb>(this.name, 3, {
      upgrade(db, oldVersion, _newVersion, tx) {
        if (oldVersion < 1) {
          db.createObjectStore("vaults");
          db.createObjectStore("accounts");
        } else if (oldVersion < 2) {
          migrateV1Slots(tx).catch(() => tx.abort());
        }
        if (oldVersion < 3) db.createObjectStore("teams");
      },
      // An older tab still has the database open: the upgrade waits until it closes.
      blocked: () => this.setNotice("blocked"),
      // A newer tab wants to upgrade: let it, so it never waits on this one, and stop using the
      // database (this tab's code no longer matches it).
      blocking: () => {
        void opening.then((db) => db.close()).catch(() => {});
        if (this.db === guarded) this.db = null;
        this.setNotice("reload");
      },
    });
    const guarded = opening.then(
      (db) => {
        if (this.current === "blocked") this.setNotice(null);
        return db;
      },
      (err: unknown) => {
        // Not cached: the next call tries again.
        if (this.db === guarded) this.db = null;
        if (this.current === "blocked") this.setNotice(null);
        throw err;
      },
    );
    this.db = guarded;
    return guarded;
  }

  async load(userId: string, spaceId: string = PERSONAL_SPACE): Promise<CachedVault | null> {
    return (await (await this.open()).get("vaults", [userId, spaceId])) ?? null;
  }

  async save(userId: string, spaceId: string, v: CachedVault): Promise<void> {
    await (await this.open()).put("vaults", v, [userId, spaceId]);
  }

  async removeSpace(userId: string, spaceId: string): Promise<void> {
    await (await this.open()).delete("vaults", [userId, spaceId]);
  }

  async clear(userId: string): Promise<void> {
    const tx = (await this.open()).transaction(["vaults", "accounts", "teams"], "readwrite");
    await Promise.all([
      tx.objectStore("vaults").delete(userSlots(userId)),
      tx.objectStore("accounts").delete(userId),
      tx.objectStore("teams").delete(userId),
      tx.done,
    ]);
  }

  async listUsers(): Promise<string[]> {
    const keys = await (await this.open()).getAllKeys("vaults");
    return [...new Set(keys.map(([userId]) => userId))];
  }

  async listSpaces(userId: string): Promise<string[]> {
    return (await (await this.open()).getAllKeys("vaults", userSlots(userId))).map(([, spaceId]) => spaceId);
  }

  async loadTeams(userId: string): Promise<CachedTeams | null> {
    return (await (await this.open()).get("teams", userId)) ?? null;
  }

  async saveTeams(userId: string, v: CachedTeams): Promise<void> {
    await (await this.open()).put("teams", v, userId);
  }

  async getAccount(userId: string): Promise<AccountRecord | null> {
    return (await (await this.open()).get("accounts", userId)) ?? null;
  }

  async putAccount(rec: AccountRecord): Promise<void> {
    await (await this.open()).put("accounts", rec, rec.userId);
  }
}
