/**
 * In-memory stand-in for the vault routes of apps/server (src/vault/routes.ts), for one user.
 * It follows the same rules, in the same order:
 * - body validation, then the payload/name size check, then conflict detection;
 * - a per-user revision counter that only committed writes bump;
 * - 409 with `current`, also when current is soft-deleted;
 * - 404 for an unknown id with a non-null base, and for another user's id;
 * - item/folder count limits and a per-user total quota;
 * - `field` on folderId / parentId validation errors;
 * - idempotent deletes and restores, and folder deletes that move children up;
 * - unpurged tombstones in full syncs, and `reset: true` when `since` is below the purge mark,
 *   ahead of the server, or sent under another sync epoch (a restored backup).
 * Server verdicts are thrown as ApiErrors with `serverBody: true`, like the real client does.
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

export const MAX_PAYLOAD_CHARS = 65_536;
export const MAX_NAME_CHARS = 4_096;

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

type State = {
  revision: number;
  purgedRevision: number;
  items: [string, ItemDto][];
  folders: [string, FolderDto][];
};

export class FakeApi implements VaultApi {
  revision = 0;
  purgedRevision = 0;
  /** The sync epoch; `restore` changes it, like the UPDATE deploy.md runs after pg_restore. */
  epoch = "epoch-0";
  private epochs = 0;
  readonly itemRows = new Map<string, ItemDto>();
  readonly folderRows = new Map<string, FolderDto>();
  /** Ids that belong to another user: invisible here, and a create over them is a 404. */
  readonly foreignIds = new Set<string>();

  /** Every call made, in order, as "method id?" strings. */
  readonly calls: string[] = [];
  /** When true every call throws a network error. */
  offline = false;
  /** When set, calls succeed until this many more have been made, then the api goes offline. */
  failAfter: number | null = null;
  /** When true every call throws `unauthorized`. */
  unauthorized = false;
  /** When true every call fails like a proxy error page: `validation`, 502, no server body. */
  badGateway = false;
  /** When true every write (not sync) fails with the server's own `internal` 500. */
  writesFail = false;
  /** When > 0, that many writes commit but their response is lost (thrown as `network`). */
  loseResponses = 0;
  /** Cap on the sum of payloadEnc + wrappedItemKey over all items (the server's QUOTA_CHARS). */
  quotaChars = Number.POSITIVE_INFINITY;
  maxItems = 10_000;
  maxFolders = 2_000;
  /** Awaited inside sync() after its answer is computed, before it returns (to interleave writes). */
  syncGate: (() => Promise<void>) | null = null;
  /** Awaited inside every write before it is processed (to interleave writes with a push). */
  writeGate: ((call: string) => Promise<void>) | null = null;

  private tick = 0;
  private now(): string {
    return new Date(Date.UTC(2026, 0, 1) + ++this.tick * 1000).toISOString();
  }

  get syncCalls(): number {
    return this.calls.filter((c) => c === "sync").length;
  }

  private async enter(call: string): Promise<void> {
    this.calls.push(call);
    if (this.failAfter !== null) {
      if (this.failAfter <= 0) this.offline = true;
      else this.failAfter--;
    }
    if (this.offline) throw new ApiError("network", "Network error");
    if (this.badGateway) throw new ApiError("validation", "Bad Gateway", 502);
    if (this.unauthorized) throw this.verdict("unauthorized", "Authentication required", 401);
    if (call !== "sync") {
      if (this.writeGate) await this.writeGate(call);
      if (this.writesFail) throw this.verdict("internal", "Internal error", 500);
    }
  }

  /** A write's outcome; a lost response still commits, the client just never hears about it. */
  private reply<T>(dto: T): T {
    if (this.loseResponses > 0) {
      this.loseResponses--;
      throw new ApiError("network", "Network error");
    }
    return clone(dto);
  }

  private verdict(code: ApiError["code"], message: string, status: number, extra: object = {}): ApiError {
    return new ApiError(code, message, status, { code, message, ...extra }, true);
  }
  private notFound(): never {
    throw this.verdict("not_found", "Not found", 404);
  }
  private invalid(message: string, field?: "folderId" | "parentId"): never {
    throw this.verdict("validation", message, 400, field ? { field } : {});
  }
  private conflict(current: ItemDto | FolderDto): never {
    throw this.verdict("conflict", "The server has a different version", 409, { current: clone(current) });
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

  /** The whole server state, for `restore` (a database backup). */
  backup(): State {
    return clone({
      revision: this.revision,
      purgedRevision: this.purgedRevision,
      items: [...this.itemRows],
      folders: [...this.folderRows],
    });
  }

  /** Rolls the server back to a backup (its revision goes back too) and starts a new sync epoch. */
  restore(s: State, o: { newEpoch?: boolean } = {}): void {
    if (o.newEpoch !== false) this.epoch = `epoch-${++this.epochs}`;
    const c = clone(s);
    this.revision = c.revision;
    this.purgedRevision = c.purgedRevision;
    this.itemRows.clear();
    this.folderRows.clear();
    for (const [k, v] of c.items) this.itemRows.set(k, v);
    for (const [k, v] of c.folders) this.folderRows.set(k, v);
  }

  // ---- api ----

  async sync(since?: number, epoch?: string): Promise<SyncResult> {
    await this.enter("sync");
    const sameEpoch = epoch === undefined || epoch === this.epoch;
    const base =
      since !== undefined && sameEpoch && since >= this.purgedRevision && since <= this.revision ? since : null;
    const pick = <T extends { revision: number }>(rows: Iterable<T>) =>
      [...rows]
        .filter((r) => base === null || r.revision > base)
        .sort((a, b) => a.revision - b.revision)
        .map(clone);
    const out: SyncResult = {
      revision: this.revision,
      epoch: this.epoch,
      reset: since !== undefined && base === null,
      folders: pick(this.folderRows.values()),
      items: pick(this.itemRows.values()),
    };
    if (this.syncGate) await this.syncGate();
    return out;
  }

  async putItem(id: string, body: PutItemBody): Promise<ItemDto> {
    await this.enter("putItem " + id);
    const parsed = PutItemRequest.safeParse(body);
    if (!parsed.success) this.invalid("Invalid request: body");
    const b = parsed.data;
    if (b.payloadEnc.length > MAX_PAYLOAD_CHARS) this.invalid("Invalid request: payloadEnc");
    const cur = this.itemRows.get(id);
    if (cur) {
      if (cur.deletedAt !== null || b.baseRevision !== cur.revision) this.conflict(cur);
    } else {
      if (b.baseRevision !== null) this.notFound();
      if (this.foreignIds.has(id)) this.notFound();
      if (this.itemRows.size >= this.maxItems) this.invalid("Item limit reached");
    }
    let used = 0;
    for (const it of this.itemRows.values()) used += it.payloadEnc.length + it.wrappedItemKey.length;
    const after =
      used -
      (cur ? cur.payloadEnc.length + cur.wrappedItemKey.length : 0) +
      b.payloadEnc.length +
      b.wrappedItemKey.length;
    if (after > this.quotaChars) this.invalid("Invalid request: quota exceeded");
    if (b.folderId !== null && !this.liveFolder(b.folderId))
      this.invalid("Invalid request: folderId", "folderId");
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
    return this.reply(row);
  }

  async deleteItem(id: string): Promise<ItemDto> {
    await this.enter("deleteItem " + id);
    const cur = this.itemRows.get(id);
    if (!cur) this.notFound();
    if (cur.deletedAt !== null) return this.reply(cur);
    const now = this.now();
    const row = { ...cur, deletedAt: now, updatedAt: now, revision: ++this.revision };
    this.itemRows.set(id, row);
    return this.reply(row);
  }

  async restoreItem(id: string): Promise<ItemDto> {
    await this.enter("restoreItem " + id);
    const cur = this.itemRows.get(id);
    if (!cur) this.notFound();
    if (cur.deletedAt === null) return this.reply(cur);
    const folderId = cur.folderId !== null && this.liveFolder(cur.folderId) ? cur.folderId : null;
    const row = { ...cur, deletedAt: null, folderId, updatedAt: this.now(), revision: ++this.revision };
    this.itemRows.set(id, row);
    return this.reply(row);
  }

  async putFolder(id: string, body: PutFolderBody): Promise<FolderDto> {
    await this.enter("putFolder " + id);
    const parsed = PutFolderRequest.safeParse(body);
    if (!parsed.success) this.invalid("Invalid request: body");
    const b = parsed.data;
    if (b.nameEnc.length > MAX_NAME_CHARS) this.invalid("Invalid request: nameEnc");
    const cur = this.folderRows.get(id);
    if (cur) {
      if (cur.deletedAt !== null || b.baseRevision !== cur.revision) this.conflict(cur);
    } else {
      if (b.baseRevision !== null) this.notFound();
      if (this.foreignIds.has(id)) this.notFound();
      if (this.folderRows.size >= this.maxFolders) this.invalid("Folder limit reached");
    }
    if (b.parentId !== null) {
      if (!this.liveFolder(b.parentId)) this.invalid("Invalid request: parentId", "parentId");
      for (let p: string | null = b.parentId; p !== null; p = this.folderRows.get(p)?.parentId ?? null)
        if (p === id) this.invalid("Invalid request: parentId", "parentId");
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
    return this.reply(row);
  }

  async deleteFolder(id: string): Promise<FolderDto> {
    await this.enter("deleteFolder " + id);
    const cur = this.folderRows.get(id);
    if (!cur) this.notFound();
    if (cur.deletedAt !== null) return this.reply(cur);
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
    return this.reply(row);
  }

  async restoreFolder(id: string): Promise<FolderDto> {
    await this.enter("restoreFolder " + id);
    const cur = this.folderRows.get(id);
    if (!cur) this.notFound();
    if (cur.deletedAt === null) return this.reply(cur);
    const parentId = cur.parentId !== null && this.liveFolder(cur.parentId) ? cur.parentId : null;
    const row = { ...cur, deletedAt: null, parentId, updatedAt: this.now(), revision: ++this.revision };
    this.folderRows.set(id, row);
    return this.reply(row);
  }
}
