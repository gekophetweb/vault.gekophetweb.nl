import type { FolderDto, ItemDto } from "@vault/api-client";

export type PendingOp =
  | "putItem"
  | "deleteItem"
  | "restoreItem"
  | "putFolder"
  | "deleteFolder"
  | "restoreFolder";

/** The encrypted fields of a queued item PUT (ciphertext only). */
export type PutItemBody = { folderId: string | null; wrappedItemKey: string; payloadEnc: string };
/** The encrypted fields of a queued folder PUT (ciphertext only). */
export type PutFolderBody = { parentId: string | null; nameEnc: string };

type StateOp = "deleteItem" | "restoreItem" | "deleteFolder" | "restoreFolder";

/** A delete or restore (one union member per op, so `switch (w.op)` narrows). */
type StateWrite = {
  [K in StateOp]: { op: K; id: string; baseRevision: number | null; queuedAt: string };
}[StateOp];

/**
 * A local write not yet confirmed by the server. `baseRevision` is the server revision the write
 * was made against (null for a create); deletes and restores carry it for information only.
 */
export type PendingWrite =
  | { op: "putItem"; id: string; body: PutItemBody; baseRevision: number | null; queuedAt: string }
  | { op: "putFolder"; id: string; body: PutFolderBody; baseRevision: number | null; queuedAt: string }
  | StateWrite;

/**
 * A write the server refused for good (validation: quota, limits ...), or a folder rename that lost
 * to a remote delete. It is no longer pushed but still applied locally (the row shows `localOnly`)
 * until the user saves that row again or calls `discardRejected(id)`. `message` is the server's.
 */
export type RejectedEntry = { id: string; op: PendingOp; message: string; at: string; write: PendingWrite };

/**
 * One user's offline cache. Ciphertext only: it holds no plaintext and no keys, so it can be
 * written to IndexedDB / disk as is. `folders` and `items` are the server's copies as last seen;
 * local changes live in `pending` (and `rejected`) and are applied on top when the vault opens.
 */
export type CachedVault = {
  userId: string;
  /** Server revision of the last pull. */
  revision: number;
  /** The server's sync epoch at the last pull (absent in caches written before epochs existed). */
  epoch?: string;
  folders: FolderDto[];
  items: ItemDto[];
  pending: PendingWrite[];
  rejected: RejectedEntry[];
};

/**
 * Offline caches, one slot per user. A vault only ever reads and writes its own user's slot.
 *
 * Contract: single writer per user per storage. At most one open Vault may write a given user's
 * slot in a given storage at a time; two writers would overwrite each other's queue. Apps with
 * several windows or tabs over one storage must guard this themselves (the web app holds a Web
 * Lock per user for the open vault's lifetime). `save` replaces the whole slot; `load` returns
 * what the last `save` stored (or null); `clear` removes the slot.
 */
export interface VaultStorage {
  load(userId: string): Promise<CachedVault | null>;
  save(userId: string, v: CachedVault): Promise<void>;
  clear(userId: string): Promise<void>;
  listUsers(): Promise<string[]>;
}

const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Keeps the caches in memory (tests). Stores deep copies, like a real serializing store would. */
export class MemoryStorage implements VaultStorage {
  private readonly slots = new Map<string, CachedVault>();

  constructor(initial: CachedVault[] = []) {
    for (const v of initial) this.slots.set(v.userId, copy(v));
  }

  async load(userId: string): Promise<CachedVault | null> {
    const v = this.slots.get(userId);
    return v ? copy(v) : null;
  }

  async save(userId: string, v: CachedVault): Promise<void> {
    this.slots.set(userId, copy(v));
  }

  async clear(userId: string): Promise<void> {
    this.slots.delete(userId);
  }

  async listUsers(): Promise<string[]> {
    return [...this.slots.keys()];
  }

  /** A copy of what is stored for `userId`. */
  snapshot(userId: string): CachedVault | null {
    const v = this.slots.get(userId);
    return v ? copy(v) : null;
  }

  /** A copy of every slot. */
  all(): CachedVault[] {
    return [...this.slots.values()].map(copy);
  }
}
