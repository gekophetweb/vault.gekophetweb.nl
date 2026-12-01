import { useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { FEEDBACK_BODY_MAX, FEEDBACK_TITLE_MAX, FEEDBACK_TYPES, type FeedbackType } from "@vault/api-client";
import { describeError } from "../errors";
import { feedbackContext } from "../feedback-context";
import { useSession } from "../session-context";
import { TYPE_LABELS } from "./feedback-list";

export const PLAINTEXT_WARNING =
  "Feedback is readable by the people who run Vault. Never paste passwords, 2FA codes or recovery codes.";

export function FeedbackNewPage() {
  const session = useSession();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [type, setType] = useState<FeedbackType>("feature");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !title.trim() || !body.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const created = await session.api.createFeedback({
        type,
        title: title.trim(),
        body: body.trim(),
        ...(type === "bug" ? { context: feedbackContext() } : {}),
      });
      await queryClient.invalidateQueries({ queryKey: ["feedback", "list"] });
      navigate(`/feedback/${created.id}`);
    } catch (err) {
      setError(describeError(err));
      setBusy(false);
    }
  };

  return (
    <section className="page">
      <h1>New feedback</h1>
      <form onSubmit={submit}>
        <div className="field">
          <span className="label" id="fb-kind">
            Kind
          </span>
          <div className="segmented" role="radiogroup" aria-labelledby="fb-kind">
            {FEEDBACK_TYPES.map((t) => (
              <label key={t} className={type === t ? "on" : ""}>
                <input type="radio" name="fb-type" checked={type === t} onChange={() => setType(t)} />
                {TYPE_LABELS[t]}
              </label>
            ))}
          </div>
        </div>
        <div className="field">
          <label htmlFor="fb-title">Title</label>
          <input id="fb-title" value={title} maxLength={FEEDBACK_TITLE_MAX} onChange={(e) => setTitle(e.target.value)} />
        </div>
        <p className="notice notice-warn">{PLAINTEXT_WARNING}</p>
        <div className="field">
          <label htmlFor="fb-body">Message</label>
          <textarea
            id="fb-body"
            rows={8}
            value={body}
            maxLength={FEEDBACK_BODY_MAX}
            onChange={(e) => setBody(e.target.value)}
          />
        </div>
        {type === "bug" && (
          <details className="fb-details">
            <summary>Technical details we&apos;ll attach</summary>
            <pre>{JSON.stringify(feedbackContext(), null, 2)}</pre>
          </details>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="submit" className="btn btn-primary" disabled={busy || !title.trim() || !body.trim()}>
            Send feedback
          </button>
          <Link className="btn btn-quiet" to="/feedback">
            Cancel
          </Link>
        </div>
      </form>
    </section>
  );
}
