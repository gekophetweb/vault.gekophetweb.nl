import { useId, useState, type FormEvent } from "react";
import { FEEDBACK_BODY_MAX, FEEDBACK_STATUS_LABELS, type FeedbackEntry } from "@vault/api-client";
import { describeError } from "../errors";

const when = (iso: string) => new Date(iso).toLocaleString();

/**
 * Messages and status changes in time order, and the reply box. Shared by the user and operator
 * views: `canReply` and `onReply` come from the page. Text is always rendered as plain text
 * (React escapes it; CSS keeps the line breaks).
 *
 * `onReply` rejects when the reply failed; the typed text then stays. When the thread closes
 * under the typist (`canReply` turns false), the text stays visible but can't be sent.
 */
export function FeedbackConversation({
  thread,
  canReply,
  onReply,
  names = { user: "You", operator: "Vault team" },
  text: given,
  onTextChange,
}: {
  thread: { entries: readonly FeedbackEntry[] };
  canReply: boolean;
  onReply: (body: string) => Promise<void>;
  /** Who wrote a message, from the viewer's side. */
  names?: { user: string; operator: string };
  /** The reply box's text, when the page owns it (e.g. to send it along with a status change). */
  text?: string;
  onTextChange?: (text: string) => void;
}) {
  const id = useId();
  const [own, setOwn] = useState("");
  const controlled = given !== undefined && onTextChange !== undefined;
  const text = controlled ? given : own;
  const setText = controlled ? onTextChange : setOwn;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !canReply || !text.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await onReply(text.trim());
      setText("");
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="conversation">
      <ol className="conversation-entries">
        {thread.entries.map((en) =>
          en.kind === "message" ? (
            <li key={en.id} className={`fb-message fb-${en.author}`}>
              <div className="fb-meta">
                <strong>{names[en.author]}</strong>
                <time dateTime={en.createdAt}>{when(en.createdAt)}</time>
              </div>
              <div className="fb-text">{en.body}</div>
            </li>
          ) : (
            <li key={en.id} className="fb-status">
              Status changed from {FEEDBACK_STATUS_LABELS[en.from]} to {FEEDBACK_STATUS_LABELS[en.to]}
              <time dateTime={en.createdAt}>{when(en.createdAt)}</time>
            </li>
          ),
        )}
      </ol>
      {(canReply || text) && (
        <form className="fb-reply" onSubmit={send}>
          <div className="field">
            <label htmlFor={`${id}-reply`}>Reply</label>
            <textarea
              id={`${id}-reply`}
              rows={4}
              value={text}
              maxLength={FEEDBACK_BODY_MAX}
              readOnly={!canReply}
              onChange={(e) => setText(e.target.value)}
            />
          </div>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <div className="actions">
            <button type="submit" className="btn btn-primary" disabled={busy || !canReply || !text.trim()}>
              Send reply
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
