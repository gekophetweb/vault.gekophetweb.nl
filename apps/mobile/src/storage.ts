import type { UserKeysDto } from "@vault/api-client";
import type { KdfParams } from "@vault/core";
import {
  PERSONAL_SPACE,
  VaultStorageError,
  type CachedTeams,
  type CachedVault,
  type VaultStorage,
} from "@vault/vault-client";
import type { Fs } from "./platform/fs";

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
  /** Null: the account had no keypair at login. Absent: a record written before keypairs existed. */
  keys?: UserKeysDto | null;
};

// User ids and space ids are UUIDs or "personal"; anything else could climb out of the root.
const SAFE_ID = /^[A-Za-z0-9-]{1,64}$/;
const SPACE_FILE = /^space-([A-Za-z0-9-]{1,64})\.json$/;

function safe(id: string): string {
  if (!SAFE_ID.test(id)) throw new VaultStorageError(new Error("invalid id"));
  return id;
}

/**
 * The offline cache as JSON files: `<root>/<userId>/space-<spaceId>.json`, `teams.json` and
 * `account.json`. Ciphertext and public parameters only. Every write goes to `<path>.tmp` first and
 * is then moved onto the path, so an interrupted write leaves the previous file intact.
 */
export class FileVaultStorage implements VaultStorage {
  constructor(
    private readonly fs: Fs,
    private readonly root: string,
  ) {}

  private userDir(userId: string): string {
    return `${this.root}/${safe(userId)}`;
  }

  private slotPath(userId: string, spaceId: string): string {
    return `${this.userDir(userId)}/space-${safe(spaceId)}.json`;
  }

  private async writeAtomic(path: string, value: unknown): Promise<void> {
    const tmp = `${path}.tmp`;
    await this.fs.writeText(tmp, JSON.stringify(value));
    await this.fs.move(tmp, path);
  }

  /** The parsed file, or null when it is missing or not valid JSON. */
  private async readJson<T>(path: string): Promise<T | null> {
    const text = await this.fs.readText(path);
    if (text === null) return null;
    try {
      const v: unknown = JSON.parse(text);
      return v !== null && typeof v === "object" ? (v as T) : null;
    } catch {
      return null;
    }
  }

  async load(userId: string, spaceId: string = PERSONAL_SPACE): Promise<CachedVault | null> {
    return await this.readJson<CachedVault>(this.slotPath(userId, spaceId));
  }

  async save(userId: string, spaceId: string, v: CachedVault): Promise<void> {
    return await this.writeAtomic(this.slotPath(userId, spaceId), v);
  }

  async removeSpace(userId: string, spaceId: string): Promise<void> {
    return await this.fs.remove(this.slotPath(userId, spaceId));
  }

  /** Same as `wipeUser`; the name `VaultStorage` requires. */
  async clear(userId: string): Promise<void> {
    return await this.wipeUser(userId);
  }

  /** Removes every slot, the teams file and the account record of one user. */
  async wipeUser(userId: string): Promise<void> {
    return await this.fs.remove(this.userDir(userId));
  }

  async listUsers(): Promise<string[]> {
    const users: string[] = [];
    for (const name of await this.fs.list(this.root)) {
      if (SAFE_ID.test(name) && (await this.listSpaces(name)).length > 0) users.push(name);
    }
    return users;
  }

  async listSpaces(userId: string): Promise<string[]> {
    const spaces: string[] = [];
    for (const name of await this.fs.list(this.userDir(userId))) {
      const m = SPACE_FILE.exec(name);
      if (m?.[1]) spaces.push(m[1]);
    }
    return spaces;
  }

  async loadTeams(userId: string): Promise<CachedTeams | null> {
    return await this.readJson<CachedTeams>(`${this.userDir(userId)}/teams.json`);
  }

  async saveTeams(userId: string, v: CachedTeams): Promise<void> {
    return await this.writeAtomic(`${this.userDir(userId)}/teams.json`, v);
  }

  async getAccount(userId: string): Promise<AccountRecord | null> {
    return await this.readJson<AccountRecord>(`${this.userDir(userId)}/account.json`);
  }

  async putAccount(rec: AccountRecord): Promise<void> {
    return await this.writeAtomic(`${this.userDir(rec.userId)}/account.json`, rec);
  }
}
