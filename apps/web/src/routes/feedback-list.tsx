import { Link, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { FEEDBACK_STATUSES, FEEDBACK_STATUS_LABELS, FEEDBACK_TYPES, type FeedbackType } from "@vault/api-client";
import { FeedbackStatusPill } from "../components/FeedbackStatusPill";
import { describeError } from "../errors";
import { useSession } from "../session-context";

export const TYPE_LABELS: Record<FeedbackType, string> = { bug: "Bug", feature: "Feature request" };

/** My feedback: the filters live in the URL (`type`, `status`, `closed=1`). */
export function FeedbackListPage() {
  const session = useSession();
  const [params, setParams] = useSearchParams();
  const rawType = params.get("type");
  const rawStatus = params.get("status");
  const type = FEEDBACK_TYPES.find((t) => t === rawType);
  const status = FEEDBACK_STATUSES.find((s) => s === rawStatus);
  const closed = params.get("closed") === "1";

  const list = useQuery({
    queryKey: ["feedback", "list", type ?? null, status ?? null, closed],
    queryFn: () =>
      session.api.listFeedback({ type, status: status ? [status] : undefined, closed: closed ? true : undefined }),
  });

  const set = (key: string, value: string | null) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );

  return (
    <section className="page">
      <div className="page-head">
        <h1>Feedback</h1>
        <Link className="btn btn-primary" to="/feedback/new">
          New feedback
        </Link>
      </div>
      <p className="lead">Report a bug or ask for a feature, and follow what happens with it.</p>

      <div className="fb-filters">
        <div className="field">
          <label htmlFor="fb-type">Type</label>
          <select id="fb-type" value={type ?? ""} onChange={(e) => set("type", e.target.value || null)}>
            <option value="">All</option>
            {FEEDBACK_TYPES.map((t) => (
              <option key={t} value={t}>
                {TYPE_LABELS[t]}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="fb-status">Status</label>
          <select id="fb-status" value={status ?? ""} onChange={(e) => set("status", e.target.value || null)}>
            <option value="">All open</option>
            {FEEDBACK_STATUSES.map((s) => (
              <option key={s} value={s}>
                {FEEDBACK_STATUS_LABELS[s]}
              </option>
            ))}
          </select>
        </div>
        <label className="fb-switch">
          <input type="checkbox" checked={closed} onChange={(e) => set("closed", e.target.checked ? "1" : null)} />
          Show closed
        </label>
      </div>

      {list.error && (
        <p className="form-error" role="alert">
          {describeError(list.error)}
        </p>
      )}
      {list.data &&
        (list.data.threads.length === 0 ? (
          <p className="hint">
            No feedback yet. <Link to="/feedback/new">New feedback</Link>
          </p>
        ) : (
          <ul className="fb-list">
            {list.data.threads.map((t) => (
              <li key={t.id}>
                <Link to={`/feedback/${t.id}`} className="fb-row">
                  <span className="fb-row-main">
                    <strong>{t.title}</strong>
                    <span className="hint">
                      {TYPE_LABELS[t.type]} · {new Date(t.lastMessageAt).toLocaleDateString()}
                    </span>
                  </span>
                  {t.unread && (
                    <span className="fb-dot">
                      <span className="sr-only">Unread</span>
                    </span>
                  )}
                  <FeedbackStatusPill status={t.status} />
                </Link>
              </li>
            ))}
          </ul>
        ))}
      {list.data && list.data.hiddenClosed > 0 && (
        <p className="hint">
          {list.data.hiddenClosed} closed hidden ·{" "}
          <button type="button" className="link" onClick={() => set("closed", "1")}>
            Show
          </button>
        </p>
      )}
    </section>
  );
}
