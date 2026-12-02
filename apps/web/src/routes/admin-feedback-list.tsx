import { Link, useLocation, useSearchParams } from "react-router-dom";
import { useInfiniteQuery } from "@tanstack/react-query";
import { FEEDBACK_STATUSES, FEEDBACK_STATUS_LABELS, FEEDBACK_TYPES } from "@vault/api-client";
import { FeedbackStatusPill } from "../components/FeedbackStatusPill";
import { describeError } from "../errors";
import { useSession } from "../session-context";
import { TYPE_LABELS } from "./feedback-list";

/** The operator inbox: the filters live in the URL (`type`, `status`, `unread=1`). */
export function AdminFeedbackListPage() {
  const session = useSession();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const rawType = params.get("type");
  const rawStatus = params.get("status");
  const type = FEEDBACK_TYPES.find((t) => t === rawType);
  const status = FEEDBACK_STATUSES.find((s) => s === rawStatus);
  const unread = params.get("unread") === "1";

  const list = useInfiniteQuery({
    queryKey: ["feedback", "admin-list", type ?? null, status ?? null, unread],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      session.api.adminListFeedback({
        type,
        status: status ? [status] : undefined,
        unread: unread ? true : undefined,
        cursor: pageParam,
      }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const threads = list.data?.pages.flatMap((p) => p.threads);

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
      <h1>Feedback inbox</h1>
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
            <option value="">All</option>
            {FEEDBACK_STATUSES.map((s) => (
              <option key={s} value={s}>
                {FEEDBACK_STATUS_LABELS[s]}
              </option>
            ))}
          </select>
        </div>
        <label className="fb-switch">
          <input type="checkbox" checked={unread} onChange={(e) => set("unread", e.target.checked ? "1" : null)} />
          Unread only
        </label>
      </div>

      {list.error && (
        <p className="form-error" role="alert">
          {describeError(list.error)}
        </p>
      )}
      {threads &&
        (threads.length === 0 ? (
          <p className="hint">No feedback matches.</p>
        ) : (
          <ul className="fb-list">
            {threads.map((t) => (
              <li key={t.id}>
                <Link to={`/admin/feedback/${t.id}`} state={{ inboxSearch: location.search }} className="fb-row">
                  {t.unread && <span className="fb-dot" role="img" aria-label="Unread" />}
                  <span className="fb-row-main">
                    <strong>{t.title}</strong>
                    <span className="hint">
                      <span>{t.userEmail}</span> · {TYPE_LABELS[t.type]} · {new Date(t.lastMessageAt).toLocaleString()}
                    </span>
                  </span>
                  <FeedbackStatusPill status={t.status} />
                </Link>
              </li>
            ))}
          </ul>
        ))}
      {list.hasNextPage && (
        <button type="button" className="btn" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
          Load more
        </button>
      )}
    </section>
  );
}
