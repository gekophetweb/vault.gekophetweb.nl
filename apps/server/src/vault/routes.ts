import { and, asc, count, eq, gt, isNull, sql } from "drizzle-orm";
import { bodyLimit } from "hono/body-limit";
import { Hono } from "hono";
import type { Context } from "hono";
import * as S from "@vault/api-client";
import type { AppDeps } from "../app.js";
import { audit, auditReq } from "../audit.js";
import { requireAuth, type AuthEnv } from "../auth/middleware.js";
import { folders, items, users } from "../db/schema.js";
import { BadBody, fail, parseBody } from "../http.js";
import { nextRevision, type Tx } from "./revision.js";

const { MAX_PAYLOAD_CHARS, MAX_NAME_CHARS, MAX_ITEMS_PER_USER, MAX_FOLDERS_PER_USER } = S;
/**
 * Cap on sum(octet_length(payload_enc) + octet_length(wrapped_item_key)) over a user's non-purged
 * items. The columns are ASCII (EncStrings), so bytes and the JS string lengths below agree.
 */
export const QUOTA_CHARS = 64 * 1024 * 1024;
export const MAX_BODY_BYTES = 256 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type ItemRow = typeof items.$inferSelect;
type FolderRow = typeof folders.$inferSelect;

const itemDto = (r: ItemRow): S.ItemDto => ({
  id: r.id,
  folderId: r.folderId,
  wrappedItemKey: r.wrappedItemKey,
  payloadEnc: r.payloadEnc,
  revision: r.revision,
  updatedAt: r.updatedAt.toISOString(),
  deletedAt: r.deletedAt?.toISOString() ?? null,
});
const folderDto = (r: FolderRow): S.FolderDto => ({
  id: r.id,
  parentId: r.parentId,
  nameEnc: r.nameEnc,
  revision: r.revision,
  updatedAt: r.updatedAt.toISOString(),
  deletedAt: r.deletedAt?.toISOString() ?? null,
});

/** A finished response; unless `commit`, the write transaction is rolled back (and the revision bump with it). */
class Reply {
  constructor(
    readonly status: 200 | 201 | 400 | 401 | 404 | 409,
    readonly body: unknown,
    /** False rolls the transaction back (errors and idempotent no-ops leave the revision untouched). */
    readonly commit: boolean = status < 300,
  ) {}
}
const err = (status: 400 | 401 | 404, code: S.ApiErrorCode, message: string) => new Reply(status, { code, message });
const notFound = () => err(404, "not_found", "Not found");
const invalid = (message: string, field?: "folderId" | "parentId") =>
  new Reply(400, { code: "validation", message, ...(field ? { field } : {}) });
const conflict = (current: S.ItemDto | S.FolderDto) =>
  new Reply(409, { code: "conflict", message: "The server has a different version", current });

const isUniqueViolation = (e: unknown): boolean => {
  for (let x: unknown = e, i = 0; x && typeof x === "object" && i < 4; i++, x = (x as { cause?: unknown }).cause) {
    if ((x as { code?: unknown }).code === "23505") return true;
  }
  return false;
};

/** True when `id` is a live folder of this user. */
async function liveFolder(tx: Tx, userId: string, id: string): Promise<boolean> {
  const [r] = await tx
    .select({ id: folders.id })
    .from(folders)
    .where(and(eq(folders.id, id), eq(folders.userId, userId), isNull(folders.deletedAt)))
    .limit(1);
  return !!r;
}

export function vaultRoutes(deps: AppDeps): Hono<AuthEnv> {
  const { db } = deps;
  const app = new Hono<AuthEnv>();
  const guard = [requireAuth(deps), bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => c.json({ code: "validation", message: "Request body too large" }, 413),
  })] as const;
  for (const path of ["/sync", "/items/*", "/folders/*", "/audit/*"]) app.use(path, ...guard);
  app.onError((e, c) => {
    if (e instanceof BadBody) return fail(c, 400, "validation", e.message);
    console.error("vault route error:", e instanceof Error ? e.name : "unknown");
    return c.json({ code: "internal", message: "Internal error" }, 500);
  });

  const idParam = (c: Context): string => {
    const id = c.req.param("id") ?? "";
    if (!UUID.test(id)) throw new BadBody("Invalid request: id");
    return id.toLowerCase();
  };

  /**
   * One user write: a transaction that first bumps the user's revision (serializing their writes).
   * A thrown Reply (conflict, validation, idempotent no-op ...) rolls everything back.
   */
  const write = async (
    c: Context<AuthEnv>,
    fn: (tx: Tx, rev: number, userId: string, now: Date) => Promise<Reply>,
  ): Promise<Response> => {
    const userId = c.get("userId");
    let reply: Reply;
    try {
      reply = await db.orm.transaction(async (tx) => {
        const rev = await nextRevision(tx, userId);
        if (rev === null) throw err(401, "unauthorized", "Authentication required");
        const r = await fn(tx, rev, userId, deps.clock());
        if (!r.commit) throw r;
        return r;
      });
    } catch (e) {
      if (e instanceof Reply) reply = e;
      // Another user created the same id between our ownership check and the insert.
      else if (isUniqueViolation(e)) reply = notFound();
      else throw e;
    }
    return c.json(reply.body as never, reply.status);
  };

  // ---- audit ----

  /** The client reports an export; the kind is part of the event name (audit_log.event is free text). */
  app.post("/audit/export", async (c) => {
    const { kind } = await parseBody(c, S.RecordExportRequest);
    await audit(db, c.get("userId"), kind === "plain" ? "export_plain" : "export_encrypted", auditReq(c, deps.config.preloginSecret));
    return c.body(null, 204);
  });

  // ---- sync ----

  app.get("/sync", async (c) => {
    const userId = c.get("userId");
    const raw = c.req.query("since");
    let since: number | undefined;
    if (raw !== undefined) {
      if (!/^\d{1,15}$/.test(raw)) return fail(c, 400, "validation", "Invalid request: since");
      since = Number(raw);
    }
    const epoch = c.req.query("epoch");
    if (epoch !== undefined && !/^[A-Za-z0-9-]{1,64}$/.test(epoch)) return fail(c, 400, "validation", "Invalid request: epoch");
    const out = await db.orm.transaction(
      async (tx) => {
        const [u] = await tx
          .select({ revision: users.revision, purged: users.purgedRevision, epoch: users.syncEpoch })
          .from(users)
          .where(eq(users.id, userId))
          .limit(1);
        if (!u) return null;
        // Tombstones (soft-deleted, not yet purged rows) are always included so the client sees the trash.
        // A delta can't be trusted when rows it would have shown were purged, or when the client is
        // ahead of the server (restored backup), or synced under another epoch (a restore, which may
        // since have caught up with its revision): hand over everything and tell it to replace its cache.
        const sameEpoch = epoch === undefined || epoch === u.epoch;
        const base = since !== undefined && sameEpoch && since >= u.purged && since <= u.revision ? since : null;
        const fo = await tx
          .select()
          .from(folders)
          .where(
            base !== null
              ? and(eq(folders.userId, userId), gt(folders.revision, base))
              : eq(folders.userId, userId),
          )
          .orderBy(asc(folders.revision));
        const it = await tx
          .select()
          .from(items)
          .where(
            base !== null
              ? and(eq(items.userId, userId), gt(items.revision, base))
              : eq(items.userId, userId),
          )
          .orderBy(asc(items.revision));
        return {
          revision: u.revision,
          epoch: u.epoch,
          reset: since !== undefined && base === null,
          folders: fo.map(folderDto),
          items: it.map(itemDto),
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    if (!out) return c.json({ code: "unauthorized", message: "Authentication required" }, 401);
    return c.json(out);
  });

  // ---- items ----

  const getItem = async (tx: Tx, userId: string, id: string): Promise<ItemRow | undefined> => {
    // Another user's id is invisible here; a create over it then fails on the primary key and maps to 404.
    const [row] = await tx.select().from(items).where(and(eq(items.id, id), eq(items.userId, userId))).limit(1);
    return row;
  };

  app.put("/items/:id", async (c) => {
    const id = idParam(c);
    const b = await parseBody(c, S.PutItemRequest);
    if (b.payloadEnc.length > MAX_PAYLOAD_CHARS) throw new BadBody("Invalid request: payloadEnc");
    return write(c, async (tx, rev, userId, now) => {
      const cur = await getItem(tx, userId, id);
      if (cur) {
        if (cur.deletedAt || b.baseRevision !== cur.revision) return conflict(itemDto(cur));
      } else {
        if (b.baseRevision !== null) return notFound();
        const [n] = await tx.select({ n: count() }).from(items).where(eq(items.userId, userId));
        if ((n?.n ?? 0) >= MAX_ITEMS_PER_USER) return invalid("Item limit reached");
      }
      const [used] = await tx
        .select({ n: sql<string>`coalesce(sum(octet_length(${items.payloadEnc}) + octet_length(${items.wrappedItemKey})), 0)` })
        .from(items)
        .where(eq(items.userId, userId));
      const after =
        Number(used?.n ?? 0) -
        (cur ? cur.payloadEnc.length + cur.wrappedItemKey.length : 0) +
        b.payloadEnc.length +
        b.wrappedItemKey.length;
      if (after > QUOTA_CHARS) return invalid("Invalid request: quota exceeded");
      if (b.folderId !== null && !(await liveFolder(tx, userId, b.folderId))) return invalid("Invalid request: folderId", "folderId");
      const values = {
        folderId: b.folderId,
        wrappedItemKey: b.wrappedItemKey,
        payloadEnc: b.payloadEnc,
        revision: rev,
        updatedAt: now,
      };
      if (cur) {
        const [row] = await tx.update(items).set(values).where(and(eq(items.id, id), eq(items.userId, userId))).returning();
        return new Reply(200, itemDto(row!));
      }
      const [row] = await tx.insert(items).values({ id, userId, ...values }).returning();
      return new Reply(201, itemDto(row!));
    });
  });

  app.delete("/items/:id", async (c) => {
    const id = idParam(c);
    return write(c, async (tx, rev, userId, now) => {
      const cur = await getItem(tx, userId, id);
      if (!cur) return notFound();
      if (cur.deletedAt) return new Reply(200, itemDto(cur), false); // idempotent: no bump
      const [row] = await tx
        .update(items)
        .set({ deletedAt: now, revision: rev, updatedAt: now })
        .where(and(eq(items.id, id), eq(items.userId, userId)))
        .returning();
      return new Reply(200, itemDto(row!));
    });
  });

  app.post("/items/:id/restore", async (c) => {
    const id = idParam(c);
    return write(c, async (tx, rev, userId, now) => {
      const cur = await getItem(tx, userId, id);
      if (!cur) return notFound();
      if (!cur.deletedAt) return new Reply(200, itemDto(cur), false);
      const folderId = cur.folderId !== null && (await liveFolder(tx, userId, cur.folderId)) ? cur.folderId : null;
      const [row] = await tx
        .update(items)
        .set({ deletedAt: null, folderId, revision: rev, updatedAt: now })
        .where(and(eq(items.id, id), eq(items.userId, userId)))
        .returning();
      return new Reply(200, itemDto(row!));
    });
  });

  // ---- folders ----

  const getFolder = async (tx: Tx, userId: string, id: string): Promise<FolderRow | undefined> => {
    const [row] = await tx.select().from(folders).where(and(eq(folders.id, id), eq(folders.userId, userId))).limit(1);
    return row;
  };

  /** True when `candidate` is `id` itself or sits below it in the user's live folder tree. */
  const wouldCycle = async (tx: Tx, userId: string, id: string, candidate: string): Promise<boolean> => {
    if (candidate === id) return true;
    const rows = await tx.execute(sql`
      with recursive d(id) as (
        select id from folders where parent_id = ${id} and user_id = ${userId} and deleted_at is null
        union
        select f.id from folders f join d on f.parent_id = d.id where f.user_id = ${userId} and f.deleted_at is null
      )
      select 1 as hit from d where id = ${candidate} limit 1`);
    return rows.length > 0;
  };

  app.put("/folders/:id", async (c) => {
    const id = idParam(c);
    const b = await parseBody(c, S.PutFolderRequest);
    if (b.nameEnc.length > MAX_NAME_CHARS) throw new BadBody("Invalid request: nameEnc");
    return write(c, async (tx, rev, userId, now) => {
      const cur = await getFolder(tx, userId, id);
      if (cur) {
        if (cur.deletedAt || b.baseRevision !== cur.revision) return conflict(folderDto(cur));
      } else {
        if (b.baseRevision !== null) return notFound();
        const [n] = await tx.select({ n: count() }).from(folders).where(eq(folders.userId, userId));
        if ((n?.n ?? 0) >= MAX_FOLDERS_PER_USER) return invalid("Folder limit reached");
      }
      if (b.parentId !== null) {
        if (!(await liveFolder(tx, userId, b.parentId))) return invalid("Invalid request: parentId", "parentId");
        if (cur && (await wouldCycle(tx, userId, id, b.parentId))) return invalid("Invalid request: parentId", "parentId");
      }
      const values = { parentId: b.parentId, nameEnc: b.nameEnc, revision: rev, updatedAt: now };
      if (cur) {
        const [row] = await tx.update(folders).set(values).where(and(eq(folders.id, id), eq(folders.userId, userId))).returning();
        return new Reply(200, folderDto(row!));
      }
      const [row] = await tx.insert(folders).values({ id, userId, ...values }).returning();
      return new Reply(201, folderDto(row!));
    });
  });

  app.delete("/folders/:id", async (c) => {
    const id = idParam(c);
    return write(c, async (tx, rev, userId, now) => {
      const cur = await getFolder(tx, userId, id);
      if (!cur) return notFound();
      if (cur.deletedAt) return new Reply(200, folderDto(cur), false);
      // Nothing is lost with the folder: its direct children move up to its parent (or the root).
      await tx
        .update(items)
        .set({ folderId: cur.parentId, revision: rev, updatedAt: now })
        .where(and(eq(items.userId, userId), eq(items.folderId, id), isNull(items.deletedAt)));
      await tx
        .update(folders)
        .set({ parentId: cur.parentId, revision: rev, updatedAt: now })
        .where(and(eq(folders.userId, userId), eq(folders.parentId, id), isNull(folders.deletedAt)));
      const [row] = await tx
        .update(folders)
        .set({ deletedAt: now, revision: rev, updatedAt: now })
        .where(and(eq(folders.id, id), eq(folders.userId, userId)))
        .returning();
      return new Reply(200, folderDto(row!));
    });
  });

  app.post("/folders/:id/restore", async (c) => {
    const id = idParam(c);
    return write(c, async (tx, rev, userId, now) => {
      const cur = await getFolder(tx, userId, id);
      if (!cur) return notFound();
      if (!cur.deletedAt) return new Reply(200, folderDto(cur), false);
      const parentId = cur.parentId !== null && (await liveFolder(tx, userId, cur.parentId)) ? cur.parentId : null;
      const [row] = await tx
        .update(folders)
        .set({ deletedAt: null, parentId, revision: rev, updatedAt: now })
        .where(and(eq(folders.id, id), eq(folders.userId, userId)))
        .returning();
      return new Reply(200, folderDto(row!));
    });
  });

  return app;
}
