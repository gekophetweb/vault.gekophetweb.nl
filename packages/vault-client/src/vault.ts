import {
  ApiError,
  FolderConflictBody,
  ItemConflictBody,
  type ApiClient,
  type FolderDto,
  type ItemDto,
} from "@vault/api-client";
import {
  VaultError,
  decryptFolderName,
  decryptItem,
  encryptFolderName,
  encryptItem,
  newItemPayload,
  reencryptItem,
  withPasswordChange,
  type ItemPayload,
} from "@vault/core";
import { v7 as uuidv7 } from "uuid";
import type {
  CachedVault,
  PendingOp,
  PendingWrite,
  PutFolderBody,
  PutItemBody,
  VaultStorage,
} from "./storage.js";

/** The part of the api client the vault needs (lets tests pass an in-memory fake). */
export type VaultApi = Pick<
  ApiClient,
  "sync" | "putItem" | "deleteItem" | "restoreItem" | "putFolder" | "deleteFolder" | "restoreFolder"
>;

export type DecryptedItem = {
  id: string;
  folderId: string | null;
  revision: number;
  updatedAt: string;
  deletedAt: string | null;
  payload: ItemPayload;
  /** Set on a conflict copy: the id of the item whose server version won. From the `conflictOf` field. */
  conflictOf?: string;
};

export type DecryptedFolder = {
  id: string;
  parentId: string | null;
  revision: number;
  updatedAt: string;
  deletedAt: string | null;
  name: string;
};

export type VaultStatus = { pending: number; lastSyncAt: string | null; lastError: string | null };
export type RejectedWrite = { id: string; op: PendingOp; message: string };
export type UnsupportedItem = { id: string; reason: string };

export type VaultOptions = {
  api: VaultApi;
  storage: VaultStorage;
  accountKey: Uint8Array;
  userId: string;
  /** Clock (tests). */
  now?: () => Date;
};

/** Thrown by every accessor and write after `lock()`. Open a new Vault to unlock. */
export class VaultLockedError extends VaultError {
  constructor() {
    super("vault_locked", "The vault is locked");
    this.name = "VaultLockedError";
  }
}

export const CONFLICT_FIELD = "conflictOf";

type PlainItem = { enc: string; payload: ItemPayload } | { enc: string; error: string };
type PlainFolder = { enc: string; name: string } | { enc: string; error: string };

const codeOf = (e: unknown): string | null => (e instanceof ApiError ? e.code : null);

function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}

/**
 * Client-side vault state and sync engine.
 *
 * Every write is applied to the local cache at once and appended to a persisted `pending` queue;
 * `sync()` pushes the queue in order and then pulls. Nothing the user wrote is dropped silently:
 * - an item PUT that loses a race (409) keeps the server's version and re-saves the local edit as
 *   a new "conflict copy" item;
 * - a PUT the server answers 404 (the row was purged) is retried as a create under the same id;
 * - network and server errors leave the queue untouched for the next `sync()`;
 * - only a `validation` rejection (quota, limits) drops a write, and it is listed in `rejected()`.
 *
 * Folder renames are last-writer-wins: on a folder 409 the write is retried once against the
 * server's current revision. A folder name is cheap to retype and a "conflict copy" of a folder
 * would be clutter; if the folder was deleted remotely the deletion wins.
 *
 * The cache in storage is ciphertext only. Decrypted payloads live in memory until `lock()`.
 */
export class Vault {
  private readonly api: VaultApi;
  private readonly storage: VaultStorage;
  private readonly userId: string;
  private readonly clock: () => Date;
  private key: Uint8Array | null;

  private revision: number;
  private readonly itemRows = new Map<string, ItemDto>();
  private readonly folderRows = new Map<string, FolderDto>();
  private pending: PendingWrite[];

  private readonly plainItems = new Map<string, PlainItem>();
  private readonly plainFolders = new Map<string, PlainFolder>();
  private snapItems: readonly DecryptedItem[] | null = null;
  private snapFolders: readonly DecryptedFolder[] | null = null;
  private snapUnsupported: readonly UnsupportedItem[] | null = null;

  private readonly listeners = new Set<() => void>();
  private running: Promise<void> | null = null;
  /** The write currently being pushed: never coalesced into. */
  private pushing: PendingWrite | null = null;
  /** The next pull must be a full one (a 409 came without the server's copy). */
  private forceFull = false;
  private saving: Promise<void> = Promise.resolve();

  private lastSyncAt: string | null = null;
  private lastError: string | null = null;
  private readonly rejectedWrites: RejectedWrite[] = [];

  private constructor(o: VaultOptions, cache: CachedVault) {
    this.api = o.api;
    this.storage = o.storage;
    this.userId = o.userId;
    this.clock = o.now ?? (() => new Date());
    this.key = o.accountKey;
    this.revision = cache.revision;
    for (const f of cache.folders) this.folderRows.set(f.id, f);
    for (const i of cache.items) this.itemRows.set(i.id, i);
    this.pending = cache.pending;
  }

  /** Loads the cache for `userId` (a cache of another user is discarded) and decrypts it. */
  static async open(o: VaultOptions): Promise<Vault> {
    const loaded = await o.storage.load();
    const fresh = !loaded || loaded.userId !== o.userId;
    const cache: CachedVault = fresh
      ? { userId: o.userId, revision: 0, folders: [], items: [], pending: [] }
      : loaded;
    const v = new Vault(o, cache);
    if (fresh) await v.persist();
    await v.decryptAll();
    return v;
  }

  // ---- accessors ----

  /** All decryptable items, trash included (see `filterItems`). Stable until the next change. */
  items(): readonly DecryptedItem[] {
    this.requireKey();
    if (!this.snapItems) {
      const out: DecryptedItem[] = [];
      for (const dto of this.itemRows.values()) {
        const p = this.plainItems.get(dto.id);
        if (!p || p.enc !== dto.payloadEnc || !("payload" in p)) continue;
        const conflictOf = p.payload.fields.find((f) => f.name === CONFLICT_FIELD)?.value;
        out.push(
          Object.freeze({
            id: dto.id,
            folderId: dto.folderId,
            revision: dto.revision,
            updatedAt: dto.updatedAt,
            deletedAt: dto.deletedAt,
            payload: p.payload,
            ...(conflictOf !== undefined ? { conflictOf } : {}),
          }),
        );
      }
      this.snapItems = Object.freeze(out);
    }
    return this.snapItems;
  }

  /** All decryptable folders, deleted ones included. Stable until the next change. */
  folders(): readonly DecryptedFolder[] {
    this.requireKey();
    if (!this.snapFolders) {
      const out: DecryptedFolder[] = [];
      for (const dto of this.folderRows.values()) {
        const p = this.plainFolders.get(dto.id);
        if (!p || p.enc !== dto.nameEnc || !("name" in p)) continue;
        out.push(
          Object.freeze({
            id: dto.id,
            parentId: dto.parentId,
            revision: dto.revision,
            updatedAt: dto.updatedAt,
            deletedAt: dto.deletedAt,
            name: p.name,
          }),
        );
      }
      this.snapFolders = Object.freeze(out);
    }
    return this.snapFolders;
  }

  /**
   * Items this client can't read: `unsupported_payload` (written by a newer app: "update the app")
   * or `decrypt` (corrupt). They stay in the cache as received and are never re-encrypted or pushed.
   */
  unsupported(): readonly UnsupportedItem[] {
    this.requireKey();
    if (!this.snapUnsupported) {
      const out: UnsupportedItem[] = [];
      for (const dto of this.itemRows.values()) {
        const p = this.plainItems.get(dto.id);
        if (p && p.enc === dto.payloadEnc && "error" in p) out.push({ id: dto.id, reason: p.error });
      }
      this.snapUnsupported = Object.freeze(out);
    }
    return this.snapUnsupported;
  }

  status(): VaultStatus {
    this.requireKey();
    return { pending: this.pending.length, lastSyncAt: this.lastSyncAt, lastError: this.lastError };
  }

  /** Writes the server refused (validation, e.g. quota). Their local state is kept. */
  rejected(): RejectedWrite[] {
    this.requireKey();
    return this.rejectedWrites.map((r) => ({ ...r }));
  }

  /** The queue of writes not yet confirmed by the server, oldest first (ciphertext only). */
  pendingWrites(): PendingWrite[] {
    this.requireKey();
    return JSON.parse(JSON.stringify(this.pending)) as PendingWrite[];
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /** Drops the account key and every decrypted value. Every accessor then throws VaultLockedError. */
  lock(): void {
    this.key = null;
    this.plainItems.clear();
    this.plainFolders.clear();
    this.changed();
  }

  // ---- writes ----

  /** Creates (`id` null) or replaces an item. Returns its id. */
  async saveItem(id: string | null, payload: ItemPayload, folderId: string | null): Promise<string> {
    const key = this.requireKey();
    const now = this.clock();
    const itemId = id ?? uuidv7();
    const existing = this.itemRows.get(itemId);
    let next = newItemPayload(payload);
    let enc;
    if (existing) {
      const prev = await this.plainPayload(key, existing);
      next = newItemPayload(withPasswordChange(prev, next, now));
      enc = await reencryptItem(key, itemId, existing.wrappedItemKey, next);
    } else {
      enc = await encryptItem(key, itemId, next);
    }
    this.requireSameKey(key);
    this.plainItems.set(itemId, { enc: enc.payloadEnc, payload: deepFreeze(next) });
    await this.enqueue({
      op: "putItem",
      id: itemId,
      body: { folderId, wrappedItemKey: enc.wrappedItemKey, payloadEnc: enc.payloadEnc },
      baseRevision: existing && existing.revision > 0 ? existing.revision : null,
      queuedAt: now.toISOString(),
    });
    return itemId;
  }

  /** Moves an item to the trash. */
  deleteItem(id: string): Promise<void> {
    return this.simpleWrite("deleteItem", id, this.itemRows.get(id));
  }

  /** Takes an item out of the trash (into no folder if its folder is gone). */
  restoreItem(id: string): Promise<void> {
    return this.simpleWrite("restoreItem", id, this.itemRows.get(id));
  }

  /** Creates (`id` null) or renames/moves a folder. Returns its id. */
  async saveFolder(id: string | null, name: string, parentId: string | null): Promise<string> {
    const key = this.requireKey();
    const now = this.clock();
    const folderId = id ?? uuidv7();
    for (let p = parentId; p !== null; p = this.folderRows.get(p)?.parentId ?? null) {
      if (p === folderId) throw new VaultError("invalid_parent", "A folder can't be moved into itself");
    }
    const existing = this.folderRows.get(folderId);
    const nameEnc = await encryptFolderName(key, folderId, name);
    this.requireSameKey(key);
    this.plainFolders.set(folderId, { enc: nameEnc, name });
    await this.enqueue({
      op: "putFolder",
      id: folderId,
      body: { parentId, nameEnc },
      baseRevision: existing && existing.revision > 0 ? existing.revision : null,
      queuedAt: now.toISOString(),
    });
    return folderId;
  }

  /** Deletes a folder; its items and subfolders move up to its parent (as the server does). */
  deleteFolder(id: string): Promise<void> {
    return this.simpleWrite("deleteFolder", id, this.folderRows.get(id));
  }

  restoreFolder(id: string): Promise<void> {
    return this.simpleWrite("restoreFolder", id, this.folderRows.get(id));
  }

  // ---- sync ----

  /**
   * Pushes the pending writes in order, then pulls. Concurrent calls share one run. A network
   * failure stops the push (the rest of the queue is kept), records `lastError` and skips the pull;
   * `unauthorized` keeps the queue and is rethrown.
   */
  sync(): Promise<void> {
    if (!this.key) return Promise.reject(new VaultLockedError());
    if (!this.running) {
      this.running = this.run().finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  private async run(): Promise<void> {
    this.lastError = null;
    try {
      if (await this.push()) await this.pull();
    } catch (e) {
      if (codeOf(e) === "unauthorized" || e instanceof VaultLockedError) {
        this.lastError ??= describe(e);
        throw e;
      }
      // A failed pull (network, server) is retried by the next sync(); nothing was lost.
      this.lastError = describe(e);
    } finally {
      if (this.key) await this.decryptAll();
      this.changed();
    }
  }

  /** Returns false when it stopped on a transient error (network, server), leaving the queue. */
  private async push(): Promise<boolean> {
    for (;;) {
      const w = this.pending[0];
      if (!w) return true;
      this.pushing = w;
      try {
        await this.pushOne(w);
      } catch (e) {
        if (codeOf(e) === "unauthorized" || e instanceof VaultLockedError) throw e;
        this.lastError = describe(e);
        return false;
      } finally {
        this.pushing = null;
      }
      this.changed();
    }
  }

  private async pushOne(w: PendingWrite): Promise<void> {
    switch (w.op) {
      case "putItem":
        return this.pushPutItem(w);
      case "putFolder":
        return this.pushPutFolder(w);
      case "deleteItem":
      case "restoreItem":
        return this.pushItemState(w);
      case "deleteFolder":
      case "restoreFolder":
        return this.pushFolderState(w);
    }
  }

  private async pushPutItem(w: Extract<PendingWrite, { op: "putItem" }>): Promise<void> {
    let body: PutItemBody = { ...w.body };
    let base = w.baseRevision;
    let recreated = false;
    let unfoldered = false;
    for (;;) {
      try {
        const dto = await this.api.putItem(w.id, { ...body, baseRevision: base });
        this.drop(w);
        this.rebase(w.id, dto.revision);
        this.acceptItem(dto);
        return this.persist();
      } catch (e) {
        const code = codeOf(e);
        if (code === "not_found" && base !== null && !recreated) {
          // The server purged it: recreate under the same id.
          recreated = true;
          base = null;
          continue;
        }
        if (code === "validation" && body.folderId !== null && /folderId/.test(errMessage(e)) && !unfoldered) {
          // Its folder is gone on the server: keep the item, in no folder.
          unfoldered = true;
          body = { ...body, folderId: null };
          continue;
        }
        if (code === "conflict") return this.forkConflict(w, body, (e as ApiError).body);
        if (code === "validation" || code === "not_found") return this.reject(w, e);
        throw e;
      }
    }
  }

  /** 409 on an item PUT: the server's copy replaces ours and our edit becomes a new item. */
  private async forkConflict(
    w: Extract<PendingWrite, { op: "putItem" }>,
    body: PutItemBody,
    errBody: unknown,
  ): Promise<void> {
    const key = this.requireKey();
    const edit = await decryptItem(key, w.id, body.wrappedItemKey, body.payloadEnc);
    const now = this.clock();
    const copyId = uuidv7();
    const copy = newItemPayload({
      ...edit,
      name: `${edit.name} (conflict ${now.toISOString()})`,
      fields: [
        ...edit.fields.filter((f) => f.name !== CONFLICT_FIELD),
        { name: CONFLICT_FIELD, value: w.id, hidden: false },
      ],
    });
    const enc = await encryptItem(key, copyId, copy);
    this.requireSameKey(key);

    this.drop(w);
    const current = ItemConflictBody.safeParse(errBody);
    if (current.success && current.data.current) {
      this.acceptItem(current.data.current);
    } else {
      // No server copy in the reply: forget ours and fetch everything on the next pull.
      this.itemRows.delete(w.id);
      this.reapply(w.id);
      this.forceFull = true;
    }
    const folderId = body.folderId !== null && this.liveFolder(body.folderId) ? body.folderId : null;
    this.plainItems.set(copyId, { enc: enc.payloadEnc, payload: deepFreeze(copy) });
    await this.enqueue({
      op: "putItem",
      id: copyId,
      body: { folderId, wrappedItemKey: enc.wrappedItemKey, payloadEnc: enc.payloadEnc },
      baseRevision: null,
      queuedAt: now.toISOString(),
    });
  }

  private async pushPutFolder(w: Extract<PendingWrite, { op: "putFolder" }>): Promise<void> {
    let body: PutFolderBody = { ...w.body };
    let base = w.baseRevision;
    let retriedConflict = false;
    let recreated = false;
    let unparented = false;
    for (;;) {
      try {
        const dto = await this.api.putFolder(w.id, { ...body, baseRevision: base });
        this.drop(w);
        this.rebase(w.id, dto.revision);
        this.acceptFolder(dto);
        return this.persist();
      } catch (e) {
        const code = codeOf(e);
        if (code === "conflict") {
          const parsed = FolderConflictBody.safeParse((e as ApiError).body);
          const current = parsed.success ? parsed.data.current : undefined;
          if (current && current.deletedAt === null && !retriedConflict) {
            // Last writer wins: overwrite the server's version.
            retriedConflict = true;
            base = current.revision;
            continue;
          }
          // Deleted remotely (or still racing): the server's state wins.
          this.drop(w);
          if (current) this.acceptFolder(current);
          else {
            this.folderRows.delete(w.id);
            this.reapply(w.id);
            this.forceFull = true;
          }
          return this.persist();
        }
        if (code === "not_found" && base !== null && !recreated) {
          recreated = true;
          base = null;
          continue;
        }
        if (code === "validation" && body.parentId !== null && /parentId/.test(errMessage(e)) && !unparented) {
          unparented = true;
          body = { ...body, parentId: null };
          continue;
        }
        if (code === "validation" || code === "not_found") return this.reject(w, e);
        throw e;
      }
    }
  }

  private async pushItemState(w: PendingWrite & { op: "deleteItem" | "restoreItem" }): Promise<void> {
    try {
      const dto = w.op === "deleteItem" ? await this.api.deleteItem(w.id) : await this.api.restoreItem(w.id);
      this.drop(w);
      this.acceptItem(dto);
      return this.persist();
    } catch (e) {
      const code = codeOf(e);
      if (code === "not_found") {
        if (w.op === "deleteItem") {
          // Already gone on the server.
          this.drop(w);
          if (!this.pending.some((p) => p.id === w.id)) {
            this.itemRows.delete(w.id);
            this.plainItems.delete(w.id);
          }
          return this.persist();
        }
        return this.recreateItem(w);
      }
      if (code === "validation") return this.reject(w, e);
      throw e;
    }
  }

  /** A restore of an item the server purged: create it again from the cached ciphertext. */
  private async recreateItem(w: PendingWrite): Promise<void> {
    const local = this.itemRows.get(w.id);
    const plain = this.plainItems.get(w.id);
    if (!local || !plain || plain.enc !== local.payloadEnc || !("payload" in plain)) {
      return this.reject(w, new VaultError("not_found", "The item no longer exists on the server"));
    }
    const folderId = local.folderId !== null && this.liveFolder(local.folderId) ? local.folderId : null;
    try {
      const dto = await this.api.putItem(w.id, {
        folderId,
        wrappedItemKey: local.wrappedItemKey,
        payloadEnc: local.payloadEnc,
        baseRevision: null,
      });
      this.drop(w);
      this.rebase(w.id, dto.revision);
      this.acceptItem(dto);
      return this.persist();
    } catch (e) {
      const code = codeOf(e);
      if (code === "validation" || code === "not_found" || code === "conflict") return this.reject(w, e);
      throw e;
    }
  }

  private async pushFolderState(w: PendingWrite & { op: "deleteFolder" | "restoreFolder" }): Promise<void> {
    try {
      const dto =
        w.op === "deleteFolder" ? await this.api.deleteFolder(w.id) : await this.api.restoreFolder(w.id);
      this.drop(w);
      this.acceptFolder(dto);
      return this.persist();
    } catch (e) {
      const code = codeOf(e);
      if (code === "not_found") {
        const local = this.folderRows.get(w.id);
        if (w.op === "restoreFolder" && local) {
          try {
            const parentId = local.parentId !== null && this.liveFolder(local.parentId) ? local.parentId : null;
            const dto = await this.api.putFolder(w.id, { parentId, nameEnc: local.nameEnc, baseRevision: null });
            this.drop(w);
            this.rebase(w.id, dto.revision);
            this.acceptFolder(dto);
            return this.persist();
          } catch (e2) {
            const c2 = codeOf(e2);
            if (c2 === "validation" || c2 === "not_found" || c2 === "conflict") return this.reject(w, e2);
            throw e2;
          }
        }
        this.drop(w);
        if (!this.pending.some((p) => p.id === w.id)) {
          this.folderRows.delete(w.id);
          this.plainFolders.delete(w.id);
        }
        return this.persist();
      }
      if (code === "validation") return this.reject(w, e);
      throw e;
    }
  }

  private async pull(): Promise<void> {
    const res = await this.api.sync(this.forceFull ? 0 : this.revision);
    if (res.reset) {
      this.itemRows.clear();
      this.folderRows.clear();
    }
    for (const f of res.folders) {
      const cur = this.folderRows.get(f.id);
      if (!cur || f.revision > cur.revision) this.folderRows.set(f.id, f);
    }
    for (const i of res.items) {
      const cur = this.itemRows.get(i.id);
      if (!cur || i.revision > cur.revision) this.itemRows.set(i.id, i);
    }
    this.revision = res.revision;
    this.forceFull = false;
    // Writes still queued (made during the pull) stay visible and are pushed next time.
    for (const w of this.pending) this.applyLocal(w);
    this.lastSyncAt = this.clock().toISOString();
    await this.persist();
  }

  // ---- local state ----

  private async simpleWrite(
    op: "deleteItem" | "restoreItem" | "deleteFolder" | "restoreFolder",
    id: string,
    existing: { revision: number } | undefined,
  ): Promise<void> {
    this.requireKey();
    if (!existing) throw new VaultError("not_found", "No such " + (op.endsWith("Item") ? "item" : "folder"));
    await this.enqueue({
      op,
      id,
      baseRevision: existing.revision > 0 ? existing.revision : null,
      queuedAt: this.clock().toISOString(),
    });
  }

  /**
   * Appends a write (applied locally at once) and saves. A PUT directly following a PUT of the same
   * id replaces it, keeping the earlier base revision, unless that one is being pushed right now.
   */
  private async enqueue(w: PendingWrite): Promise<void> {
    if (w.op === "putItem" || w.op === "putFolder") {
      let last = -1;
      for (let i = this.pending.length - 1; i >= 0; i--) {
        if (this.pending[i]!.id === w.id) {
          last = i;
          break;
        }
      }
      const prev = this.pending[last];
      if (prev && prev.op === w.op && prev !== this.pushing) {
        this.pending.splice(last, 1);
        w.baseRevision = prev.baseRevision;
      }
    }
    this.pending.push(w);
    this.applyLocal(w);
    this.changed();
    await this.persist();
  }

  /** Applies a (pending) write to the local rows, mirroring what the server will do. */
  private applyLocal(w: PendingWrite): void {
    switch (w.op) {
      case "putItem": {
        const cur = this.itemRows.get(w.id);
        this.itemRows.set(w.id, {
          id: w.id,
          folderId: w.body.folderId,
          wrappedItemKey: w.body.wrappedItemKey,
          payloadEnc: w.body.payloadEnc,
          revision: cur?.revision ?? 0,
          updatedAt: w.queuedAt,
          deletedAt: cur?.deletedAt ?? null,
        });
        return;
      }
      case "deleteItem":
      case "restoreItem": {
        const cur = this.itemRows.get(w.id);
        if (!cur) return;
        if (w.op === "deleteItem") {
          if (cur.deletedAt === null) this.itemRows.set(w.id, { ...cur, deletedAt: w.queuedAt, updatedAt: w.queuedAt });
        } else if (cur.deletedAt !== null) {
          const folderId = cur.folderId !== null && this.liveFolder(cur.folderId) ? cur.folderId : null;
          this.itemRows.set(w.id, { ...cur, deletedAt: null, folderId, updatedAt: w.queuedAt });
        }
        return;
      }
      case "putFolder": {
        const cur = this.folderRows.get(w.id);
        this.folderRows.set(w.id, {
          id: w.id,
          parentId: w.body.parentId,
          nameEnc: w.body.nameEnc,
          revision: cur?.revision ?? 0,
          updatedAt: w.queuedAt,
          deletedAt: cur?.deletedAt ?? null,
        });
        return;
      }
      case "deleteFolder": {
        const cur = this.folderRows.get(w.id);
        if (!cur || cur.deletedAt !== null) return;
        for (const it of this.itemRows.values()) {
          if (it.folderId === w.id && it.deletedAt === null) this.itemRows.set(it.id, { ...it, folderId: cur.parentId });
        }
        for (const f of this.folderRows.values()) {
          if (f.parentId === w.id && f.deletedAt === null) this.folderRows.set(f.id, { ...f, parentId: cur.parentId });
        }
        this.folderRows.set(w.id, { ...cur, deletedAt: w.queuedAt, updatedAt: w.queuedAt });
        return;
      }
      case "restoreFolder": {
        const cur = this.folderRows.get(w.id);
        if (!cur || cur.deletedAt === null) return;
        const parentId = cur.parentId !== null && this.liveFolder(cur.parentId) ? cur.parentId : null;
        this.folderRows.set(w.id, { ...cur, deletedAt: null, parentId, updatedAt: w.queuedAt });
        return;
      }
    }
  }

  /** Stores a server copy, then re-applies any later queued writes for that id on top. */
  private acceptItem(dto: ItemDto): void {
    this.itemRows.set(dto.id, dto);
    this.reapply(dto.id);
  }

  private acceptFolder(dto: FolderDto): void {
    this.folderRows.set(dto.id, dto);
    this.reapply(dto.id);
  }

  private reapply(id: string): void {
    for (const w of this.pending) if (w.id === id) this.applyLocal(w);
  }

  /** Later queued PUTs of an id the server just accepted build on the new revision. */
  private rebase(id: string, revision: number): void {
    for (const w of this.pending) {
      if (w.id === id && (w.op === "putItem" || w.op === "putFolder")) w.baseRevision = revision;
    }
  }

  private drop(w: PendingWrite): void {
    const i = this.pending.indexOf(w);
    if (i >= 0) this.pending.splice(i, 1);
  }

  /** A validation rejection: drop the write, keep the local state, tell the UI. */
  private reject(w: PendingWrite, e: unknown): Promise<void> {
    const message = errMessage(e);
    this.drop(w);
    this.rejectedWrites.push({ id: w.id, op: w.op, message });
    this.lastError = message;
    return this.persist();
  }

  private liveFolder(id: string): boolean {
    const f = this.folderRows.get(id);
    return !!f && f.deletedAt === null;
  }

  /** The decrypted payload of a cached item; throws for items this client can't edit. */
  private async plainPayload(key: Uint8Array, dto: ItemDto): Promise<ItemPayload> {
    const p = this.plainItems.get(dto.id);
    if (p && p.enc === dto.payloadEnc) {
      if ("payload" in p) return p.payload;
      throw new VaultError(p.error, "This item can't be edited by this version of the app");
    }
    return decryptItem(key, dto.id, dto.wrappedItemKey, dto.payloadEnc);
  }

  /** Decrypts every row whose ciphertext changed since it was last decrypted. */
  private async decryptAll(): Promise<void> {
    const key = this.requireKey();
    let changed = false;
    for (const dto of [...this.itemRows.values()]) {
      if (this.plainItems.get(dto.id)?.enc === dto.payloadEnc) continue;
      let entry: PlainItem;
      try {
        entry = { enc: dto.payloadEnc, payload: deepFreeze(await decryptItem(key, dto.id, dto.wrappedItemKey, dto.payloadEnc)) };
      } catch (e) {
        entry = { enc: dto.payloadEnc, error: e instanceof VaultError ? e.code : "decrypt" };
      }
      if (this.key !== key) return;
      if (this.itemRows.get(dto.id)?.payloadEnc !== dto.payloadEnc) continue;
      this.plainItems.set(dto.id, entry);
      changed = true;
    }
    for (const dto of [...this.folderRows.values()]) {
      if (this.plainFolders.get(dto.id)?.enc === dto.nameEnc) continue;
      let entry: PlainFolder;
      try {
        entry = { enc: dto.nameEnc, name: await decryptFolderName(key, dto.id, dto.nameEnc) };
      } catch (e) {
        entry = { enc: dto.nameEnc, error: e instanceof VaultError ? e.code : "decrypt" };
      }
      if (this.key !== key) return;
      if (this.folderRows.get(dto.id)?.nameEnc !== dto.nameEnc) continue;
      this.plainFolders.set(dto.id, entry);
      changed = true;
    }
    for (const id of this.plainItems.keys()) if (!this.itemRows.has(id)) this.plainItems.delete(id);
    for (const id of this.plainFolders.keys()) if (!this.folderRows.has(id)) this.plainFolders.delete(id);
    if (changed) this.changed();
  }

  /** Saves the cache (ciphertext only). Saves run one after another, in call order. */
  private persist(): Promise<void> {
    const snapshot: CachedVault = {
      userId: this.userId,
      revision: this.revision,
      folders: [...this.folderRows.values()],
      items: [...this.itemRows.values()],
      pending: this.pending.map((w) => ({ ...w })),
    };
    const run = this.saving.then(() => this.storage.save(snapshot));
    this.saving = run.catch(() => undefined);
    return run;
  }

  private changed(): void {
    this.snapItems = null;
    this.snapFolders = null;
    this.snapUnsupported = null;
    for (const fn of [...this.listeners]) {
      try {
        fn();
      } catch {
        // A listener's failure must not break the vault.
      }
    }
  }

  private requireKey(): Uint8Array {
    if (!this.key) throw new VaultLockedError();
    return this.key;
  }

  private requireSameKey(key: Uint8Array): void {
    if (this.key !== key) throw new VaultLockedError();
  }
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function describe(e: unknown): string {
  if (e instanceof ApiError) return e.code === "network" ? e.message : `${e.code}: ${e.message}`;
  if (e instanceof VaultError) return e.message;
  return "Network error: " + errMessage(e);
}

// ---- search ----

/** The lower-cased host of a URL-ish string, parsed by hand (no WHATWG URL in this package). */
export function urlHost(url: string): string {
  let s = url.trim().toLowerCase();
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  s = s.split(/[/?#]/)[0] ?? "";
  const at = s.lastIndexOf("@");
  if (at >= 0) s = s.slice(at + 1);
  if (s.startsWith("[")) return s.slice(1, s.indexOf("]") >= 0 ? s.indexOf("]") : undefined);
  return s.replace(/:\d*$/, "");
}

/**
 * Items whose name, username or URL host contains `query` (case-insensitive). Deleted items are
 * left out unless `includeDeleted`. An empty query matches every (live) item.
 */
export function filterItems(
  items: readonly DecryptedItem[],
  query: string,
  opts: { includeDeleted?: boolean } = {},
): DecryptedItem[] {
  const q = query.trim().toLowerCase();
  return items.filter((i) => {
    if (i.deletedAt !== null && !opts.includeDeleted) return false;
    if (q === "") return true;
    const p = i.payload;
    return (
      p.name.toLowerCase().includes(q) ||
      (p.username?.toLowerCase().includes(q) ?? false) ||
      p.urls.some((u) => urlHost(u.url).includes(q))
    );
  });
}
