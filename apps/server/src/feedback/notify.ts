import type * as S from "@vault/api-client";
import type { AppDeps } from "../app.js";
import type { Tx } from "../vault/revision.js";

export type FeedbackNotice =
  | { kind: "created" | "user_reply"; threadId: string; actorId: string }
  | { kind: "operator_update"; threadId: string; actorId: string; reply: boolean; newStatus: S.FeedbackStatus | null };

/**
 * Called inside the write transaction (so it can record the notified-at columns atomically); returns
 * the sender the route runs after the commit. A stub until the mail task fills it.
 */
export async function notifyFeedback(_deps: AppDeps, _tx: Tx, _n: FeedbackNotice): Promise<() => Promise<void>> {
  return async () => {};
}
