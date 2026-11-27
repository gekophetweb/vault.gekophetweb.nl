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
  RejectedEntry,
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
  /**
   * Opaque identity of this exact version of the row (no plaintext). It changes whenever the
   * item's content changes (every save re-encrypts), locally or remotely, but not when the server merely
   * acknowledges a local write. Compare two snapshots' `version` to see whether a row changed.
   */
  version: string;
  /** Set on a conflict copy: the id of the item whose server version won. From the CONFLICT_FIELD field. */
  conflictOf?: string;
  /** True while a write to this row was refused by the server (see `rejected()`). */
  localOnly?: true;
};

export type DecryptedFolder = {
  id: string;
  parentId: string | null;
  revision: number;
  updatedAt: string;
  deletedAt: string | null;
  name: string;
  /** Opaque identity of this exact version of the row (see DecryptedItem.version). */
  version: string;
  localOnly?: true;
};

/**
 * The snapshot an edit was made from (`saveItem`/`saveFolder` `builtOn`). When the row changed
 * since, on another device included, the save becomes a conflict copy instead of an overwrite.
 */
export type SaveOptions<T> = { builtOn?: T };

/** Ciphertext changes on every encryption, so it identifies a version without revealing content. */
const itemVersion = (dto: ItemDto) => dto.payloadEnc;
const folderVersion = (dto: FolderDto) => `${dto.parentId ?? ""}~${dto.nameEnc}`;

export type SyncError = { code: string; message: string; at: string };

export type VaultStatus = {
  pending: number;
  rejected: number;
  syncing: boolean;
  lastSyncAt: string | null;
  /** The last failure. Only a fully successful sync run clears it. */
  lastError: SyncError | null;
  /** Sync runs in a row that failed on a network, server, client or storage error. */
  consecutiveFailures: number;
};
export type RejectedWrite = { id: string; op: PendingOp; message: string; at: string };
export type UnsupportedItem = { id: string; reason: string };

export type VaultOptions = {
  api: VaultApi;
  storage: VaultStorage;
  accountKey: Uint8Array;
  userId: string;
  /** Clock (tests). */
  now?: () => Date;
};

/** Thrown by plaintext accessors and writes after `lock()`, until `unlock()`. */
export class VaultLockedError extends VaultError {
  constructor() {
    super("vault_locked", "The vault is locked");
    this.name = "VaultLockedError";
  }
}

/** The storage adapter failed to save the cache. */
export class VaultStorageError extends VaultError {
  constructor(cause: unknown) {
    super("storage_error", "Saving the offline cache failed: " + errMessage(cause));
    this.name = "VaultStorageError";
  }
}

/**
 * Reserved item field marking a conflict copy; its value is the id of the original item.
 * The `vault:` prefix keeps it apart from fields users name themselves.
 */
export const CONFLICT_FIELD = "vault:conflictOf";

export const FOLDER_DELETED_MESSAGE = "folder was deleted on another device";

/** Sync runs started back to back by one `sync()` call while edits keep arriving. */
const MAX_RUNS = 3;
/** Queued writes between saves inside Vault.batch. */
const BATCH_CHECKPOINT = 200;
/** Acks between cache saves while a push runs (see Vault.push). */
const PUSH_PERSIST_EVERY = 50;

/**
 * After this many failed runs in a row on anything but a plain network error (a proxy answering
 * garbage, a server bug ...) `lastError.code` becomes "stuck", so the UI can say "sync is stuck,
 * contact support". The queue is still kept.
 */
const STUCK_AFTER = 5;

type PlainItem = { enc: string; payload: ItemPayload } | { enc: string; error: string };
type PlainFolder = { enc: string; name: string } | { enc: string; error: string };
type PutItemWrite = Extract<PendingWrite, { op: "putItem" }>;
type PutFolderWrite = Extract<PendingWrite, { op: "putFolder" }>;

/** Why a push stopped. `pull`: the server answered (or we just need the key), so still pull. */
type Stop = { error: SyncError; pull: boolean; failure: boolean };

function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}

/** A server verdict: an ApiError whose body the server itself produced. */
const verdict = (e: unknown): e is ApiError => e instanceof ApiError && e.serverBody;

/** A write the server refused for good: only its own 400/413 validation answers. */
const isPermanent = (e: ApiError) => e.code === "validation" && (e.status === 400 || e.status === 413);

/**
 * Client-side vault state and sync engine.
 *
 * State is kept as the server's rows (as last seen) plus an overlay of local writes: the `pending`
 * queue, and writes the server refused (`rejected`). What the accessors show is the overlay applied
 * to the server rows, so a pull or a reset never hides a local edit, and discarding a refused write
 * simply reveals the server copy again.
 *
 * `sync()` pushes the queue in order and then pulls. Nothing the user wrote is dropped silently:
 * - an item PUT that loses a race (409) keeps the server's version and re-saves the local edit as
 *   a new "conflict copy" item (a 409 that shows our own write committed is just an ack);
 * - a PUT the server answers 404 (the row was purged) is retried as a create under the same id;
 * - network, server, client and storage errors leave the queue untouched for the next `sync()`;
 * - only the server's own 400/413 `validation` answer refuses a write; it stays applied locally
 *   (`localOnly`) and is listed in `rejected()` until saved again or discarded;
 * - after a server rollback, local rows the server lost are queued again.
 *
 * Folder renames are last-writer-wins: on a folder 409 the write is retried once against the
 * server's current revision. A folder name is cheap to retype and a "conflict copy" of a folder
 * would be clutter. If the folder was deleted remotely, the rename is listed in `rejected()`.
 *
 * The cache in storage is ciphertext only. Decrypted values live in memory until `lock()`. Rows
 * are decrypted eagerly but incrementally: only when their ciphertext changed.
 */
export class Vault {
  private readonly api: VaultApi;
  private readonly storage: VaultStorage;
  private readonly userId: string;
  private readonly clock: () => Date;
  private key: Uint8Array | null;
  private batchDepth = 0;
  private batchDirty = false;
  private batchQueued = 0;
  /** Keys dropped by lock(), wiped once no operation holds them (see usingKey). */
  private retired: Uint8Array[] = [];
  private keyUsers = 0;
  /** Operations running under usingKey (saves, decrypts, conflict copies): idle() waits for them. */
  private readonly inFlight = new Set<Promise<unknown>>();
  /** Set by close(): nothing is queued or saved any more. */
  private closed = false;

  private revision: number;
  /** The server's sync epoch at the last pull; sent with `since` so a restore forces a reset. */
  private epoch: string | undefined;
  /** The server's copies, as last seen. */
  private readonly srvItems = new Map<string, ItemDto>();
  private readonly srvFolders = new Map<string, FolderDto>();
  private pending: PendingWrite[];
  private rejectedEntries: RejectedEntry[];
  /** Server rows with the overlay applied. */
  private viewItems = new Map<string, ItemDto>();
  private viewFolders = new Map<string, FolderDto>();

  private readonly plainItems = new Map<string, PlainItem>();
  private readonly plainFolders = new Map<string, PlainFolder>();
  private snapItems: readonly DecryptedItem[] | null = null;
  private snapFolders: readonly DecryptedFolder[] | null = null;
  private snapUnsupported: readonly UnsupportedItem[] | null = null;

  private readonly listeners = new Set<() => void>();
  private running: Promise<void> | null = null;
  /** The write currently being pushed: never coalesced into. */
  private pushing: PendingWrite | null = null;
  /** While a push runs, ack saves are coalesced (see push). */
  private inPush = false;
  private unsavedAcks = 0;
  /** The next pull must be a full one (a 409 came without the server's copy). */
  private forceFull = false;
  private saving: Promise<void> = Promise.resolve();

  private lastSyncAt: string | null = null;
  private lastError: SyncError | null = null;
  private consecutiveFailures = 0;
  private rejectedThisRun = 0;

  private constructor(o: VaultOptions, cache: CachedVault) {
    this.api = o.api;
    this.storage = o.storage;
    this.userId = o.userId;
    this.clock = o.now ?? (() => new Date());
    // Our own copy: lock() wipes it, so the caller may wipe theirs as soon as open() returns.
    this.key = o.accountKey.slice();
    this.revision = cache.revision;
    this.epoch = cache.epoch;
    for (const f of cache.folders) this.srvFolders.set(f.id, f);
    for (const i of cache.items) this.srvItems.set(i.id, i);
    this.pending = cache.pending;
    this.rejectedEntries = cache.rejected ?? [];
    this.rebuildView();
  }

  /** Loads this user's cache slot (other users' slots are never read or written) and decrypts it. */
  static async open(o: VaultOptions): Promise<Vault> {
    const loaded = await o.storage.load(o.userId);
    const fresh = !loaded || loaded.userId !== o.userId;
    const cache: CachedVault = fresh
      ? { userId: o.userId, revision: 0, folders: [], items: [], pending: [], rejected: [] }
      : loaded;
    const v = new Vault(o, cache);
    if (fresh) await v.persist();
    await v.decryptAll();
    return v;
  }

  /** Queue counts for a user without opening the vault (no key needed), e.g. for a lock screen. */
  static async peekStatus(storage: VaultStorage, userId: string): Promise<{ pending: number; rejected: number }> {
    const c = await storage.load(userId);
    if (!c || c.userId !== userId) return { pending: 0, rejected: 0 };
    return { pending: c.pending.length, rejected: (c.rejected ?? []).length };
  }

  // ---- accessors ----

  /** All decryptable items, trash included (see `filterItems`). Stable until the next change. */
  items(): readonly DecryptedItem[] {
    this.requireKey();
    if (!this.snapItems) {
      const local = this.localOnlyIds();
      const out: DecryptedItem[] = [];
      for (const dto of this.viewItems.values()) {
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
            version: itemVersion(dto),
            ...(conflictOf !== undefined ? { conflictOf } : {}),
            ...(local.has(dto.id) ? { localOnly: true as const } : {}),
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
      const local = this.localOnlyIds();
      const out: DecryptedFolder[] = [];
      for (const dto of this.viewFolders.values()) {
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
            version: folderVersion(dto),
            ...(local.has(dto.id) ? { localOnly: true as const } : {}),
          }),
        );
      }
      this.snapFolders = Object.freeze(out);
    }
    return this.snapFolders;
  }

  /**
   * Items this client can't read: `unsupported_payload` (written by a newer app: "update the app")
   * or `decrypt` (corrupt). They stay in the cache as received and are never re-encrypted.
   */
  unsupported(): readonly UnsupportedItem[] {
    this.requireKey();
    if (!this.snapUnsupported) {
      const out: UnsupportedItem[] = [];
      for (const dto of this.viewItems.values()) {
        const p = this.plainItems.get(dto.id);
        if (p && p.enc === dto.payloadEnc && "error" in p) out.push({ id: dto.id, reason: p.error });
      }
      this.snapUnsupported = Object.freeze(out);
    }
    return this.snapUnsupported;
  }

  /**
   * Resolves once a running sync, every operation in flight (a save still encrypting included) and
   * every queued cache save have finished (never rejects).
   */
  async idle(): Promise<void> {
    for (;;) {
      await Promise.allSettled([...this.inFlight]);
      await this.running?.catch(() => undefined);
      await this.saving;
      if (this.inFlight.size === 0 && !this.running) return;
    }
  }

  /**
   * Ends this vault for good (sign-out, account wipe, another tab taking over): locks it, and from
   * now on nothing is queued or written to storage. A save still in flight rejects with
   * VaultLockedError and its write is dropped. Await `idle()` afterwards before clearing storage.
   */
  close(): void {
    this.closed = true;
    this.lock();
  }

  /** True after `close()`. */
  isClosed(): boolean {
    return this.closed;
  }

  /** Works while locked (holds no secrets). */
  status(): VaultStatus {
    return {
      pending: this.pending.length,
      rejected: this.rejectedEntries.length,
      syncing: this.running !== null,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError ? { ...this.lastError } : null,
      consecutiveFailures: this.consecutiveFailures,
    };
  }

  /** Writes the server refused (quota, limits ...). Their rows show `localOnly`. Works while locked. */
  rejected(): RejectedWrite[] {
    return this.rejectedEntries.map(({ id, op, message, at }) => ({ id, op, message, at }));
  }

  /** The queue of writes not yet confirmed by the server, oldest first (ciphertext only). Works while locked. */
  pendingWrites(): PendingWrite[] {
    return JSON.parse(JSON.stringify(this.pending)) as PendingWrite[];
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /** Drops the account key and every decrypted value. Plaintext accessors and writes then throw. */
  lock(): void {
    if (this.key) this.retired.push(this.key);
    this.key = null;
    this.wipeRetired();
    this.plainItems.clear();
    this.plainFolders.clear();
    this.changed();
  }

  /** Takes the account key back (after `lock()`) and decrypts the cache again. */
  async unlock(accountKey: Uint8Array): Promise<void> {
    if (this.closed) throw new VaultLockedError();
    if (this.key) this.retired.push(this.key);
    this.key = accountKey.slice();
    await this.decryptAll();
    this.changed();
  }

  // ---- writes ----

  /**
   * Creates (`id` null) or replaces an item. Returns its id. Clears a refused write of this item.
   * If the vault is locked while encrypting, the ciphertext is still queued, then VaultLockedError.
   */
  saveItem(
    id: string | null,
    payload: ItemPayload,
    folderId: string | null,
    opts: SaveOptions<DecryptedItem> = {},
  ): Promise<string> {
    return this.usingKey(() => this.saveItemNow(id, payload, folderId, opts));
  }

  private async saveItemNow(
    id: string | null,
    payload: ItemPayload,
    folderId: string | null,
    opts: SaveOptions<DecryptedItem>,
  ): Promise<string> {
    const key = this.requireKey();
    const now = this.clock();
    const itemId = id ?? uuidv7();
    const existing = this.viewItems.get(itemId);
    const b = opts.builtOn;
    if (b && b.id !== itemId) throw new VaultError("invalid_argument", "builtOn is a different item");
    // What the user is editing: the snapshot the edit started from (`builtOn`, e.g. an editor
    // opened minutes ago), else the row as it is now (captured before any await).
    const seen = b ? (b.revision > 0 ? b.revision : null) : this.seenBase(itemId, existing);
    const seenVersion = b ? b.version : existing ? itemVersion(existing) : undefined;
    let next = newItemPayload(payload);
    let enc;
    if (existing) {
      const prev = await this.plainPayload(key, existing);
      next = newItemPayload(withPasswordChange(prev, next, now));
      enc = await reencryptItem(key, itemId, existing.wrappedItemKey, next);
    } else {
      enc = await encryptItem(key, itemId, next);
    }
    const locked = this.key !== key;
    if (!locked) this.plainItems.set(itemId, { enc: enc.payloadEnc, payload: deepFreeze(next) });
    const srv = this.srvItems.get(itemId);
    const baseRevision = this.builtOnBase(itemId, seen, srv && itemVersion(srv) === seenVersion ? srv : undefined);
    if (this.clearRejected(itemId)) this.rebuildView();
    await this.enqueue({
      op: "putItem",
      id: itemId,
      body: { folderId, wrappedItemKey: enc.wrappedItemKey, payloadEnc: enc.payloadEnc },
      baseRevision,
      queuedAt: now.toISOString(),
    });
    if (locked) throw new VaultLockedError();
    return itemId;
  }

  /** Moves an item to the trash. */
  deleteItem(id: string): Promise<void> {
    return this.simpleWrite("deleteItem", id, this.viewItems.has(id), this.srvItems.get(id));
  }

  /** Takes an item out of the trash (into no folder if its folder is gone). */
  restoreItem(id: string): Promise<void> {
    return this.simpleWrite("restoreItem", id, this.viewItems.has(id), this.srvItems.get(id));
  }

  /** Creates (`id` null) or renames/moves a folder. Returns its id. Clears a refused write of it. */
  saveFolder(
    id: string | null,
    name: string,
    parentId: string | null,
    opts: SaveOptions<DecryptedFolder> = {},
  ): Promise<string> {
    return this.usingKey(() => this.saveFolderNow(id, name, parentId, opts));
  }

  private async saveFolderNow(
    id: string | null,
    name: string,
    parentId: string | null,
    opts: SaveOptions<DecryptedFolder>,
  ): Promise<string> {
    const key = this.requireKey();
    const now = this.clock();
    const folderId = id ?? uuidv7();
    for (let p = parentId; p !== null; p = this.viewFolders.get(p)?.parentId ?? null) {
      if (p === folderId) throw new VaultError("invalid_parent", "A folder can't be moved into itself");
    }
    const existing = this.viewFolders.get(folderId);
    const b = opts.builtOn;
    if (b && b.id !== folderId) throw new VaultError("invalid_argument", "builtOn is a different folder");
    const seen = b ? (b.revision > 0 ? b.revision : null) : this.seenBase(folderId, existing);
    const seenVersion = b ? b.version : existing ? folderVersion(existing) : undefined;
    const nameEnc = await encryptFolderName(key, folderId, name);
    const locked = this.key !== key;
    if (!locked) this.plainFolders.set(folderId, { enc: nameEnc, name });
    const srv = this.srvFolders.get(folderId);
    const unchanged = srv && folderVersion(srv) === seenVersion;
    const baseRevision = this.builtOnBase(folderId, seen, unchanged ? srv : undefined);
    if (this.clearRejected(folderId)) this.rebuildView();
    await this.enqueue({
      op: "putFolder",
      id: folderId,
      body: { parentId, nameEnc },
      baseRevision,
      queuedAt: now.toISOString(),
    });
    if (locked) throw new VaultLockedError();
    return folderId;
  }

  /** Deletes a folder; its items and subfolders move up to its parent (as the server does). */
  deleteFolder(id: string): Promise<void> {
    return this.simpleWrite("deleteFolder", id, this.viewFolders.has(id), this.srvFolders.get(id));
  }

  restoreFolder(id: string): Promise<void> {
    return this.simpleWrite("restoreFolder", id, this.viewFolders.has(id), this.srvFolders.get(id));
  }

  /**
   * Forgets the refused writes of a row: it goes back to the last server copy, or disappears if
   * it was never synced. Needs no key, so it also works while locked.
   */
  async discardRejected(id: string): Promise<void> {
    if (!this.clearRejected(id)) return;
    this.rebuildView();
    this.changed();
    await this.persist();
    await this.decryptAll();
  }

  // ---- sync ----

  /**
   * Pushes the pending writes in order, then pulls. Concurrent calls share one run; edits made
   * during a run get a follow-up run (at most 3 in all). Works while locked, except that a 409
   * needing a conflict copy waits (the push stops there) until `unlock()`.
   *
   * Failures are recorded in `status()` and do not reject: a network, client or storage error
   * stops the push and skips the pull; a server error (`internal`, `rate_limited`) stops the push
   * but still pulls. `unauthorized` keeps the queue and is rethrown.
   */
  sync(): Promise<void> {
    if (this.closed && !this.running) return Promise.resolve();
    if (!this.running) {
      this.running = (async () => {
        try {
          for (let i = 0; i < MAX_RUNS; i++) {
            const ok = await this.runOnce();
            if (!ok || this.pending.length === 0) break;
          }
        } finally {
          this.running = null;
          this.changed();
        }
      })();
      this.changed();
    }
    return this.running;
  }

  /** One push + pull. True when it completed without stopping. */
  private async runOnce(): Promise<boolean> {
    this.rejectedThisRun = 0;
    let stop: Stop | null = null;
    try {
      stop = await this.push();
      if (!stop || stop.pull) {
        try {
          await this.pull();
        } catch (e) {
          if (codeOf(e) === "unauthorized") throw e;
          stop = { error: this.errorOf(e), pull: false, failure: true };
        }
      }
    } catch (e) {
      this.lastError = this.errorOf(e);
      this.consecutiveFailures++;
      throw e;
    } finally {
      if (this.key) await this.decryptAll().catch(() => undefined);
    }
    if (stop) {
      if (stop.failure) this.consecutiveFailures++;
      const stuck =
        stop.failure && this.consecutiveFailures >= STUCK_AFTER && stop.error.code !== "network";
      this.lastError = stuck
        ? { code: "stuck", message: `${stop.error.code}: ${stop.error.message}`, at: stop.error.at }
        : stop.error;
      return false;
    }
    this.consecutiveFailures = 0;
    if (this.rejectedThisRun === 0) this.lastError = null;
    return true;
  }

  private errorOf(e: unknown): SyncError {
    const at = this.clock().toISOString();
    if (e instanceof ApiError) return { code: e.code, message: e.message, at };
    if (e instanceof VaultError) return { code: e.code, message: e.message, at };
    return { code: "client_error", message: errMessage(e), at };
  }

  /**
   * Pushes until the queue is empty (null) or a write can't go through now (the Stop).
   *
   * Acks update the in-memory state (and the view) at once, but the cache is saved at most once
   * per PUSH_PERSIST_EVERY acks and once at the end of the run, also when it stops or throws.
   * Losing the unsaved acks to a crash is safe: those writes stay queued in the cache and are
   * pushed again; the server then answers a byte-identical 409 (or an idempotent delete/restore),
   * which is taken as the ack, so no conflict copy is made.
   */
  private async push(): Promise<Stop | null> {
    this.inPush = true;
    this.unsavedAcks = 0;
    let result: Stop | null = null;
    try {
      result = await this.pushLoop();
    } finally {
      this.inPush = false;
      if (this.unsavedAcks > 0) {
        this.unsavedAcks = 0;
        try {
          await this.persist();
        } catch (e) {
          result ??= { error: this.errorOf(e), pull: false, failure: true };
        }
      }
    }
    return result;
  }

  /** The cache save after an ack: deferred while a push runs (see push). */
  private ackPersist(): Promise<void> {
    if (!this.inPush) return this.persist();
    if (++this.unsavedAcks < PUSH_PERSIST_EVERY) return Promise.resolve();
    this.unsavedAcks = 0;
    return this.persist();
  }

  private async pushLoop(): Promise<Stop | null> {
    for (;;) {
      const w = this.pending[0];
      if (!w) return null;
      this.pushing = w;
      try {
        await this.pushOne(w);
      } catch (e) {
        if (codeOf(e) === "unauthorized") throw e;
        const error = this.errorOf(e);
        if (e instanceof VaultLockedError) return { error, pull: true, failure: false };
        const serverAnswered = codeOf(e) === "internal" || codeOf(e) === "rate_limited";
        return { error, pull: serverAnswered, failure: true };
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

  private async pushPutItem(w: PutItemWrite): Promise<void> {
    let body: PutItemBody = { ...w.body };
    let base = w.baseRevision;
    let recreated = false;
    let unfoldered = false;
    for (;;) {
      try {
        const dto = await this.api.putItem(w.id, { ...body, baseRevision: base });
        return this.ackItem(w, dto);
      } catch (e) {
        if (!verdict(e)) throw e;
        if (e.code === "not_found") {
          if (base !== null && !recreated) {
            // The server purged it: recreate under the same id.
            recreated = true;
            base = null;
            continue;
          }
          // The id belongs to someone else: keep the item under a new id.
          return this.moveItem(w, body, null);
        }
        if (e.code === "validation" && e.field === "folderId" && body.folderId !== null && !unfoldered) {
          // Its folder is gone on the server: keep the item, in no folder.
          unfoldered = true;
          body = { ...body, folderId: null };
          continue;
        }
        if (e.code === "conflict") return this.onItemConflict(w, body, e.body);
        if (isPermanent(e)) return this.reject(w, e.message);
        throw e;
      }
    }
  }

  /** 409 on an item PUT. Our own committed write (lost response) is an ack; else fork a copy. */
  private async onItemConflict(w: PutItemWrite, body: PutItemBody, errBody: unknown): Promise<void> {
    const parsed = ItemConflictBody.safeParse(errBody);
    const current = parsed.success ? parsed.data.current : undefined;
    if (current && current.payloadEnc === body.payloadEnc && current.wrappedItemKey === body.wrappedItemKey) {
      return this.ackItem(w, current);
    }
    return this.moveItem(w, body, current ?? "unknown");
  }

  /**
   * Re-saves a queued item edit under a new id. With `lostTo` (the server's copy, or "unknown"
   * when the 409 didn't carry it) it is a conflict copy; with null it is a plain move (the id was
   * not ours). Needs the key: while locked this throws VaultLockedError and the write waits.
   */
  private moveItem(w: PutItemWrite, body: PutItemBody, lostTo: ItemDto | "unknown" | null): Promise<void> {
    return this.usingKey(() => this.moveItemNow(w, body, lostTo));
  }

  private async moveItemNow(w: PutItemWrite, body: PutItemBody, lostTo: ItemDto | "unknown" | null): Promise<void> {
    const key = this.key;
    if (!key) throw new VaultLockedError();
    const edit = await decryptItem(key, w.id, body.wrappedItemKey, body.payloadEnc);
    const now = this.clock();
    const newId = uuidv7();
    const payload =
      lostTo === null
        ? edit
        : newItemPayload({
            ...edit,
            name: `${edit.name} (conflict ${now.toISOString()})`,
            fields: [
              ...edit.fields.filter((f) => f.name !== CONFLICT_FIELD),
              { name: CONFLICT_FIELD, value: w.id, hidden: false },
            ],
          });
    const enc = await encryptItem(key, newId, payload);
    if (this.key !== key) throw new VaultLockedError();

    this.drop(w);
    if (lostTo === "unknown") {
      // No server copy in the reply: forget ours and fetch everything on the next pull.
      this.srvItems.delete(w.id);
      this.forceFull = true;
    } else if (lostTo) {
      this.setSrvItem(lostTo);
    }
    // Inside a batch enqueue only applies the new write: the original must show the server's copy now.
    this.rebuildView();
    const folderId = body.folderId !== null && this.liveFolder(body.folderId) ? body.folderId : null;
    this.plainItems.set(newId, { enc: enc.payloadEnc, payload: deepFreeze(payload) });
    await this.enqueue({
      op: "putItem",
      id: newId,
      body: { folderId, wrappedItemKey: enc.wrappedItemKey, payloadEnc: enc.payloadEnc },
      baseRevision: null,
      queuedAt: now.toISOString(),
    });
  }

  private async pushPutFolder(w: PutFolderWrite): Promise<void> {
    let body: PutFolderBody = { ...w.body };
    let base = w.baseRevision;
    let retriedConflict = false;
    let recreated = false;
    let unparented = false;
    for (;;) {
      try {
        const dto = await this.api.putFolder(w.id, { ...body, baseRevision: base });
        return this.ackFolder(w, dto);
      } catch (e) {
        if (!verdict(e)) throw e;
        if (e.code === "conflict") {
          const parsed = FolderConflictBody.safeParse(e.body);
          const current = parsed.success ? parsed.data.current : undefined;
          if (!current) {
            this.srvFolders.delete(w.id);
            this.forceFull = true;
            throw e;
          }
          if (current.nameEnc === body.nameEnc && current.parentId === body.parentId) {
            return this.ackFolder(w, current); // our own write; its response was lost
          }
          if (current.deletedAt !== null) {
            this.setSrvFolder(current);
            return this.reject(w, FOLDER_DELETED_MESSAGE);
          }
          if (!retriedConflict) {
            // Last writer wins: overwrite the server's version.
            retriedConflict = true;
            base = current.revision;
            continue;
          }
          this.setSrvFolder(current);
          throw e; // still racing another device: try again next sync
        }
        if (e.code === "not_found") {
          if (base !== null && !recreated) {
            recreated = true;
            base = null;
            continue;
          }
          return this.reject(w, e.message); // another user's id
        }
        if (e.code === "validation" && e.field === "parentId" && body.parentId !== null && !unparented) {
          unparented = true;
          body = { ...body, parentId: null };
          continue;
        }
        if (isPermanent(e)) return this.reject(w, e.message);
        throw e;
      }
    }
  }

  private async pushItemState(w: PendingWrite & { op: "deleteItem" | "restoreItem" }): Promise<void> {
    try {
      const dto = w.op === "deleteItem" ? await this.api.deleteItem(w.id) : await this.api.restoreItem(w.id);
      return this.ackItem(w, dto);
    } catch (e) {
      if (!verdict(e)) throw e;
      if (e.code === "not_found") {
        if (w.op === "deleteItem") {
          // Already gone on the server.
          this.drop(w);
          this.srvItems.delete(w.id);
          this.rebuildView();
          return this.ackPersist();
        }
        return this.recreateItem(w);
      }
      if (isPermanent(e)) return this.reject(w, e.message);
      throw e;
    }
  }

  /** A restore of an item the server purged: create it again from the cached ciphertext. */
  private async recreateItem(w: PendingWrite): Promise<void> {
    const local = this.viewItems.get(w.id);
    if (!local) return this.reject(w, "The item no longer exists on the server");
    if (!this.key) throw new VaultLockedError(); // must check it isn't an unsupported payload
    const plain = this.plainItems.get(w.id);
    if (plain && plain.enc === local.payloadEnc && "error" in plain) {
      return this.reject(w, "The item no longer exists on the server");
    }
    const folderId = local.folderId !== null && this.liveFolder(local.folderId) ? local.folderId : null;
    try {
      const dto = await this.api.putItem(w.id, {
        folderId,
        wrappedItemKey: local.wrappedItemKey,
        payloadEnc: local.payloadEnc,
        baseRevision: null,
      });
      return this.ackItem(w, dto);
    } catch (e) {
      if (!verdict(e)) throw e;
      if (e.code === "conflict" || e.code === "not_found" || isPermanent(e)) return this.reject(w, e.message);
      throw e;
    }
  }

  private async pushFolderState(w: PendingWrite & { op: "deleteFolder" | "restoreFolder" }): Promise<void> {
    try {
      const dto =
        w.op === "deleteFolder" ? await this.api.deleteFolder(w.id) : await this.api.restoreFolder(w.id);
      return this.ackFolder(w, dto);
    } catch (e) {
      if (!verdict(e)) throw e;
      if (e.code === "not_found") {
        const local = this.viewFolders.get(w.id);
        if (w.op === "restoreFolder" && local) {
          try {
            const parentId = local.parentId !== null && this.liveFolder(local.parentId) ? local.parentId : null;
            const dto = await this.api.putFolder(w.id, { parentId, nameEnc: local.nameEnc, baseRevision: null });
            return this.ackFolder(w, dto);
          } catch (e2) {
            if (!verdict(e2)) throw e2;
            if (e2.code === "conflict" || e2.code === "not_found" || isPermanent(e2)) return this.reject(w, e2.message);
            throw e2;
          }
        }
        this.drop(w);
        this.srvFolders.delete(w.id);
        this.rebuildView();
        return this.ackPersist();
      }
      if (isPermanent(e)) return this.reject(w, e.message);
      throw e;
    }
  }

  private async pull(): Promise<void> {
    const res = await this.api.sync(this.forceFull ? 0 : this.revision, this.epoch);
    // The server was restored from a backup (another epoch, or a revision behind ours): it may
    // have lost rows we hold. requeueAfterRollback re-queues only live rows the server is missing
    // or holds older; tombstones and rows it holds at an equal or higher revision are left alone.
    // A reset for a purge alone (same epoch, revision not behind) re-queues nothing: a row missing
    // then was deleted and purged on the server, and must not come back.
    const epochChanged = this.epoch !== undefined && res.epoch !== this.epoch;
    const rolledBack = res.reset && (epochChanged || res.revision < this.revision);
    // Compare server rows + pending only: refused writes stay refused (and discardable).
    const seen = rolledBack ? this.computeView(false) : null;
    const before = seen ? { items: [...seen.items.values()], folders: [...seen.folders.values()] } : null;
    if (res.reset) {
      this.srvItems.clear();
      this.srvFolders.clear();
    }
    for (const f of res.folders) {
      const cur = this.srvFolders.get(f.id);
      if (!cur || f.revision > cur.revision) this.srvFolders.set(f.id, f);
    }
    for (const i of res.items) {
      const cur = this.srvItems.get(i.id);
      if (!cur || i.revision > cur.revision) this.srvItems.set(i.id, i);
    }
    this.revision = res.revision;
    this.epoch = res.epoch;
    this.forceFull = false;
    if (before) this.requeueAfterRollback(before.items, before.folders);
    this.rebuildView();
    this.lastSyncAt = this.clock().toISOString();
    this.changed();
    await this.persist();
  }

  /**
   * Queues every live local row the server is missing, or holds at a lower revision, as a PUT
   * against the server's revision (a create when missing). Rows that changed on the server since
   * then turn into conflict copies on push; nothing is lost silently. Folders go first so items
   * can be put into them.
   */
  private requeueAfterRollback(items: ItemDto[], folders: FolderDto[]): void {
    const at = this.clock().toISOString();
    for (const f of folders) {
      if (f.deletedAt !== null) continue;
      const srv = this.srvFolders.get(f.id);
      if (srv && srv.revision >= f.revision) continue;
      const base = srv?.revision ?? null;
      const queued = this.pending.filter((p): p is PutFolderWrite => p.op === "putFolder" && p.id === f.id);
      if (queued.length) {
        for (const p of queued) p.baseRevision = base;
      } else {
        const body = { parentId: f.parentId, nameEnc: f.nameEnc };
        this.pending.push({ op: "putFolder", id: f.id, body, baseRevision: base, queuedAt: at });
      }
    }
    for (const i of items) {
      if (i.deletedAt !== null) continue;
      const srv = this.srvItems.get(i.id);
      if (srv && srv.revision >= i.revision) continue;
      const base = srv?.revision ?? null;
      const queued = this.pending.filter((p): p is PutItemWrite => p.op === "putItem" && p.id === i.id);
      if (queued.length) {
        for (const p of queued) p.baseRevision = base;
      } else {
        const body = { folderId: i.folderId, wrappedItemKey: i.wrappedItemKey, payloadEnc: i.payloadEnc };
        this.pending.push({ op: "putItem", id: i.id, body, baseRevision: base, queuedAt: at });
      }
    }
  }

  // ---- local state ----

  private async simpleWrite(
    op: "deleteItem" | "restoreItem" | "deleteFolder" | "restoreFolder",
    id: string,
    exists: boolean,
    srv: { revision: number } | undefined,
  ): Promise<void> {
    this.requireKey();
    if (!exists) throw new VaultError("not_found", "No such " + (op.endsWith("Item") ? "item" : "folder"));
    const overlay = this.overlayBase(id);
    const baseRevision = overlay !== undefined ? overlay : (srv?.revision ?? null);
    await this.enqueue({ op, id, baseRevision, queuedAt: this.clock().toISOString() });
  }

  /**
   * The base of a queued or refused write of `id` (the first one: what the visible row was built
   * on), or undefined when the row shows the server copy as is.
   */
  private overlayBase(id: string): number | null | undefined {
    const p = this.pending.find((w) => w.id === id);
    if (p) return p.baseRevision;
    return this.refusedBase(id);
  }

  /** The revision the visible row was built on, captured before an edit's await. */
  private seenBase(id: string, row: { revision: number } | undefined): number | null {
    const overlay = this.overlayBase(id);
    if (overlay !== undefined) return overlay;
    return row && row.revision > 0 ? row.revision : null;
  }

  /**
   * The base for an edit made on top of what the user saw (`seen`), decided after the encrypt
   * await. A server revision the user never saw (hidden under the overlay, or pulled during the
   * await) must never become the base, or that remote edit would be overwritten without a copy:
   * - a write of this id is still queued or refused: build on its base (an ack rebases us);
   * - else the server row still holds exactly what the user saw (`sameSrv`): its revision;
   * - else the revision the user saw, so the push 409s and forks a conflict copy.
   */
  private builtOnBase(id: string, seen: number | null, sameSrv: { revision: number } | undefined): number | null {
    const overlay = this.overlayBase(id);
    if (overlay !== undefined) return overlay;
    if (sameSrv) return sameSrv.revision;
    return seen;
  }

  /**
   * Appends a write (applied locally at once) and saves. A PUT directly following a PUT of the same
   * id replaces it, keeping the earlier base revision, unless that one is being pushed right now.
   */
  private async enqueue(w: PendingWrite): Promise<void> {
    if (this.closed) return;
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
    if (this.batchDepth > 0) {
      // The view stays current (the write is applied to it now, as a full rebuild would); only the
      // notification and the cache save wait for the checkpoint or the end of the batch.
      this.applyLocal(w, this.viewItems, this.viewFolders);
      this.snapItems = null;
      this.snapFolders = null;
      this.snapUnsupported = null;
      this.batchDirty = true;
      if (++this.batchQueued % BATCH_CHECKPOINT === 0) await this.flushBatch();
      return;
    }
    this.rebuildView();
    this.changed();
    await this.persist();
  }

  /**
   * Runs `fn` with the change notification and cache save deferred: they run once when it ends
   * (also when it throws) and once every 200 queued writes, so a crash loses at most one chunk of
   * optimistic state. The view itself is always current. Queued writes are never dropped.
   *
   * The nesting counter is shared by the whole vault: two independent batches running at once
   * defer together, and the last one to end flushes for both.
   * If the final save fails while `fn` already threw, `fn`'s error wins and the storage error is
   * recorded in `status().lastError`.
   */
  async batch<T>(fn: () => Promise<T>): Promise<T> {
    this.batchDepth++;
    let result: T | undefined;
    let failure: { error: unknown } | null = null;
    try {
      result = await fn();
    } catch (error) {
      failure = { error };
    }
    this.batchDepth--;
    let flushFailure: { error: unknown } | null = null;
    if (this.batchDepth === 0) {
      this.batchQueued = 0;
      try {
        await this.flushBatch();
      } catch (error) {
        flushFailure = { error };
      }
    }
    if (failure) {
      if (flushFailure) {
        this.lastError = { code: "storage_error", message: errMessage(flushFailure.error), at: this.clock().toISOString() };
      }
      throw failure.error;
    }
    if (flushFailure) throw flushFailure.error;
    return result as T;
  }

  private async flushBatch(): Promise<void> {
    if (!this.batchDirty) return;
    this.batchDirty = false;
    // The incremental view is only an approximation of the overlay: settle it with a full rebuild.
    this.rebuildView();
    this.changed();
    await this.persist();
  }

  /** view = server rows + refused writes + pending writes, in that order. */
  private rebuildView(): void {
    const v = this.computeView(true);
    this.viewItems = v.items;
    this.viewFolders = v.folders;
    this.snapItems = null;
    this.snapFolders = null;
    this.snapUnsupported = null;
  }

  /** Server rows with the overlay applied; `withRejected` false leaves refused writes out. */
  private computeView(withRejected: boolean): { items: Map<string, ItemDto>; folders: Map<string, FolderDto> } {
    const items = new Map(this.srvItems);
    const folders = new Map(this.srvFolders);
    if (withRejected) for (const r of this.rejectedEntries) this.applyLocal(r.write, items, folders);
    for (const w of this.pending) this.applyLocal(w, items, folders);
    return { items, folders };
  }

  /** Applies a write to the view rows, mirroring what the server will do. */
  private applyLocal(w: PendingWrite, items: Map<string, ItemDto>, folders: Map<string, FolderDto>): void {
    const live = (id: string) => {
      const f = folders.get(id);
      return !!f && f.deletedAt === null;
    };
    switch (w.op) {
      case "putItem": {
        const cur = items.get(w.id);
        items.set(w.id, {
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
        const cur = items.get(w.id);
        if (!cur) return;
        if (w.op === "deleteItem") {
          if (cur.deletedAt === null) items.set(w.id, { ...cur, deletedAt: w.queuedAt, updatedAt: w.queuedAt });
        } else if (cur.deletedAt !== null) {
          const folderId = cur.folderId !== null && live(cur.folderId) ? cur.folderId : null;
          items.set(w.id, { ...cur, deletedAt: null, folderId, updatedAt: w.queuedAt });
        }
        return;
      }
      case "putFolder": {
        const cur = folders.get(w.id);
        folders.set(w.id, {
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
        const cur = folders.get(w.id);
        if (!cur || cur.deletedAt !== null) return;
        for (const it of items.values()) {
          if (it.folderId === w.id && it.deletedAt === null) items.set(it.id, { ...it, folderId: cur.parentId });
        }
        for (const f of folders.values()) {
          if (f.parentId === w.id && f.deletedAt === null) folders.set(f.id, { ...f, parentId: cur.parentId });
        }
        folders.set(w.id, { ...cur, deletedAt: w.queuedAt, updatedAt: w.queuedAt });
        return;
      }
      case "restoreFolder": {
        const cur = folders.get(w.id);
        if (!cur || cur.deletedAt === null) return;
        const parentId = cur.parentId !== null && live(cur.parentId) ? cur.parentId : null;
        folders.set(w.id, { ...cur, deletedAt: null, parentId, updatedAt: w.queuedAt });
        return;
      }
    }
  }

  private setSrvItem(dto: ItemDto): void {
    const cur = this.srvItems.get(dto.id);
    if (!cur || dto.revision >= cur.revision) this.srvItems.set(dto.id, dto);
  }

  private setSrvFolder(dto: FolderDto): void {
    const cur = this.srvFolders.get(dto.id);
    if (!cur || dto.revision >= cur.revision) this.srvFolders.set(dto.id, dto);
  }

  /** The server confirmed `w` with `dto`: store it, rebase later writes of that id, save. */
  private ackItem(w: PendingWrite, dto: ItemDto): Promise<void> {
    this.drop(w);
    this.setSrvItem(dto);
    this.rebase(w.id, dto.revision);
    this.rebuildView();
    return this.ackPersist();
  }

  private ackFolder(w: PendingWrite, dto: FolderDto): Promise<void> {
    this.drop(w);
    this.setSrvFolder(dto);
    this.rebase(w.id, dto.revision);
    this.rebuildView();
    return this.ackPersist();
  }

  /** Later queued writes of an id the server just accepted build on the new revision. */
  private rebase(id: string, revision: number): void {
    for (const w of this.pending) if (w.id === id) w.baseRevision = revision;
  }

  private drop(w: PendingWrite): void {
    const i = this.pending.indexOf(w);
    if (i >= 0) this.pending.splice(i, 1);
  }

  /** A permanent refusal: stop pushing the write but keep it applied locally; tell the UI. */
  private reject(w: PendingWrite, message: string): Promise<void> {
    const at = this.clock().toISOString();
    this.drop(w);
    this.rejectedEntries.push({ id: w.id, op: w.op, message, at, write: w });
    this.lastError = { code: "validation", message, at };
    this.rejectedThisRun++;
    this.rebuildView();
    return this.ackPersist();
  }

  /** The base revision of the first refused write of `id`, or undefined when there is none. */
  private refusedBase(id: string): number | null | undefined {
    return this.rejectedEntries.find((r) => r.id === id)?.write.baseRevision;
  }

  /** Removes the refused writes of `id`; true when there were any. */
  private clearRejected(id: string): boolean {
    const n = this.rejectedEntries.length;
    this.rejectedEntries = this.rejectedEntries.filter((r) => r.id !== id);
    return this.rejectedEntries.length !== n;
  }

  private localOnlyIds(): Set<string> {
    return new Set(this.rejectedEntries.map((r) => r.id));
  }

  private liveFolder(id: string): boolean {
    const f = this.viewFolders.get(id);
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

  /** Decrypts every visible row whose ciphertext changed since it was last decrypted. */
  private decryptAll(): Promise<void> {
    return this.usingKey(() => this.decryptAllNow());
  }

  private async decryptAllNow(): Promise<void> {
    const key = this.key;
    if (!key) return;
    let changed = false;
    for (const dto of [...this.viewItems.values()]) {
      if (this.plainItems.get(dto.id)?.enc === dto.payloadEnc) continue;
      let entry: PlainItem;
      try {
        entry = {
          enc: dto.payloadEnc,
          payload: deepFreeze(await decryptItem(key, dto.id, dto.wrappedItemKey, dto.payloadEnc)),
        };
      } catch (e) {
        entry = { enc: dto.payloadEnc, error: e instanceof VaultError ? e.code : "decrypt" };
      }
      if (this.key !== key) return;
      if (this.viewItems.get(dto.id)?.payloadEnc !== dto.payloadEnc) continue;
      this.plainItems.set(dto.id, entry);
      changed = true;
    }
    for (const dto of [...this.viewFolders.values()]) {
      if (this.plainFolders.get(dto.id)?.enc === dto.nameEnc) continue;
      let entry: PlainFolder;
      try {
        entry = { enc: dto.nameEnc, name: await decryptFolderName(key, dto.id, dto.nameEnc) };
      } catch (e) {
        entry = { enc: dto.nameEnc, error: e instanceof VaultError ? e.code : "decrypt" };
      }
      if (this.key !== key) return;
      if (this.viewFolders.get(dto.id)?.nameEnc !== dto.nameEnc) continue;
      this.plainFolders.set(dto.id, entry);
      changed = true;
    }
    // Forget plaintext only for rows nothing refers to any more: not in the view, the server rows,
    // the queue or the refused writes.
    const kept = new Set<string>([...this.pending.map((w) => w.id), ...this.rejectedEntries.map((r) => r.id)]);
    for (const id of this.plainItems.keys()) {
      if (!this.viewItems.has(id) && !this.srvItems.has(id) && !kept.has(id)) this.plainItems.delete(id);
    }
    for (const id of this.plainFolders.keys()) {
      if (!this.viewFolders.has(id) && !this.srvFolders.has(id) && !kept.has(id)) this.plainFolders.delete(id);
    }
    if (changed) this.changed();
  }

  /**
   * Saves this user's cache slot (ciphertext only). Saves run one after another, in call order.
   * A failing storage adapter surfaces as VaultStorageError (`storage_error`).
   */
  private persist(): Promise<void> {
    if (this.closed) return Promise.resolve();
    const snapshot: CachedVault = {
      userId: this.userId,
      revision: this.revision,
      ...(this.epoch !== undefined ? { epoch: this.epoch } : {}),
      folders: [...this.srvFolders.values()],
      items: [...this.srvItems.values()],
      pending: this.pending.map((w) => ({ ...w })),
      rejected: this.rejectedEntries.map((r) => ({ ...r })),
    };
    const run = this.saving.then(async () => {
      try {
        await this.storage.save(this.userId, snapshot);
      } catch (e) {
        throw new VaultStorageError(e);
      }
    });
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

  /**
   * Runs an operation that may hold the key across awaits. A key retired by lock() is wiped only
   * once no such operation is running, so an in-flight encrypt never sees zeroed key bytes.
   */
  private usingKey<T>(fn: () => Promise<T>): Promise<T> {
    this.keyUsers++;
    const op = (async () => {
      try {
        return await fn();
      } finally {
        this.keyUsers--;
        this.wipeRetired();
      }
    })();
    this.inFlight.add(op);
    const done = () => {
      this.inFlight.delete(op);
    };
    void op.then(done, done);
    return op;
  }

  private wipeRetired(): void {
    if (this.keyUsers > 0) return;
    for (const k of this.retired) if (k !== this.key) k.fill(0);
    this.retired = [];
  }

  private requireKey(): Uint8Array {
    if (!this.key) throw new VaultLockedError();
    return this.key;
  }
}

const codeOf = (e: unknown): string | null => (e instanceof ApiError ? e.code : null);

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// ---- search ----

/** The lower-cased host of a URL-ish string, parsed by hand (no WHATWG URL in this package). */
export function urlHost(url: string): string {
  let s = url.trim().toLowerCase();
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  s = s.split(/[/?#]/)[0] ?? "";
  const at = s.lastIndexOf("@");
  if (at >= 0) s = s.slice(at + 1);
  if (s.startsWith("[")) {
    const end = s.indexOf("]");
    return s.slice(1, end >= 0 ? end : undefined);
  }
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
