import { useEffect, useState, type FormEvent } from "react";
import { Link, useLocation, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError, FEEDBACK_STATUSES, FEEDBACK_STATUS_LABELS, type FeedbackStatus } from "@vault/api-client";
import { FeedbackConversation } from "../components/FeedbackConversation";
import { FeedbackStatusPill } from "../components/FeedbackStatusPill";
import { describeError } from "../errors";
import { useSession } from "../session-context";
import { TYPE_LABELS } from "./feedback-list";

/** Keyed by thread id, so nothing typed for one thread (status, reply) shows up on another. */
export function AdminFeedbackThreadPage() {
  const { id = "" } = useParams();
  return <AdminThread key={id} id={id} />;
}

function AdminThread({ id }: { id: string }) {
  const session = useSession();
  const location = useLocation();
  const inbox = { pathname: "/admin/feedback", search: (location.state as { inboxSearch?: string } | null)?.inboxSearch ?? "" };
  const queryClient = useQueryClient();
  const key = ["feedback", "admin-thread", id];
  const q = useQuery({ queryKey: key, queryFn: () => session.api.adminGetFeedback(id) });

  const [status, setStatus] = useState<FeedbackStatus | null>(null);
  const [duplicateOf, setDuplicateOf] = useState("");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Fetching a thread marks it read for the operator: the badge and the list follow.
  const loaded = q.dataUpdatedAt;
  useEffect(() => {
    if (!loaded) return;
    void queryClient.invalidateQueries({ queryKey: ["feedback", "admin-unread"] });
    void queryClient.invalidateQueries({ queryKey: ["feedback", "admin-list"] });
  }, [loaded, queryClient]);

  if (q.error && !q.data) {
    return (
      <section className="page">
        <p className="form-error" role="alert">
          {q.error instanceof ApiError && q.error.code === "not_found"
            ? "This feedback doesn't exist."
            : describeError(q.error)}
        </p>
        <Link to={inbox}>Back to inbox</Link>
      </section>
    );
  }
  const thread = q.data;
  if (!thread) return <section className="page" aria-busy="true" />;

  const chosen = status ?? thread.status;
  const reply = async (body: string) => {
    await session.api.adminReplyFeedback(id, { body });
    await q.refetch();
  };

  // One PATCH: the status, and the reply box's text (if any) as the message that goes with it.
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || chosen === thread.status) return;
    const body = draft.trim();
    const original = duplicateOf.trim();
    if (chosen === "duplicate" && !original) {
      setError("Enter the id of the original feedback.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const updated = await session.api.adminSetFeedbackStatus(id, {
        status: chosen,
        ...(chosen === "duplicate" ? { duplicateOf: original } : {}),
        ...(body ? { body } : {}),
      });
      queryClient.setQueryData(key, updated);
      setStatus(null);
      setDuplicateOf("");
      setDraft("");
      void queryClient.invalidateQueries({ queryKey: ["feedback", "admin-list"] });
      void queryClient.invalidateQueries({ queryKey: ["feedback", "admin-unread"] });
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="page">
      <p>
        <Link to={inbox}>Back to inbox</Link>
      </p>
      <h1>{thread.title}</h1>
      <p className="fb-sub">
        <span className="hint">
          {thread.userEmail} · {TYPE_LABELS[thread.type]}
        </span>
        <FeedbackStatusPill status={thread.status} />
      </p>
      {thread.status === "duplicate" && thread.duplicateOf && (
        <p className="notice">
          Duplicate of another thread. <Link to={`/admin/feedback/${thread.duplicateOf}`}>Open the original</Link>
        </p>
      )}

      {thread.context && (
        <dl className="fb-context">
          <dt>Client</dt>
          <dd>{thread.context.client}</dd>
          <dt>App version</dt>
          <dd>{thread.context.appVersion}</dd>
          <dt>Browser</dt>
          <dd>{thread.context.userAgent}</dd>
        </dl>
      )}

      <form className="fb-status-form" onSubmit={save}>
        <div className="field">
          <label htmlFor="fb-set-status">Status</label>
          <select id="fb-set-status" value={chosen} onChange={(e) => setStatus(e.target.value as FeedbackStatus)}>
            {FEEDBACK_STATUSES.map((s) => (
              <option key={s} value={s}>
                {FEEDBACK_STATUS_LABELS[s]}
              </option>
            ))}
          </select>
        </div>
        {chosen === "duplicate" && (
          <div className="field">
            <label htmlFor="fb-duplicate-of">Duplicate of</label>
            <input
              id="fb-duplicate-of"
              value={duplicateOf}
              placeholder="Thread id"
              spellCheck={false}
              onChange={(e) => setDuplicateOf(e.target.value)}
            />
          </div>
        )}
        <button type="submit" className="btn btn-primary" disabled={busy || chosen === thread.status}>
          Save status
        </button>
        <span className="hint">Text in the reply box is sent with the change.</span>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
      </form>

      <FeedbackConversation
        key={id}
        thread={thread}
        canReply
        onReply={reply}
        text={draft}
        onTextChange={setDraft}
        names={{ user: thread.userEmail, operator: "Vault team" }}
      />
    </section>
  );
}
