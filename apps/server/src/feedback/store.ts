import { asc, eq, sql } from "drizzle-orm";
import type * as S from "@vault/api-client";
import { feedbackEvents, feedbackMessages, feedbackThreads } from "../db/schema.js";
import type { Tx } from "../vault/revision.js";

/**
 * `feedback_threads` columns, always table-qualified: drizzle drops the qualifier in a single-table
 * select, which would make the subqueries below read their own columns.
 * Queries using these expressions must not alias or rename `feedback_threads` (no alias(), self-join, CTE).
 */
const T = {
  id: sql.raw('"feedback_threads"."id"'),
  userReadAt: sql.raw('"feedback_threads"."user_read_at"'),
  operatorReadAt: sql.raw('"feedback_threads"."operator_read_at"'),
};

/**
 * Unread, as SQL over a `feedback_threads` row, so the user and operator routes agree.
 * User side: an operator message or a status change newer than `user_read_at`.
 */
export const userUnread = sql<boolean>`(
  exists (select 1 from ${feedbackMessages} m
          where m.thread_id = ${T.id} and m.author = 'operator' and m.created_at > ${T.userReadAt})
  or exists (select 1 from ${feedbackEvents} e
          where e.thread_id = ${T.id} and e.created_at > ${T.userReadAt})
)`;

/** Operator side: never opened by an operator, or a user message newer than `operator_read_at`. */
export const operatorUnread = sql<boolean>`(
  ${T.operatorReadAt} is null
  or exists (select 1 from ${feedbackMessages} m
          where m.thread_id = ${T.id} and m.author = 'user' and m.created_at > ${T.operatorReadAt})
)`;

type MessageRow = typeof feedbackMessages.$inferSelect;

const messageEntry = (m: MessageRow): S.FeedbackEntry => ({
  kind: "message",
  id: m.id,
  author: m.author === "operator" ? "operator" : "user",
  body: m.body,
  createdAt: m.createdAt.toISOString(),
});

/** The thread's messages and status changes in one list, oldest first. */
export async function threadEntries(tx: Pick<Tx, "select">, threadId: string): Promise<S.FeedbackEntry[]> {
  const [messages, events] = await Promise.all([
    tx.select().from(feedbackMessages).where(eq(feedbackMessages.threadId, threadId)).orderBy(asc(feedbackMessages.createdAt)),
    tx.select().from(feedbackEvents).where(eq(feedbackEvents.threadId, threadId)).orderBy(asc(feedbackEvents.createdAt)),
  ]);
  const entries: S.FeedbackEntry[] = [
    ...messages.map(messageEntry),
    ...events.map((e): S.FeedbackEntry => ({
      kind: "status",
      id: e.id,
      from: e.fromStatus as S.FeedbackStatus,
      to: e.toStatus as S.FeedbackStatus,
      createdAt: e.createdAt.toISOString(),
    })),
  ];
  // Equal timestamps: ids are UUIDv7, so they follow creation order.
  return entries.sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? -1 : 1) : a.createdAt < b.createdAt ? -1 : 1));
}

/**
 * Adds a message and bumps the thread's `last_message_at`. The caller owns the transaction (and
 * should hold the thread row lock when it checks the status first). `at` is the route's clock.
 */
export async function addMessage(
  tx: Tx,
  threadId: string,
  author: "user" | "operator",
  authorUserId: string | null,
  body: string,
  at: Date = new Date(),
): Promise<S.FeedbackEntry> {
  const [m] = await tx
    .insert(feedbackMessages)
    .values({ threadId, author, authorUserId, body, createdAt: at })
    .returning();
  await tx.update(feedbackThreads).set({ lastMessageAt: at }).where(eq(feedbackThreads.id, threadId));
  return messageEntry(m!);
}
