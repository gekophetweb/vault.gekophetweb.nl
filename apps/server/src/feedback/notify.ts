import { and, eq, isNull, ne } from "drizzle-orm";
import * as S from "@vault/api-client";
import type { AppDeps } from "../app.js";
import { feedbackThreads, users } from "../db/schema.js";
import {
  feedbackReplyAndStatusMail,
  feedbackReplyMail,
  feedbackStatusMail,
  operatorNewFeedbackMail,
  operatorUserReplyMail,
} from "../mail/feedback-mails.js";
import type { TeamMail } from "../mail/team-mails.js";
import type { Tx } from "../vault/revision.js";

/** One mail per thread per side (user / operators) in this window. */
export const FEEDBACK_MAIL_THROTTLE_MS = 600_000;

export type FeedbackNotice =
  | { kind: "created" | "user_reply"; threadId: string; actorId: string }
  | { kind: "operator_update"; threadId: string; actorId: string; reply: boolean; newStatus: S.FeedbackStatus | null };

const open = (t: Date | null, now: Date) => t === null || now.getTime() - t.getTime() >= FEEDBACK_MAIL_THROTTLE_MS;

/**
 * Called inside the write transaction: decides the recipients, applies the throttle by reading and
 * updating the notified-at columns, and builds the mails. Returns the sender the route runs after the
 * commit; a mail failure is logged (error name only) and never fails the request.
 */
export async function notifyFeedback(deps: AppDeps, tx: Tx, n: FeedbackNotice): Promise<() => Promise<void>> {
  const none = async () => {};
  const now = deps.clock();
  const [t] = await tx.select().from(feedbackThreads).where(eq(feedbackThreads.id, n.threadId)).for("update");
  if (!t) return none;
  const origin = deps.config.appOrigin;
  const mails: TeamMail[] = [];

  if (n.kind === "operator_update") {
    if (t.userId === n.actorId || (!n.reply && n.newStatus === null) || !open(t.userNotifiedAt, now)) return none;
    const [owner] = await tx.select({ email: users.email }).from(users).where(and(eq(users.id, t.userId), isNull(users.deletedAt)));
    if (!owner) return none;
    const link = `${origin}/feedback/${t.id}`;
    const label = n.newStatus ? S.FEEDBACK_STATUS_LABELS[n.newStatus] : null;
    mails.push(
      n.reply && label
        ? feedbackReplyAndStatusMail(owner.email, t.title, label, link)
        : n.reply
          ? feedbackReplyMail(owner.email, t.title, link)
          : feedbackStatusMail(owner.email, t.title, label!, link),
    );
    await tx.update(feedbackThreads).set({ userNotifiedAt: now }).where(eq(feedbackThreads.id, t.id));
  } else {
    if (!open(t.operatorNotifiedAt, now)) return none;
    const ops = await tx
      .select({ email: users.email })
      .from(users)
      .where(and(eq(users.isOperator, true), isNull(users.deletedAt), ne(users.id, n.actorId)));
    if (ops.length === 0) return none;
    const [owner] = await tx.select({ email: users.email }).from(users).where(eq(users.id, t.userId));
    const link = `${origin}/admin/feedback/${t.id}`;
    const ownerEmail = owner?.email ?? "";
    for (const o of ops) {
      mails.push(
        n.kind === "created"
          ? operatorNewFeedbackMail(o.email, t.type, t.title, ownerEmail, link)
          : operatorUserReplyMail(o.email, t.title, ownerEmail, link),
      );
    }
    await tx.update(feedbackThreads).set({ operatorNotifiedAt: now }).where(eq(feedbackThreads.id, t.id));
  }

  return async () => {
    for (const m of mails) {
      try {
        await deps.mailer.send(m.to, m.subject, m.text);
      } catch (err) {
        console.error("feedback mail failed:", err instanceof Error ? err.name : "unknown");
      }
    }
  };
}
