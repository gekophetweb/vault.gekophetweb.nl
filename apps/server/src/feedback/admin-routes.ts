import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { bodyLimit } from "hono/body-limit";
import { Hono } from "hono";
import type { Context } from "hono";
import * as S from "@vault/api-client";
import type { AppDeps } from "../app.js";
import { SignedOut, requireAuth, requireOperator, signedInTx, type AuthEnv } from "../auth/middleware.js";
import { feedbackEvents, feedbackThreads, users } from "../db/schema.js";
import { BadBody, fail, parseBody } from "../http.js";
import type { Tx } from "../vault/revision.js";
import { notifyFeedback } from "./notify.js";
import { addMessage, operatorUnread, threadEntries } from "./store.js";

const MAX_BODY_BYTES = 64 * 1024;
const PAGE = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type ThreadRow = typeof feedbackThreads.$inferSelect;

const encodeCursor = (at: Date, id: string) => Buffer.from(`${at.toISOString()}|${id}`).toString("base64url");
function decodeCursor(raw: string): { at: string; id: string } | null {
  const [at, id, ...rest] = Buffer.from(raw, "base64url").toString().split("|");
  if (rest.length > 0 || !at || !id || !UUID.test(id) || Number.isNaN(Date.parse(at))) return null;
  return { at: new Date(at).toISOString(), id: id.toLowerCase() };
}

/** The operator's full view of a thread. `unread` is passed in: a read just cleared it. */
async function threadDto(tx: Tx, t: ThreadRow, userEmail: string, unread: boolean): Promise<S.AdminFeedbackThread> {
  const ctx = S.FeedbackContext.safeParse(t.context);
  return {
    id: t.id,
    type: t.type as S.FeedbackType,
    title: t.title,
    status: t.status as S.FeedbackStatus,
    lastMessageAt: t.lastMessageAt.toISOString(),
    unread,
    context: ctx.success ? ctx.data : null,
    duplicateOf: t.duplicateOf,
    duplicateOfVisible: true,
    createdAt: t.createdAt.toISOString(),
    entries: await threadEntries(tx, t.id),
    userEmail,
  };
}

const emailOf = async (tx: Tx, userId: string): Promise<string> => {
  const [u] = await tx.select({ email: users.email }).from(users).where(eq(users.id, userId));
  return u?.email ?? "";
};

export function feedbackAdminRoutes(deps: AppDeps): Hono<AuthEnv> {
  const { db } = deps;
  const app = new Hono<AuthEnv>();

  app.use("*", requireAuth(deps));
  app.use("*", requireOperator(deps));
  app.use(
    "*",
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) => c.json({ code: "validation", message: "Request body too large" }, 413),
    }),
  );
  app.onError((e, c) => {
    if (e instanceof BadBody) return fail(c, 400, "validation", e.message);
    if (e instanceof SignedOut) return fail(c, 401, "unauthorized", "Authentication required");
    console.error("feedback admin route error:", e instanceof Error ? e.name : "unknown");
    return c.json({ code: "internal", message: "Internal error" }, 500);
  });

  const notFound = (c: Context) => fail(c, 404, "not_found", "Not found");
  const idParam = (c: Context): string | null => {
    const id = c.req.param("id") ?? "";
    return UUID.test(id) ? id.toLowerCase() : null;
  };

  app.get("/", async (c) => {
    const type = c.req.query("type");
    if (type !== undefined && !S.FEEDBACK_TYPES.includes(type as S.FeedbackType)) {
      return fail(c, 400, "validation", "Invalid request: type");
    }
    const statuses = c.req.queries("status") ?? [];
    if (!statuses.every((s) => S.FEEDBACK_STATUSES.includes(s as S.FeedbackStatus))) {
      return fail(c, 400, "validation", "Invalid request: status");
    }
    const unreadQ = c.req.query("unread");
    if (unreadQ !== undefined && unreadQ !== "true" && unreadQ !== "false") {
      return fail(c, 400, "validation", "Invalid request: unread");
    }
    const cursorQ = c.req.query("cursor");
    const cursor = cursorQ === undefined ? null : decodeCursor(cursorQ);
    if (cursorQ !== undefined && !cursor) return fail(c, 400, "validation", "Invalid request: cursor");

    const filters: SQL[] = [];
    if (type) filters.push(eq(feedbackThreads.type, type));
    if (statuses.length > 0) filters.push(inArray(feedbackThreads.status, statuses));
    if (unreadQ === "true") filters.push(operatorUnread);
    if (unreadQ === "false") filters.push(sql`not ${operatorUnread}`);
    if (cursor) {
      filters.push(
        sql`("feedback_threads"."last_message_at", "feedback_threads"."id") < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`,
      );
    }

    const rows = await db.orm
      .select({
        id: feedbackThreads.id,
        type: feedbackThreads.type,
        title: feedbackThreads.title,
        status: feedbackThreads.status,
        lastMessageAt: feedbackThreads.lastMessageAt,
        unread: operatorUnread,
        userEmail: users.email,
      })
      .from(feedbackThreads)
      .innerJoin(users, eq(users.id, feedbackThreads.userId))
      .where(and(...filters))
      .orderBy(desc(feedbackThreads.lastMessageAt), desc(feedbackThreads.id))
      .limit(PAGE + 1);

    const page = rows.slice(0, PAGE);
    const last = page[page.length - 1];
    return c.json({
      threads: page.map((r) => ({
        id: r.id,
        type: r.type as S.FeedbackType,
        title: r.title,
        status: r.status as S.FeedbackStatus,
        lastMessageAt: r.lastMessageAt.toISOString(),
        unread: r.unread,
        userEmail: r.userEmail,
      })),
      nextCursor: rows.length > PAGE && last ? encodeCursor(last.lastMessageAt, last.id) : null,
    });
  });

  // Registered before "/:id" so "unread-count" is not taken for an id.
  app.get("/unread-count", async (c) => {
    const [r] = await db.orm
      .select({ n: sql<number>`count(*)::int` })
      .from(feedbackThreads)
      .where(operatorUnread);
    return c.json({ count: r?.n ?? 0 });
  });

  app.get("/:id", async (c) => {
    const id = idParam(c);
    if (!id) return notFound(c);
    const now = deps.clock();
    const out = await db.orm.transaction(async (tx) => {
      const [t] = await tx.update(feedbackThreads).set({ operatorReadAt: now }).where(eq(feedbackThreads.id, id)).returning();
      return t ? threadDto(tx, t, await emailOf(tx, t.userId), false) : null;
    });
    return out ? c.json(out) : notFound(c);
  });

  app.post("/:id/messages", async (c) => {
    const id = idParam(c);
    if (!id) return notFound(c);
    const b = await parseBody(c, S.FeedbackReplyRequest);
    const operatorId = c.get("userId");
    const now = deps.clock();
    const done = await signedInTx(deps, c, async (tx) => {
      const [t] = await tx
        .select({ id: feedbackThreads.id })
        .from(feedbackThreads)
        .where(eq(feedbackThreads.id, id))
        .for("update");
      if (!t) return null;
      // Allowed on a closed thread: the operator may add a last word.
      const entry = await addMessage(tx, id, "operator", operatorId, b.body, now);
      await tx.update(feedbackThreads).set({ operatorReadAt: now }).where(eq(feedbackThreads.id, id));
      const send = await notifyFeedback(deps, tx, {
        kind: "operator_update",
        threadId: id,
        actorId: operatorId,
        reply: true,
        newStatus: null,
      });
      return { entry, send };
    });
    if (!done) return notFound(c);
    await done.send();
    return c.json(done.entry, 201);
  });

  app.patch("/:id", async (c) => {
    const id = idParam(c);
    if (!id) return notFound(c);
    const b = await parseBody(c, S.SetFeedbackStatusRequest);
    const operatorId = c.get("userId");
    const now = deps.clock();
    const duplicateOf = b.duplicateOf?.toLowerCase();
    const done = await signedInTx(deps, c, async (tx) => {
      // Lock the thread row: a user reply and this status change cannot interleave.
      const [cur] = await tx.select().from(feedbackThreads).where(eq(feedbackThreads.id, id)).for("update");
      if (!cur) return "not_found" as const;
      if (duplicateOf !== undefined) {
        if (duplicateOf === id) return "bad_duplicate" as const;
        // A separate query: the thread table must not be aliased or self-joined (see store.ts).
        const [orig] = await tx.select({ id: feedbackThreads.id }).from(feedbackThreads).where(eq(feedbackThreads.id, duplicateOf));
        if (!orig) return "bad_duplicate" as const;
      }
      const changed = cur.status !== b.status;
      if (changed) {
        await tx
          .insert(feedbackEvents)
          .values({ threadId: id, fromStatus: cur.status, toStatus: b.status, byUserId: operatorId, createdAt: now });
      }
      await tx
        .update(feedbackThreads)
        .set({ status: b.status, duplicateOf: b.status === "duplicate" ? (duplicateOf ?? null) : null })
        .where(eq(feedbackThreads.id, id));
      if (b.body) {
        await addMessage(tx, id, "operator", operatorId, b.body, now);
        await tx.update(feedbackThreads).set({ operatorReadAt: now }).where(eq(feedbackThreads.id, id));
      }
      const send =
        changed || b.body
          ? await notifyFeedback(deps, tx, {
              kind: "operator_update",
              threadId: id,
              actorId: operatorId,
              reply: !!b.body,
              newStatus: changed ? b.status : null,
            })
          : async () => {};
      const [t] = await tx
        .select({ row: feedbackThreads, unread: operatorUnread })
        .from(feedbackThreads)
        .where(eq(feedbackThreads.id, id));
      return { dto: await threadDto(tx, t!.row, await emailOf(tx, t!.row.userId), t!.unread), send };
    });
    if (done === "not_found") return notFound(c);
    if (done === "bad_duplicate") return fail(c, 400, "validation", "Invalid request: duplicateOf");
    await done.send();
    return c.json(done.dto);
  });

  return app;
}
