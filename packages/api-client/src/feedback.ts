export const FEEDBACK_TYPES = ["bug", "feature"] as const;
export type FeedbackType = (typeof FEEDBACK_TYPES)[number];

export const FEEDBACK_STATUSES = ["new", "under_review", "planned", "in_progress", "done", "wont_do", "duplicate"] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];

/** A closed thread takes no more replies. */
export const FEEDBACK_CLOSED: readonly FeedbackStatus[] = ["done", "wont_do", "duplicate"];

export const FEEDBACK_STATUS_LABELS: Record<FeedbackStatus, string> = {
  new: "New",
  under_review: "Under review",
  planned: "Planned",
  in_progress: "In progress",
  done: "Done",
  wont_do: "Won't do",
  duplicate: "Duplicate",
};

export const isClosed = (s: FeedbackStatus): boolean => FEEDBACK_CLOSED.includes(s);

/** Most open (not closed) threads one user may have. */
export const MAX_OPEN_FEEDBACK = 20;
/** Messages of the user in one conversation, the first one included (security review 2026-12-23). */
export const MAX_FEEDBACK_MESSAGES = 200;
/** Characters of the user in one conversation: every read of it sends them all. */
export const MAX_FEEDBACK_CHARS = 200_000;
export const FEEDBACK_TITLE_MAX = 200;
export const FEEDBACK_BODY_MAX = 10_000;
