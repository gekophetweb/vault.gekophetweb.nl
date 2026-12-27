import { useState } from "react";
import { discardQuestion } from "@vault/vault-client";
import { send, type RefusedRow, type Request } from "../../../src/messages";

/**
 * The changes the server refused: kept in this browser only, and for one in the trash, or one kept after a key change,
 * nothing else in the popup shows it (security audit 2026-12-27, twelfth round).
 */
export function Refused({ changes, more }: { changes: RefusedRow[]; more: number }) {
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (changes.length === 0) return null;
  const run = async (req: Request) => {
    setBusy(true);
    setError(null);
    try {
      await send(req);
      setAsking(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section aria-labelledby="refused-h">
      <h2 id="refused-h" className="section-title">
        Changes the server refused
      </h2>
      <p className="hint">These are kept in this browser only.</p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <ul className="plain-list">
        {changes.map((r) => {
          const key = `${r.vault}/${r.id}`;
          const name = r.name === null ? `${r.kind === "folder" ? "A folder" : "An item"} that can't be opened` : r.name || "Untitled";
          return (
            <li key={key} className="refused-row">
              <strong>{name}</strong>
              <p className="hint">
                {r.vaultName}. {r.trashed && "In the trash. "}
                {r.message}
              </p>
              {asking === key ? (
                <div role="alertdialog" aria-label={`Discard ${name}`}>
                  <p className="hint">{discardQuestion(r)}</p>
                  <button type="button" className="btn btn-small" disabled={busy} onClick={() => setAsking(null)}>
                    Keep it
                  </button>{" "}
                  <button type="button" className="btn btn-small btn-danger" disabled={busy} onClick={() => void run({ type: "discardRefused", vault: r.vault, id: r.id })}>
                    Discard for good
                  </button>
                </div>
              ) : (
                <>
                  {r.canSave && (
                    <button type="button" className="btn btn-small" aria-label={`Save again: ${name}`} disabled={busy} onClick={() => void run({ type: "saveRefused", vault: r.vault, id: r.id })}>
                      Save again
                    </button>
                  )}{" "}
                  <button type="button" className="btn btn-small" aria-label={`Discard: ${name}`} disabled={busy} onClick={() => setAsking(key)}>
                    Discard
                  </button>
                </>
              )}
            </li>
          );
        })}
      </ul>
      {more > 0 && <p className="hint">And {more} more.</p>}
    </section>
  );
}
