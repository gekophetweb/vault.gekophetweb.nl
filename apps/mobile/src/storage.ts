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
  /** The account key's version (one higher with every rotation). Absent in records from before versions: 1. */
  accountKeyVersion?: number;
  /** Fingerprints of the account keys this device has had, the current one last (see `compareAccountKey`). */
  keyIds?: string[];
  /** Null: the account had no keypair at login. Absent: a record written before keypairs existed. */
  keys?: UserKeysDto | null;
};

// User ids and space ids are UUIDs or "personal"; anything else could climb out of the root.
const SAFE_ID = /^[A-Za-z0-9-]{1,64}$/;
const SPACE_FILE = /^space-([A-Za-z0-9-]{1,64})\.json(?:\.tmp)?$/;

type Obj = Record<string, unknown>;
const isSlot = (v: Obj): boolean =>
  Array.isArray(v["items"]) && Array.isArray(v["folders"]) && typeof v["revision"] === "number";
const isTeams = (v: Obj): boolean => Array.isArray(v["teams"]);
const isAccount = (v: Obj): boolean => typeof v["userId"] === "string" && typeof v["wrappedAccountKey"] === "string";

function safe(id: string): string {
  if (!SAFE_ID.test(id)) throw new VaultStorageError(new Error("invalid id"));
  return id;
}

/** The parsed JSON object when `text` is valid JSON of the right shape, else null. */
function parse<T>(text: string | null, valid: (v: Obj) => boolean): T | null {
  if (text === null) return null;
  try {
    const v: unknown = JSON.parse(text);
    if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
    return valid(v as Obj) ? (v as T) : null;
  } catch {
    return null;
  }
}

/**
 * The offline cache as JSON files: `<root>/<userId>/space-<spaceId>.json`, `teams.json` and
 * `account.json`. Ciphertext and public parameters only. Every write goes to `<path>.tmp` first and
 * is then moved onto the path. Some platforms replace a file by deleting the target and then
 * renaming; a kill in between leaves only the fully written `.tmp`, which a read promotes.
 */
export class FileVaultStorage implements VaultStorage {
  /** Per-path promise chains: operations on one path run one after another (one deterministic .tmp). */
  private readonly queues = new Map<string, Promise<unknown>>();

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

  private exclusive<T>(path: string, op: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(path) ?? Promise.resolve()).then(op);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(path, tail);
    void tail.then(() => {
      if (this.queues.get(path) === tail) this.queues.delete(path);
    });
    return run;
  }

  private writeAtomic(path: string, value: unknown): Promise<void> {
    return this.exclusive(path, async () => {
      const tmp = `${path}.tmp`;
      await this.fs.writeText(tmp, JSON.stringify(value));
      await this.fs.move(tmp, path);
    });
  }

  /** The parsed file, or null when it is missing, not valid JSON or not of the right shape. */
  private readJson<T>(path: string, valid: (v: Obj) => boolean): Promise<T | null> {
    return this.exclusive(path, async () => {
      const text = await this.fs.readText(path);
      if (text !== null) return parse<T>(text, valid);
      const tmp = `${path}.tmp`;
      const recovered = parse<T>(await this.fs.readText(tmp), valid);
      if (recovered === null) return null;
      await this.fs.move(tmp, path);
      return recovered;
    });
  }

  async load(userId: string, spaceId: string = PERSONAL_SPACE): Promise<CachedVault | null> {
    return await this.readJson<CachedVault>(this.slotPath(userId, spaceId), isSlot);
  }

  async save(userId: string, spaceId: string, v: CachedVault): Promise<void> {
    return await this.writeAtomic(this.slotPath(userId, spaceId), v);
  }

  async removeSpace(userId: string, spaceId: string): Promise<void> {
    const path = this.slotPath(userId, spaceId);
    await this.exclusive(path, async () => {
      await this.fs.remove(`${path}.tmp`);
      await this.fs.remove(path);
    });
  }

  /** Same as `wipeUser`; the name `VaultStorage` requires. */
  async clear(userId: string): Promise<void> {
    return await this.wipeUser(userId);
  }

  /** Removes every slot, the teams file and the account record of one user. */
  async wipeUser(userId: string): Promise<void> {
    await this.fs.remove(this.userDir(userId));
  }

  async listUsers(): Promise<string[]> {
    const users: string[] = [];
    for (const name of await this.fs.list(this.root)) {
      if (SAFE_ID.test(name) && (await this.listSpaces(name)).length > 0) users.push(name);
    }
    return users;
  }

  async listSpaces(userId: string): Promise<string[]> {
    // A slot that exists only as `.tmp` (a kill mid-replace) counts: loading it recovers it.
    const spaces = new Set<string>();
    for (const name of await this.fs.list(this.userDir(userId))) {
      const m = SPACE_FILE.exec(name);
      if (m?.[1]) spaces.add(m[1]);
    }
    return [...spaces];
  }

  async loadTeams(userId: string): Promise<CachedTeams | null> {
    return await this.readJson<CachedTeams>(`${this.userDir(userId)}/teams.json`, isTeams);
  }

  async saveTeams(userId: string, v: CachedTeams): Promise<void> {
    return await this.writeAtomic(`${this.userDir(userId)}/teams.json`, v);
  }

  async getAccount(userId: string): Promise<AccountRecord | null> {
    return await this.readJson<AccountRecord>(`${this.userDir(userId)}/account.json`, isAccount);
  }

  async putAccount(rec: AccountRecord): Promise<void> {
    return await this.writeAtomic(`${this.userDir(rec.userId)}/account.json`, rec);
  }
}
