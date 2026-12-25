import { and, count, desc, eq, inArray, notInArray, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import * as S from "@vault/api-client";
import type { AppDeps } from "../app.js";
import { SignedOut, requireAuth, signedInTx, type AuthEnv } from "../auth/middleware.js";
import { feedbackMessages, feedbackThreads, users } from "../db/schema.js";
import { BadBody, fail, parseBody } from "../http.js";
import { DEFAULT_RATE_LIMITS, ipRateLimit, rateLimit, type RateLimitSpec } from "../security/rate-limit.js";
import { inWriteTurn } from "../security/sync-gate.js";
import type { Tx } from "../vault/revision.js";
import { notifyFeedback } from "./notify.js";
import { addMessage, threadEntries, userUnread } from "./store.js";

const MAX_BODY_BYTES = 64 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLOSED: S.FeedbackStatus[] = [...S.FEEDBACK_CLOSED];

type ThreadRow = typeof feedbackThreads.$inferSelect;

/** The caller's full view of one of their threads (`unread` is passed in: a read just cleared it). */
async function threadDto(tx: Tx, userId: string, t: ThreadRow, unread: boolean): Promise<S.FeedbackThread> {
  let duplicateOf: string | null = null;
  if (t.duplicateOf) {
    // Another user's thread is never visible, not even its id.
    const [orig] = await tx
      .select({ id: feedbackThreads.id })
      .from(feedbackThreads)
      .where(and(eq(feedbackThreads.id, t.duplicateOf), eq(feedbackThreads.userId, userId)));
    duplicateOf = orig?.id ?? null;
  }
  const ctx = S.FeedbackContext.safeParse(t.context);
  return {
    id: t.id,
    type: t.type as S.FeedbackType,
    title: t.title,
    status: t.status as S.FeedbackStatus,
    lastMessageAt: t.lastMessageAt.toISOString(),
    unread,
    context: ctx.success ? ctx.data : null,
    duplicateOf,
    duplicateOfVisible: duplicateOf !== null,
    createdAt: t.createdAt.toISOString(),
    entries: await threadEntries(tx, t.id),
  };
}

export function feedbackRoutes(deps: AppDeps): Hono<AuthEnv> {
  const { db } = deps;
  const app = new Hono<AuthEnv>();
  const limits = {
    create: { ...DEFAULT_RATE_LIMITS.feedbackCreate, ...deps.rateLimits?.feedbackCreate },
    message: { ...DEFAULT_RATE_LIMITS.feedbackMessage, ...deps.rateLimits?.feedbackMessage },
    read: { ...DEFAULT_RATE_LIMITS.feedbackRead, ...deps.rateLimits?.feedbackRead },
  };
  const createLimit = ipRateLimit("feedbackCreate", limits.create, deps.clock);
  const messageLimit = ipRateLimit("feedbackMessage", limits.message, deps.clock);
  // Per account as well: one that writes from many addresses gets no more (security review 2026-12-23).
  const perAccount = (spec: RateLimitSpec) => rateLimit({ key: (c) => (c as Context<AuthEnv>).get("userId"), ...spec, now: deps.clock });
  const createByAccount = perAccount(limits.create);
  const messageByAccount = perAccount(limits.message);
  const readByAccount = perAccount(limits.read);

  app.use("*", requireAuth(deps));
  app.use(
    "*",
    deps.uploads!(MAX_BODY_BYTES, (c) => c.json({ code: "validation", message: "Request body too large" }, 413)),
  );
  app.onError((e, c) => {
    if (e instanceof BadBody) return fail(c, 400, "validation", e.message);
    if (e instanceof SignedOut) return fail(c, 401, "unauthorized", "Authentication required");
    console.error("feedback route error:", e instanceof Error ? e.name : "unknown");
    return c.json({ code: "internal", message: "Internal error" }, 500);
  });

  const notFound = (c: Context) => fail(c, 404, "not_found", "Not found");
  const idParam = (c: Context): string | null => {
    const id = c.req.param("id") ?? "";
    return UUID.test(id) ? id.toLowerCase() : null;
  };

  app.post("/", createLimit, createByAccount, async (c) => {
    const b = await parseBody(c, S.CreateFeedbackRequest);
    const userId = c.get("userId");
    const now = deps.clock();
    const out = await inWriteTurn(deps.syncGate!, c, () => signedInTx(deps, c, async (tx) => {
      // The user row lock serializes this user's creates, so the open-thread cap cannot be raced.
      await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update");
      const [open] = await tx
        .select({ n: count() })
        .from(feedbackThreads)
        .where(and(eq(feedbackThreads.userId, userId), notInArray(feedbackThreads.status, CLOSED)));
      if ((open?.n ?? 0) >= S.MAX_OPEN_FEEDBACK) return null;
      const [row] = await tx
        .insert(feedbackThreads)
        .values({
          userId,
          type: b.type,
          title: b.title,
          // Context only helps with bugs.
          context: b.type === "bug" && b.context ? b.context : null,
          createdAt: now,
          lastMessageAt: now,
          userReadAt: now,
        })
        .returning();
      await addMessage(tx, row!.id, "user", userId, b.body, now);
      const send = await notifyFeedback(deps, tx, { kind: "created", threadId: row!.id, actorId: userId });
      return { dto: await threadDto(tx, userId, row!, false), send };
    }));
    if (out instanceof Response) return out;
    if (!out) return fail(c, 409, "too_many_open", "Too many open feedback threads");
    await out.send();
    return c.json(out.dto, 201);
  });

  app.get("/", async (c) => {
    const userId = c.get("userId");
    const type = c.req.query("type");
    if (type !== undefined && !S.FEEDBACK_TYPES.includes(type as S.FeedbackType)) {
      return fail(c, 400, "validation", "Invalid request: type");
    }
    const statuses = c.req.queries("status") ?? [];
    if (!statuses.every((s) => S.FEEDBACK_STATUSES.includes(s as S.FeedbackStatus))) {
      return fail(c, 400, "validation", "Invalid request: status");
    }
    const closedQ = c.req.query("closed");
    if (closedQ !== undefined && closedQ !== "true" && closedQ !== "false") {
      return fail(c, 400, "validation", "Invalid request: closed");
    }
    const includeClosed = closedQ === "true" || statuses.some((s) => S.isClosed(s as S.FeedbackStatus));

    const base: SQL[] = [eq(feedbackThreads.userId, userId)];
    if (type) base.push(eq(feedbackThreads.type, type));
    const filters = [...base];
    if (statuses.length > 0) filters.push(inArray(feedbackThreads.status, statuses));
    // A closed thread with something new in it is never hidden.
    if (!includeClosed) filters.push(or(notInArray(feedbackThreads.status, CLOSED), userUnread)!);

    const rows = await db.orm
      .select({
        id: feedbackThreads.id,
        type: feedbackThreads.type,
        title: feedbackThreads.title,
        status: feedbackThreads.status,
        lastMessageAt: feedbackThreads.lastMessageAt,
        unread: userUnread,
      })
      .from(feedbackThreads)
      .where(and(...filters))
      .orderBy(desc(feedbackThreads.lastMessageAt), desc(feedbackThreads.id));

    // Only the plain "open threads" view reports what it hid; an explicit status filter hides nothing.
    let hiddenClosed = 0;
    if (!includeClosed && statuses.length === 0) {
      const [h] = await db.orm
        .select({ n: count() })
        .from(feedbackThreads)
        .where(and(...base, inArray(feedbackThreads.status, CLOSED), sql`not ${userUnread}`));
      hiddenClosed = h?.n ?? 0;
    }
    return c.json({
      threads: rows.map((r) => ({
        id: r.id,
        type: r.type as S.FeedbackType,
        title: r.title,
        status: r.status as S.FeedbackStatus,
        lastMessageAt: r.lastMessageAt.toISOString(),
        unread: r.unread,
      })),
      hiddenClosed,
    });
  });

  // Registered before "/:id" so "unread-count" is not taken for an id.
  app.get("/unread-count", async (c) => {
    const [r] = await db.orm
      .select({ n: count() })
      .from(feedbackThreads)
      .where(and(eq(feedbackThreads.userId, c.get("userId")), userUnread));
    return c.json({ count: r?.n ?? 0 });
  });

  app.get("/:id", readByAccount, async (c) => {
    const id = idParam(c);
    if (!id) return notFound(c);
    const userId = c.get("userId");
    const now = deps.clock();
    const out = await db.orm.transaction(async (tx) => {
      const [t] = await tx
        .update(feedbackThreads)
        .set({ userReadAt: now })
        .where(and(eq(feedbackThreads.id, id), eq(feedbackThreads.userId, userId)))
        .returning();
      return t ? threadDto(tx, userId, t, false) : null;
    });
    return out ? c.json(out) : notFound(c);
  });

  app.post("/:id/messages", messageLimit, messageByAccount, async (c) => {
    const id = idParam(c);
    if (!id) return notFound(c);
    const b = await parseBody(c, S.FeedbackReplyRequest);
    const userId = c.get("userId");
    const now = deps.clock();
    const out = await signedInTx(deps, c, async (tx) => {
      // Lock the thread row: a status change to closed and this reply cannot interleave.
      const [t] = await tx
        .select({ status: feedbackThreads.status })
        .from(feedbackThreads)
        .where(and(eq(feedbackThreads.id, id), eq(feedbackThreads.userId, userId)))
        .for("update");
      if (!t) return "not_found" as const;
      if (S.isClosed(t.status as S.FeedbackStatus)) return "closed" as const;
      // Every read of the thread, the operator's too, sends all of it: it can't grow for ever.
      const [sent] = await tx
        .select({ n: count(), chars: sql<string>`coalesce(sum(char_length(${feedbackMessages.body})), 0)` })
        .from(feedbackMessages)
        .where(and(eq(feedbackMessages.threadId, id), eq(feedbackMessages.author, "user")));
      if ((sent?.n ?? 0) >= S.MAX_FEEDBACK_MESSAGES || Number(sent?.chars ?? 0) + b.body.length > S.MAX_FEEDBACK_CHARS) return "full" as const;
      const entry = await addMessage(tx, id, "user", userId, b.body, now);
      const send = await notifyFeedback(deps, tx, { kind: "user_reply", threadId: id, actorId: userId });
      return { entry, send };
    });
    if (out === "not_found") return notFound(c);
    if (out === "closed") return fail(c, 409, "thread_closed", "This feedback is closed");
    if (out === "full") return fail(c, 400, "limit", "This conversation is full. Start a new one.");
    await out.send();
    return c.json(out.entry, 201);
  });

  return app;
}
