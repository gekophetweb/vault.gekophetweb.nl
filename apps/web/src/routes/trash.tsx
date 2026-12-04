import { useState } from "react";
import { filterItems } from "@vault/vault-client";
import { describeError } from "../errors";
import { useCurrentSpace, useSession } from "../session-context";

const PURGE_DAYS = 30;

export function TrashPage() {
  const session = useSession();
  const view = useCurrentSpace();
  const [error, setError] = useState<string | null>(null);
  if (!view) return null;
  const deleted = filterItems(view.items, "", { includeDeleted: true })
    .filter((i) => i.deletedAt !== null)
    .sort((a, b) => (b.deletedAt ?? "").localeCompare(a.deletedAt ?? ""));

  return (
    <section className="page">
      <h1>Trash</h1>
      <p className="lead">Items in the trash are deleted for good {PURGE_DAYS} days after you moved them here.</p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {deleted.length === 0 ? (
        <p className="empty">The trash is empty.</p>
      ) : (
        <ul className="trash-list">
          {deleted.map((i) => {
            const purge = new Date(Date.parse(i.deletedAt!) + PURGE_DAYS * 86_400_000);
            return (
              <li key={i.id}>
                <div>
                  <strong>{i.payload.name || "Untitled"}</strong>
                  <span className="hint">
                    {i.payload.username ? `${i.payload.username}. ` : ""}Deleted for good on {purge.toLocaleDateString()}
                  </span>
                </div>
                <button
                  type="button"
                  className="btn"
                  onClick={async () => {
                    try {
                      await view.vault.restoreItem(i.id);
                      session.noteWrite();
                    } catch (e) {
                      setError(describeError(e));
                    }
                  }}
                >
                  Restore
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
