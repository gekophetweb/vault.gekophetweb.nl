/**
 * In-memory stand-in for the vault routes of apps/server (src/vault/routes.ts), for one user.
 * It follows the same rules: a per-user revision counter bumped only by committed writes,
 * 409 with `current` (also when current is soft-deleted), 404 for an unknown id with a non-null
 * base, idempotent deletes and restores, folder deletes that move children up, unpurged tombstones
 * in full syncs, and `reset: true` when `since` is below the purge mark or ahead of the server.
 */
import {
  ApiError,
  PutFolderRequest,
  PutItemRequest,
  type FolderDto,
  type ItemDto,
} from "@vault/api-client";
import type { VaultApi } from "../src/index.js";

type PutItemBody = Parameters<VaultApi["putItem"]>[1];
type PutFolderBody = Parameters<VaultApi["putFolder"]>[1];
type SyncResult = Awaited<ReturnType<VaultApi["sync"]>>;

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export class FakeApi implements VaultApi {
  revision = 0;
  purgedRevision = 0;
  readonly itemRows = new Map<string, ItemDto>();
  readonly folderRows = new Map<string, FolderDto>();

  /** Every call made, in order, as "method id?" strings. */
  readonly calls: string[] = [];
  /** When true every call throws a network error. */
  offline = false;
  /** When set, calls succeed until this many more have been made, then the api goes offline. */
  failAfter: number | null = null;
  /** When true every call throws `unauthorized`. */
  unauthorized = false;
  /** Cap on payloadEnc + wrappedItemKey length of one item (stand-in for the server's quota). */
  quotaChars = Number.POSITIVE_INFINITY;
  /** Awaited inside sync() after its inputs are read, before it answers (to interleave writes). */
  syncGate: (() => Promise<void>) | null = null;

  private tick = 0;
  private now(): string {
    return new Date(Date.UTC(2026, 0, 1) + ++this.tick * 1000).toISOString();
  }

  get syncCalls(): number {
    return this.calls.filter((c) => c === "sync").length;
  }

  private enter(call: string): void {
    this.calls.push(call);
    if (this.failAfter !== null) {
      if (this.failAfter <= 0) this.offline = true;
      else this.failAfter--;
    }
    if (this.offline) throw new ApiError("network", "Network error");
    if (this.unauthorized) throw new ApiError("unauthorized", "Authentication required", 401);
  }

  private notFound(): never {
    throw new ApiError("not_found", "Not found", 404, { code: "not_found", message: "Not found" });
  }
  private invalid(message: string): never {
    throw new ApiError("validation", message, 400, { code: "validation", message });
  }
  private conflict(current: ItemDto | FolderDto): never {
    const body = { code: "conflict", message: "The server has a different version", current: clone(current) };
    throw new ApiError("conflict", body.message, 409, body);
  }
  private liveFolder(id: string): boolean {
    const f = this.folderRows.get(id);
    return !!f && f.deletedAt === null;
  }

  // ---- test helpers (not part of the api) ----

  /** Inserts a row as the server would have stored it (bumps the revision). */
  seedItem(row: Omit<ItemDto, "revision" | "updatedAt">): ItemDto {
    const dto: ItemDto = { ...row, revision: ++this.revision, updatedAt: this.now() };
    this.itemRows.set(dto.id, dto);
    return clone(dto);
  }

  /** Hard-deletes a row, like the 30-day trash purge, and raises the purge mark. */
  purge(id: string): void {
    const row = this.itemRows.get(id) ?? this.folderRows.get(id);
    if (!row) throw new Error("purge: unknown id " + id);
    this.itemRows.delete(id);
    this.folderRows.delete(id);
    this.purgedRevision = Math.max(this.purgedRevision, row.revision);
  }

  // ---- api ----

  async sync(since?: number): Promise<SyncResult> {
    this.enter("sync");
    const base =
      since !== undefined && since >= this.purgedRevision && since <= this.revision ? since : null;
    const pick = <T extends { revision: number }>(rows: Iterable<T>) =>
      [...rows]
        .filter((r) => base === null || r.revision > base)
        .sort((a, b) => a.revision - b.revision)
        .map(clone);
    const out: SyncResult = {
      revision: this.revision,
      reset: since !== undefined && base === null,
      folders: pick(this.folderRows.values()),
      items: pick(this.itemRows.values()),
    };
    if (this.syncGate) await this.syncGate();
    return out;
  }

  async putItem(id: string, body: PutItemBody): Promise<ItemDto> {
    this.enter("putItem " + id);
    const parsed = PutItemRequest.safeParse(body);
    if (!parsed.success) this.invalid("Invalid request: body");
    const b = parsed.data;
    const cur = this.itemRows.get(id);
    if (cur) {
      if (cur.deletedAt !== null || b.baseRevision !== cur.revision) this.conflict(cur);
    } else if (b.baseRevision !== null) this.notFound();
    if (b.payloadEnc.length + b.wrappedItemKey.length > this.quotaChars)
      this.invalid("Invalid request: quota exceeded");
    if (b.folderId !== null && !this.liveFolder(b.folderId)) this.invalid("Invalid request: folderId");
    const row: ItemDto = {
      id,
      folderId: b.folderId,
      wrappedItemKey: b.wrappedItemKey,
      payloadEnc: b.payloadEnc,
      revision: ++this.revision,
      updatedAt: this.now(),
      deletedAt: null,
    };
    this.itemRows.set(id, row);
    return clone(row);
  }

  async deleteItem(id: string): Promise<ItemDto> {
    this.enter("deleteItem " + id);
    const cur = this.itemRows.get(id);
    if (!cur) this.notFound();
    if (cur.deletedAt !== null) return clone(cur);
    const now = this.now();
    const row = { ...cur, deletedAt: now, updatedAt: now, revision: ++this.revision };
    this.itemRows.set(id, row);
    return clone(row);
  }

  async restoreItem(id: string): Promise<ItemDto> {
    this.enter("restoreItem " + id);
    const cur = this.itemRows.get(id);
    if (!cur) this.notFound();
    if (cur.deletedAt === null) return clone(cur);
    const folderId = cur.folderId !== null && this.liveFolder(cur.folderId) ? cur.folderId : null;
    const row = { ...cur, deletedAt: null, folderId, updatedAt: this.now(), revision: ++this.revision };
    this.itemRows.set(id, row);
    return clone(row);
  }

  async putFolder(id: string, body: PutFolderBody): Promise<FolderDto> {
    this.enter("putFolder " + id);
    const parsed = PutFolderRequest.safeParse(body);
    if (!parsed.success) this.invalid("Invalid request: body");
    const b = parsed.data;
    const cur = this.folderRows.get(id);
    if (cur) {
      if (cur.deletedAt !== null || b.baseRevision !== cur.revision) this.conflict(cur);
    } else if (b.baseRevision !== null) this.notFound();
    if (b.parentId !== null) {
      if (!this.liveFolder(b.parentId)) this.invalid("Invalid request: parentId");
      for (let p: string | null = b.parentId; p !== null; p = this.folderRows.get(p)?.parentId ?? null)
        if (p === id) this.invalid("Invalid request: parentId");
    }
    const row: FolderDto = {
      id,
      parentId: b.parentId,
      nameEnc: b.nameEnc,
      revision: ++this.revision,
      updatedAt: this.now(),
      deletedAt: null,
    };
    this.folderRows.set(id, row);
    return clone(row);
  }

  async deleteFolder(id: string): Promise<FolderDto> {
    this.enter("deleteFolder " + id);
    const cur = this.folderRows.get(id);
    if (!cur) this.notFound();
    if (cur.deletedAt !== null) return clone(cur);
    const rev = ++this.revision;
    const now = this.now();
    for (const [k, it] of this.itemRows)
      if (it.folderId === id && it.deletedAt === null)
        this.itemRows.set(k, { ...it, folderId: cur.parentId, revision: rev, updatedAt: now });
    for (const [k, f] of this.folderRows)
      if (f.parentId === id && f.deletedAt === null)
        this.folderRows.set(k, { ...f, parentId: cur.parentId, revision: rev, updatedAt: now });
    const row = { ...cur, deletedAt: now, updatedAt: now, revision: rev };
    this.folderRows.set(id, row);
    return clone(row);
  }

  async restoreFolder(id: string): Promise<FolderDto> {
    this.enter("restoreFolder " + id);
    const cur = this.folderRows.get(id);
    if (!cur) this.notFound();
    if (cur.deletedAt === null) return clone(cur);
    const parentId = cur.parentId !== null && this.liveFolder(cur.parentId) ? cur.parentId : null;
    const row = { ...cur, deletedAt: null, parentId, updatedAt: this.now(), revision: ++this.revision };
    this.folderRows.set(id, row);
    return clone(row);
  }
}
