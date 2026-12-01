import { FEEDBACK_STATUS_LABELS, type FeedbackStatus } from "@vault/api-client";

/** A feedback thread's status, with the sync pill's look (one colour class per status). */
export function FeedbackStatusPill({ status }: { status: FeedbackStatus }) {
  return (
    <span className={`pill pill-fb pill-fb-${status}`}>
      <span className="pill-dot" aria-hidden="true" />
      {FEEDBACK_STATUS_LABELS[status]}
    </span>
  );
}
