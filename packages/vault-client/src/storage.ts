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

/**
 * A local write not yet confirmed by the server. `baseRevision` is the server revision the write
 * was made against (null for a create); deletes and restores carry it for information only.
 */
export type PendingWrite =
  | { op: "putItem"; id: string; body: PutItemBody; baseRevision: number | null; queuedAt: string }
  | { op: "putFolder"; id: string; body: PutFolderBody; baseRevision: number | null; queuedAt: string }
  | StateWrite;

/** A delete or restore (one union member per op, so `switch (w.op)` narrows). */
type StateWrite = {
  [K in "deleteItem" | "restoreItem" | "deleteFolder" | "restoreFolder"]: {
    op: K;
    id: string;
    baseRevision: number | null;
    queuedAt: string;
  };
}["deleteItem" | "restoreItem" | "deleteFolder" | "restoreFolder"];

/**
 * The offline cache. Ciphertext only: it holds no plaintext and no keys, so it can be written to
 * IndexedDB / disk as is. `folders` and `items` include local, not yet pushed, writes.
 */
export type CachedVault = {
  userId: string;
  /** Server revision of the last pull. */
  revision: number;
  folders: FolderDto[];
  items: ItemDto[];
  pending: PendingWrite[];
};

export interface VaultStorage {
  load(): Promise<CachedVault | null>;
  save(v: CachedVault): Promise<void>;
  clear(): Promise<void>;
}

const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Keeps the cache in memory (tests). Stores deep copies, like a real serializing store would. */
export class MemoryStorage implements VaultStorage {
  private data: CachedVault | null;

  constructor(initial: CachedVault | null = null) {
    this.data = initial ? copy(initial) : null;
  }

  async load(): Promise<CachedVault | null> {
    return this.data ? copy(this.data) : null;
  }

  async save(v: CachedVault): Promise<void> {
    this.data = copy(v);
  }

  async clear(): Promise<void> {
    this.data = null;
  }

  /** A copy of what is currently stored. */
  snapshot(): CachedVault | null {
    return this.data ? copy(this.data) : null;
  }
}
