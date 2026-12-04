import { useEffect } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError, isClosed } from "@vault/api-client";
import { FeedbackConversation } from "../components/FeedbackConversation";
import { FeedbackStatusPill } from "../components/FeedbackStatusPill";
import { describeError } from "../errors";
import { useSession } from "../session-context";
import { TYPE_LABELS } from "./feedback-list";

export function FeedbackThreadPage() {
  const { id = "" } = useParams();
  const session = useSession();
  const queryClient = useQueryClient();
  const q = useQuery({ queryKey: ["feedback", "thread", id], queryFn: () => session.api.getFeedback(id) });

  // Fetching a thread marks it read: the nav badge and the list follow.
  const loaded = q.dataUpdatedAt;
  useEffect(() => {
    if (!loaded) return;
    void queryClient.invalidateQueries({ queryKey: ["feedback", "unread"] });
    void queryClient.invalidateQueries({ queryKey: ["feedback", "list"] });
  }, [loaded, queryClient]);

  if (q.error && !q.data) {
    return (
      <section className="page">
        <p className="form-error" role="alert">
          {q.error instanceof ApiError && q.error.code === "not_found"
            ? "This feedback doesn't exist."
            : describeError(q.error)}
        </p>
        <Link to="/feedback">Back to feedback</Link>
      </section>
    );
  }
  const thread = q.data;
  if (!thread) return <section className="page" aria-busy="true" />;
  const closed = isClosed(thread.status);

  const reply = async (body: string) => {
    try {
      await session.api.replyFeedback(id, { body });
    } catch (e) {
      // Closed while the user was typing: the text stays, and the thread is fetched again.
      if (e instanceof ApiError && e.code === "thread_closed") await q.refetch();
      throw e;
    }
    await q.refetch();
  };

  return (
    <section className="page">
      <p>
        <Link to="/feedback">Back to feedback</Link>
      </p>
      <h1>{thread.title}</h1>
      <p className="fb-sub">
        <span className="hint">{TYPE_LABELS[thread.type]}</span>
        <FeedbackStatusPill status={thread.status} />
      </p>
      {thread.status === "duplicate" && (
        <p className="notice">
          Duplicate of an existing request
          {thread.duplicateOfVisible && thread.duplicateOf && (
            <>
              {" "}
              <Link to={`/feedback/${thread.duplicateOf}`}>Open the original</Link>
            </>
          )}
        </p>
      )}
      <FeedbackConversation key={id} thread={thread} canReply={!closed} onReply={reply} />
      {closed && (
        <p className="notice">
          This feedback is closed. Something new or still wrong? <Link to="/feedback/new">Send new feedback</Link>.
        </p>
      )}
    </section>
  );
}
